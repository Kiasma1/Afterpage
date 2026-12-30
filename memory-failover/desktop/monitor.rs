//! Snapshot of the existing bridge. No drain, retries, policy changes or locks.
use anyhow::{Result, anyhow, ensure};
use chrono::{DateTime, Days, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const UNSAFE: &str = "监控路径与本机桥接目录不符，已停止读取";
const BUSY: &str = "监控文件暂时无法读取，请刷新";
const REPARSE: u32 = 0x0400; // FILE_ATTRIBUTE_REPARSE_POINT
const OPEN_REPARSE: u32 = 0x0020_0000; // FILE_FLAG_OPEN_REPARSE_POINT

fn directory(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            ensure!(m.is_dir() && m.file_attributes() & REPARSE == 0, UNSAFE);
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(anyhow!(BUSY)),
    }
}

// A drain can remove a queue item between enumeration and opening. A missing
// item isn't an error. Refuse reparse points and never follow a final symlink.
fn read(path: &Path, cap: u64) -> Result<Option<Vec<u8>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(OPEN_REPARSE)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(anyhow!(BUSY)),
    };
    let meta = file.metadata().map_err(|_| anyhow!(BUSY))?;
    ensure!(
        meta.is_file() && meta.file_attributes() & REPARSE == 0,
        UNSAFE
    );
    let mut buf = Vec::new();
    file.take(cap + 1)
        .read_to_end(&mut buf)
        .map_err(|_| anyhow!(BUSY))?;
    ensure!(buf.len() as u64 <= cap, "监控文件超出桥接大小范围");
    Ok(Some(buf))
}

fn entries(dir: &Path, mut visit: impl FnMut(&str, &Path) -> Result<()>) -> Result<()> {
    if !directory(dir)? {
        return Ok(());
    }
    for entry in fs::read_dir(dir).map_err(|_| anyhow!(BUSY))? {
        let entry = entry.map_err(|_| anyhow!(BUSY))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(_) => return Err(anyhow!(BUSY)),
        };
        if meta.is_file() && meta.file_attributes() & REPARSE == 0 {
            visit(&name, &entry.path())?;
        }
    }
    Ok(())
}

fn hash(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn named(file: &str, prefix: &str, suffix: &str) -> bool {
    file.strip_prefix(prefix)
        .and_then(|s| s.strip_suffix(suffix))
        .is_some_and(hash)
}

// Match ai-memory 3.7.5's created_ms_from_name. Its recovery directory,
// temporary entries and capacity/drain locks are not pending events.
fn spool_event(name: &str) -> bool {
    let Some((stamp, rest)) = name.split_once('-') else {
        return false;
    };
    stamp.len() == 13
        && stamp.bytes().all(|c| c.is_ascii_digit())
        && rest.contains('-')
        && rest.ends_with(".json")
}
pub fn spool() -> Result<usize> {
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or_else(|| anyhow!(UNSAFE))?);
    let store = local.join("ai-memory");
    ensure!(local.is_absolute() && directory(&store)?, UNSAFE);
    let mut count = 0;
    entries(&store.join("hook-spool"), |name, _| {
        count += usize::from(spool_event(name));
        Ok(())
    })?;
    Ok(count)
}

#[derive(Deserialize)]
struct Job {
    #[serde(default)]
    conflict: bool,
}

// Queue JSON is read only for this flag. Serde skips all other fields,
// including prompts and replies. Do not serialize parse errors or file names.
fn counts(dir: &Path) -> Result<(usize, usize, usize)> {
    let (mut pending, mut conflicts, mut receipts) = (0, 0, 0);
    entries(&dir.join("queue"), |name, path| {
        if (named(name, "mf-", ".json") || named(name, "web-", ".json"))
            && let Some(body) = read(path, 1024 * 1024)?
        {
            let job: Job =
                serde_json::from_slice(&body).map_err(|_| anyhow!("队列条目格式异常"))?;
            pending += 1;
            conflicts += usize::from(job.conflict);
        }
        Ok(())
    })?;
    entries(&dir.join("done"), |name, _| {
        // web-*.ok records the primary page; mf-*.ok confirms the backup.
        receipts += usize::from(named(name, "mf-", ".ok"));
        Ok(())
    })?;
    Ok((pending, conflicts, receipts))
}

