//! Read-only adapter for the bridge's Hindsight 1.4 documents. Never uses
//! recall/retain, queue bodies, or the rolling list of just 12 recent refs.
use crate::{Project, Record, records::clean};
use anyhow::{Result, anyhow, bail, ensure};
use chrono::DateTime;
use serde_json::Value;
use std::{
    collections::HashSet,
    fs,
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, FILETIME, NO_ERROR},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    },
    Networking::WinSock::{AF_INET, AF_INET6},
    System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
};

const PORT: u16 = 19077;
const TAG: &str = "local-memory-failover";
const ENDPOINT: &str = "http://127.0.0.1:19077/v1/default/banks";
const SCOPE_ERROR: &str = "Hindsight 返回的项目或文档不匹配";
const OWNER_ERROR: &str = "Hindsight 服务进程或本机端口未通过核验";
const FORMAT_ERROR: &str = "Hindsight 返回了无法识别的文档格式";

fn hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn identifier(s: &str) -> bool {
    s.strip_prefix("mf-").is_some_and(|v| hex(v, 32))
}

// Mirror daemon.py owned("api") and listeners(19077). Use PID + exact creation
// FILETIME to reject a recycled PID. The bridge records both in api.owner.
fn same_process(pid: u32, birth: u64) -> bool {
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: the four output buffers are initialized and non-overlapping.
    let ok = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user);
        CloseHandle(handle);
        ok != 0
    };
    let ticks = |t: FILETIME| u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime);
    ok && ticks(exited) == 0 && ticks(created) == birth
}

fn owned_listener(pid: u32) -> bool {
    let mut seen = false;
    for family in [AF_INET, AF_INET6] {
        // The MIB table is a DWORD count followed by DWORD-aligned rows.
        let mut table = vec![0u32; 1024];
        for attempt in 0..3 {
            let mut len = std::mem::size_of_val(&table[..]) as u32;
            // SAFETY: len is the full byte capacity of the supplied writable buffer.
            let status = unsafe {
                GetExtendedTcpTable(
                    table.as_mut_ptr().cast(),
                    &mut len,
                    0,
                    family.into(),
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if status == ERROR_INSUFFICIENT_BUFFER && attempt < 2 && len <= 16 * 1024 * 1024 {
                table.resize((len as usize).div_ceil(4), 0);
                continue;
            }
            if status != NO_ERROR {
                return false;
            }
            let (stride, port, owner) = if family == AF_INET {
                (
                    size_of::<MIB_TCPROW_OWNER_PID>(),
                    std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwLocalPort),
                    std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwOwningPid),
                )
            } else {
                (
                    size_of::<MIB_TCP6ROW_OWNER_PID>(),
                    std::mem::offset_of!(MIB_TCP6ROW_OWNER_PID, dwLocalPort),
                    std::mem::offset_of!(MIB_TCP6ROW_OWNER_PID, dwOwningPid),
                )
            };
            let count = table[0] as usize;
            let rows = table[1..].chunks_exact(stride / 4);
            if count > rows.len() {
                return false;
            }
            for row in rows.take(count) {
                if u16::from_be(row[port / 4] as u16) == PORT {
                    if row[owner / 4] != pid {
                        return false;
                    }
                    if family == AF_INET {
                        let ip = row[std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwLocalAddr) / 4];
                        if ip.to_ne_bytes() != [127, 0, 0, 1] {
                            return false;
                        }
                        seen = true;
                    }
                }
            }
            break;
        }
    }
    seen
}

struct Api {
    agent: ureq::Agent,
    auth: String,
    owner: (u32, u64),
    deadline: Instant,
}