#[derive(Serialize)]
struct Event {
    at: i64,
    client: String,
    kind: String,
    fault: bool,
}

fn parse(line: &str) -> Option<Event> {
    let mut words = line.split_ascii_whitespace();
    let (when, client, kind) = (words.next()?, words.next()?, words.next()?);
    if words.next().is_some() || when.len() > 35 {
        return None;
    }
    let fault = match (client, kind) {
        ("primary", "healthy") => false,
        ("primary", "down" | "denied" | "missing" | "configuration" | "invalid") => true,
        ("read", "hindsight" | "both-unavailable") => true,
        ("worker", "launch-failed") | ("queue", "queued") => true,
        ("queue", code)
            if code.strip_prefix("http-").is_some_and(|d| {
                d.len() == 3
                    && d.bytes().all(|c| c.is_ascii_digit())
                    && matches!(d.as_bytes()[0], b'1'..=b'5')
            }) =>
        {
            true
        }
        ("codex" | "agy" | "gemini" | "web-chatgpt" | "web-gemini", "accepted" | "completed") => {
            false
        }
        ("web-chatgpt" | "web-gemini", "primary-written") => false,
        (
            "codex" | "agy" | "gemini" | "web-chatgpt" | "web-gemini",
            "conflict" | "policy-hold" | "queue-full",
        ) => true,
        ("codex", "end-confirmed") => false,
        ("codex", "end-unconfirmed" | "sweep-unavailable") => true,
        ("codex" | "agy" | "gemini", "resume-verified" | "resume-native" | "resume-web") => false,
        (
            "codex" | "agy" | "gemini",
            "resume-ambiguous" | "resume-unavailable" | "no-final-reply" | "transcript-unreadable",
        ) => true,
        _ => return None,
    };
    let at = DateTime::parse_from_rfc3339(when).ok()?.timestamp_millis();
    if !(0..4_102_444_800_000).contains(&at) {
        return None;
    }
    Some(Event {
        at,
        client: client.into(),
        kind: kind.into(),
        fault,
    })
}

#[derive(Serialize)]
struct Day {
    day: String,
    accepted: usize,
    completed: usize,
}

fn history(mut rows: Vec<Event>, today: NaiveDate) -> Value {
    rows.sort_by_key(|v| std::cmp::Reverse(v.at));
    let mut days: Vec<_> = (0..7)
        .rev()
        .map(|i| Day {
            day: (today - Days::new(i)).to_string(),
            accepted: 0,
            completed: 0,
        })
        .collect();
    for e in &rows {
        if !matches!(e.kind.as_str(), "completed" | "accepted") {
            continue;
        }
        let Some(dt) = DateTime::from_timestamp_millis(e.at) else {
            continue;
        };
        let age = (today - dt.with_timezone(&Local).date_naive()).num_days();
        if (0..7).contains(&age) {
            let day = &mut days[6 - age as usize];
            if e.kind == "completed" {
                day.completed += 1
            } else {
                day.accepted += 1
            }
        }
    }
    let faults: Vec<_> = rows.iter().filter(|e| e.fault).take(500).collect();
    json!({
        "last":rows.first().map(|e|e.at),
        "lastCompleted":rows.iter().find(|e|e.kind=="completed").map(|e|e.at),
        "events":&rows[..rows.len().min(500)],"faults":faults,"days":days,
    })
}

fn watch(body: &[u8]) -> Option<i64> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let ms = value["updated"].as_i64()?.checked_mul(1000)?;
    (0..4_102_444_800_000).contains(&ms).then_some(ms)
}