impl Api {
    fn connect(port: u16, budget: Duration) -> Result<Self> {
        ensure!(port == PORT, "只允许读取本机 Hindsight 服务");
        let base = std::env::var_os("USERPROFILE").ok_or_else(|| anyhow!(OWNER_ERROR))?;
        let base = Path::new(&base).join(".memory-failover");
        let owner: (u32, u64) = fs::read(base.join("api.owner"))
            .ok()
            .and_then(|v| serde_json::from_slice(&v).ok())
            .ok_or_else(|| anyhow!(OWNER_ERROR))?;
        let key = fs::read_to_string(base.join("api.key")).unwrap_or_default();
        ensure!(hex(key.trim(), 64), "缺少有效的 Hindsight 本机凭据");
        let config = ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_millis(650)))
            .timeout_global(Some(budget.min(Duration::from_secs(4))))
            .build();
        Ok(Self {
            agent: config.into(),
            owner,
            auth: format!("Bearer {}", key.trim()),
            deadline: Instant::now() + budget,
        })
    }

    fn get(&self, path: &str, params: &[(&str, &str)]) -> Result<Value> {
        ensure!(
            Instant::now() < self.deadline,
            "Hindsight 读取耗时过长，请缩小搜索范围"
        );
        let (pid, birth) = self.owner;
        ensure!(same_process(pid, birth) && owned_listener(pid), OWNER_ERROR);
        let mut req = self
            .agent
            .get(format!("{ENDPOINT}{path}"))
            .header("Authorization", self.auth.as_str());
        for (k, v) in params {
            req = req.query(*k, *v);
        }
        let mut response = req
            .call()
            .map_err(|_| anyhow!("无法连接本机 Hindsight 或请求超时"))?;
        match response.status().as_u16() {
            200 => (),
            401 | 403 => bail!("Hindsight 未授权读取当前项目"),
            404 => bail!("Hindsight 尚无此项目或文档"),
            code => bail!("Hindsight 读取失败（HTTP {code}）"),
        }
        let bytes = response
            .body_mut()
            .with_config()
            .limit(4 * 1024 * 1024)
            .read_to_vec()
            .map_err(|_| anyhow!("Hindsight 响应过大或读取中断"))?;
        serde_json::from_slice(&bytes).map_err(|_| anyhow!(FORMAT_ERROR))
    }
}

pub fn health(p: &Project) -> bool {
    // A new project may not have a bank until the first retain.
    Api::connect(p.port, Duration::from_millis(1400))
        .and_then(|api| api.get("", &[("limit", "1")]))
        .is_ok_and(|v| v["banks"].is_array())
}

fn client<'a>(doc: &'a Value, allowed: &[String]) -> Option<&'a str> {
    let tags = doc["tags"].as_array()?;
    if !tags.iter().any(|t| t == TAG) {
        return None;
    }
    let mut sources = tags.iter().filter_map(Value::as_str).filter(|&t| t != TAG);
    let name = sources.next()?;
    if sources.next().is_some() {
        return None;
    }
    let policy = match name {
        "web-gemini" | "web-chatgpt" => "web",
        "codex" | "agy" | "gemini" => name,
        _ => return None,
    };
    allowed.iter().any(|v| v == policy).then_some(name)
}

fn millis(date: &str) -> Result<i64> {
    DateTime::parse_from_rfc3339(date)
        .map(|v| v.timestamp_millis())
        .map_err(|_| anyhow!(FORMAT_ERROR))
}

struct Item {
    id: String,
    at: i64,
    client: String,
}

fn item(doc: &Value, bank: &str, allowed: &[String], searching: bool) -> Result<Option<Item>> {
    ensure!(doc["bank_id"] == bank, SCOPE_ERROR);
    let Some(name) = client(doc, allowed) else {
        return Ok(None);
    };
    let Some(id) = doc["id"].as_str().filter(|v| identifier(v)) else {
        return Ok(None);
    };
    // GET documents?q= also returns ID-only matches, which are not text hits.
    if searching
        && !doc["matched_fields"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == "original_text"))
    {
        return Ok(None);
    }
    let date = doc["retain_params"]["event_date"]
        .as_str()
        .or_else(|| doc["created_at"].as_str())
        .ok_or_else(|| anyhow!(FORMAT_ERROR))?;
    Ok(Some(Item {
        id: id.into(),
        at: millis(date)?,
        client: name.into(),
    }))
}