pub fn inspect(p: &crate::Project) -> Result<Value> {
    let base = crate::base()?;
    let data = base.join("data");
    let dir = &p.dir;
    ensure!(
        dir.parent() == Some(data.as_path())
            && dir.file_name().and_then(|s| s.to_str()).is_some_and(hash),
        UNSAFE
    );
    ensure!(directory(&base)?, UNSAFE);
    let mut rows = Vec::new();
    let (pending, conflicts, receipts) = if directory(&data)? && directory(dir)? {
        for name in ["events.log.old", "events.log"] {
            // The bridge rolls the log once at 256 KiB. Ignore incomplete or
            // unknown lines without surfacing their raw text in the UI.
            if let Some(buf) = read(&dir.join(name), 512 * 1024)? {
                rows.extend(String::from_utf8_lossy(&buf).lines().filter_map(parse));
            }
        }
        counts(dir)?
    } else {
        (0, 0, 0)
    };
    let updated = read(&base.join("watch-state.json"), 8192)
        .ok()
        .flatten()
        .as_deref()
        .and_then(watch);
    let mut info = history(rows, Local::now().date_naive());
    info["watch"] = json!(updated);
    info["spool"] = json!(spool().ok());
    info["pending"] = json!(pending);
    info["conflicts"] = json!(conflicts);
    info["receipts"] = json!(receipts);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_known_states_are_displayed() {
        let row = |s: &str| parse(&format!("2026-12-29T10:54:43.674Z {s}"));
        for state in [
            "primary down",
            "read hindsight",
            "read both-unavailable",
            "queue http-503",
            "codex resume-ambiguous",
            "agy policy-hold",
            "web-gemini queue-full",
        ] {
            assert!(row(state).unwrap().fault);
        }
        for state in [
            "primary healthy",
            "codex completed",
            "agy resume-verified",
            "web-chatgpt primary-written",
        ] {
            assert!(!row(state).unwrap().fault);
        }
        for state in [
            "codex completed extra",
            "primary secret",
            "x down",
            "queue http-401secret",
            "read healthy",
            "codex user-prompt",
            "queue http-000",
        ] {
            assert!(row(state).is_none());
        }
        assert!(parse("bad agy completed").is_none());
    }

    #[test]
    fn local_days_include_all_events_before_limiting_history() {
        let row = |s: &str| parse(&format!("2026-12-29T10:54:43.674Z {s}")).unwrap();
        let now = row("codex accepted").at;
        let today = DateTime::from_timestamp_millis(now)
            .unwrap()
            .with_timezone(&Local)
            .date_naive();
        let mut rows = vec![
            row("web-chatgpt primary-written"),
            row("agy accepted"),
            row("read hindsight"),
        ];
        rows.extend((0..508).map(|_| row("codex completed")));
        rows.last_mut().unwrap().at += 1;
        rows[2].at -= 1;
        rows.push(parse("2026-12-19T10:00:00Z codex completed").unwrap());
        let v = history(rows, today);
        assert_eq!(v["last"], now + 1);
        assert_eq!(v["lastCompleted"], now + 1);
        assert_eq!(v["events"].as_array().unwrap().len(), 500);
        assert_eq!(v["faults"][0]["kind"], "hindsight");
        assert_eq!(v["days"][6]["completed"], 508);
        assert_eq!(v["days"][6]["accepted"], 1);
        assert_eq!(v["days"][0]["day"], (today - Days::new(6)).to_string());
        let empty = history(vec![], today);
        assert!(empty["last"].is_null());
        assert_eq!(empty["days"].as_array().unwrap().len(), 7);
    }

    #[test]
    fn queue_lock_receipt_spool_and_watch_formats() {
        let id = "11111111111111111111111111111111";
        assert!(named(&format!("mf-{id}.ok"), "mf-", ".ok"));
        assert!(!named(&format!("web-{id}.ok"), "mf-", ".ok"));
        assert!(!named(&format!("mf-{id}.json.lock"), "mf-", ".json"));
        assert!(!named(&format!("mf-{id}.json.abc.tmp"), "mf-", ".json"));
        assert!(spool_event("1798541585000-3-a-b.json"));
        assert!(!spool_event("1798541585000-3-a-b.json.lock"));
        assert!(!spool_event("._1798541585000-3-a-b.json"));
        assert!(
            serde_json::from_str::<Job>(r#"{"conflict":true,"content":"sensitive"}"#)
                .unwrap()
                .conflict
        );
        assert_eq!(watch(br#"{"updated":1798541585}"#), Some(1798541585000));
        assert_eq!(watch(br#"{"updated":1798541585000}"#), None);
    }
}