fn record(doc: &Value, bank: &str, row: Item, allowed: &[String]) -> Result<Record> {
    ensure!(
        doc["bank_id"] == bank
            && doc["id"] == row.id
            && client(doc, allowed) == Some(row.client.as_str()),
        SCOPE_ERROR
    );
    let text = doc["original_text"]
        .as_str()
        .ok_or_else(|| anyhow!(FORMAT_ERROR))?;
    let (header, body) = text.split_once('\n').ok_or_else(|| anyhow!(FORMAT_ERROR))?;
    let (stamp, label) = header
        .split_once(' ')
        .ok_or_else(|| anyhow!(FORMAT_ERROR))?;
    ensure!(
        label == format!("[{}]", row.client)
            && body.starts_with("用户任务：")
            && body.contains("\n本轮结果："),
        FORMAT_ERROR
    );
    // Only the bridge's one-way document ID survives. It is not a native thread ID.
    Ok(Record {
        id: row.id.clone(),
        session: row.id,
        at: millis(stamp)?,
        client: row.client,
        role: "pair".into(),
        text: clean(body),
        source: "hindsight".into(),
    })
}

fn read_bank(
    api: &Api,
    bank: &str,
    clients: &[String],
    query: &str,
    offset: usize,
    limit: usize,
) -> Result<Vec<Record>> {
    ensure!(identifier(bank), SCOPE_ERROR);
    let path = format!("/{bank}/documents");
    let query = query.trim();
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = String::new();
    let mut before = String::new();
    loop {
        let mut params = vec![
            ("limit", "1000"),
            ("tags", TAG),
            ("time_field", "created_at"),
        ];
        if !query.is_empty() {
            params.push(("q", query));
        }
        if !cursor.is_empty() {
            params.push(("cursor", &cursor));
        }
        if !before.is_empty() {
            params.push(("end_date", &before));
        }
        let page = api.get(&path, &params)?;
        let docs = page["items"]
            .as_array()
            .ok_or_else(|| anyhow!(FORMAT_ERROR))?;
        for doc in docs {
            if let Some(row) = item(doc, bank, clients, !query.is_empty())? {
                if seen.insert(row.id.clone()) {
                    items.push(row);
                }
            }
        }
        if page["total_is_estimate"] == true {
            // The local backend caps q at 1,000 rows. Continue with an older
            // time window, repeating the last timestamp to retain tied rows.
            let last = docs
                .last()
                .and_then(|d| d["created_at"].as_str())
                .ok_or_else(|| anyhow!(FORMAT_ERROR))?;
            let t = DateTime::parse_from_rfc3339(last).map_err(|_| anyhow!(FORMAT_ERROR))?;
            let bound = t
                .checked_add_signed(chrono::Duration::microseconds(1))
                .ok_or_else(|| anyhow!(FORMAT_ERROR))?
                .to_rfc3339();
            ensure!(bound != before, "同一时间匹配过多，请缩小搜索范围");
            before = bound;
            cursor.clear();
        } else if let Some(next) = page["next_cursor"].as_str().filter(|v| !v.is_empty()) {
            ensure!(next != cursor, FORMAT_ERROR);
            cursor = next.into();
        } else {
            break;
        }
    }
    // A queued turn may have reached Hindsight much later than it occurred.
    items.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.id.cmp(&b.id)));
    let mut result = Vec::new();
    for row in items.into_iter().skip(offset).take(limit) {
        let doc = api.get(&format!("{path}/{}", row.id), &[])?;
        result.push(record(&doc, bank, row, clients)?);
    }
    Ok(result)
}

pub fn fetch(p: &Project, query: &str, offset: usize, limit: usize) -> Result<Vec<Record>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let api = Api::connect(p.port, Duration::from_secs(12))?;
    read_bank(&api, &p.bank, &p.clients, query, offset, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const BANK: &str = "mf-11111111111111111111111111111111";
    const ID: &str = "mf-22222222222222222222222222222222";

    #[test]
    fn wrong_port_or_process_stops_before_reading() {
        assert!(Api::connect(19078, Duration::from_secs(1)).is_err());
        let api = Api {
            owner: (std::process::id(), 0),
            auth: "unused".into(),
            agent: ureq::Agent::config_builder().proxy(None).build().into(),
            deadline: Instant::now() + Duration::from_secs(2),
        };
        assert_eq!(api.get("", &[]).unwrap_err().to_string(), OWNER_ERROR);
    }

    fn sample() -> Value {
        json!({"id":ID, "bank_id":BANK, "tags":[TAG,"codex"],"matched_fields":["original_text"],
            "created_at":"2026-12-29T11:00:00Z","retain_params":{"event_date":"2026-12-29T10:54:00+00:00"},
            "original_text":"2026-12-29T10:54:00.000Z [codex]\n用户任务：示例\n本轮结果：完成"})
    }
    #[test]
    fn restrict_scope_client_and_text_hits() {
        let allowed = ["codex".to_owned()];
        let mut doc = sample();
        assert!(!identifier("mf-../other"));
        assert!(Api::connect(12345, Duration::from_secs(1)).is_err());
        assert!(item(&doc, ID, &allowed, false).is_err());
        assert!(item(&doc, BANK, &[], false).unwrap().is_none());
        doc["matched_fields"] = json!(["id"]);
        assert!(item(&doc, BANK, &allowed, true).unwrap().is_none());
        doc["tags"] = json!(["codex"]);
        assert!(item(&doc, BANK, &allowed, false).unwrap().is_none());
        doc["tags"] = json!([TAG, "web-chatgpt"]);
        assert_eq!(client(&doc, &allowed), None);
        assert_eq!(client(&doc, &["web".into()]), Some("web-chatgpt"));
    }
    #[test]
    fn verify_detail_id_and_keep_event_time() {
        let allowed = ["codex".to_owned()];
        let mut doc = sample();
        let row = || item(&sample(), BANK, &allowed, true).unwrap().unwrap();
        let r = record(&doc, BANK, row(), &allowed).unwrap();
        assert_eq!(r.at, row().at);
        assert!(r.text.contains("本轮结果：完成"));
        doc["id"] = json!(BANK);
        assert!(record(&doc, BANK, row(), &allowed).is_err());
        doc["id"] = json!(ID);
        doc["tags"] = json!([TAG, "agy"]);
        assert!(record(&doc, BANK, row(), &allowed).is_err());
    }

    #[test]
    #[ignore = "Requires this PC's running bridge and isolated desktop QA bank"]
    fn live_matches_daemon_and_reads_bank() -> Result<()> {
        use std::os::windows::process::CommandExt;
        let home = std::env::var_os("USERPROFILE").unwrap();
        let b = Path::new(&home).join(".memory-failover");
        let status=std::process::Command::new(b.join("env/Scripts/python.exe"))
            .args(["-I","-B","-c","import sys,runpy; d=runpy.run_path(sys.argv[1]); sys.exit(0 if d['ready']() else 1)"])
            .arg(b.join("daemon.py")).current_dir(&b).creation_flags(0x08000000)
            .output()?.status;
        let api = Api::connect(PORT, Duration::from_secs(20))?;
        let (pid, birth) = api.owner;
        assert_eq!(
            same_process(pid, birth) && owned_listener(pid),
            status.success()
        );
        assert!(status.success() && !same_process(pid, birth + 1) && !owned_listener(0));
        let bank = "mf-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let clients = ["agy".to_owned(), "codex".to_owned()];
        let r = read_bank(&api, bank, &clients, "AFTERPAGE-DEMO-02", 0, 2)?;
        assert_eq!(r.len(), 2);
        assert!(r[0].at > r[1].at);
        let next = read_bank(&api, bank, &clients, "AFTERPAGE-DEMO-02", 1, 1)?;
        assert_eq!(r[1].id, next[0].id);
        let hits = read_bank(&api, bank, &clients, "继续之前的工作", 0, 3)?;
        assert!(!hits.is_empty() && hits.iter().all(|r| r.text.contains("继续之前的工作")));
        Ok(())
    }
}
