//! Read the project's visible turns only. The caller first verifies the
//! installed bridge's policy and read-only recent probe for this project.
use crate::{Project, Record};
use anyhow::{Result, anyhow, ensure};
use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

// Mirror memory.cjs clean() at the display boundary. Both databases and
// the search matcher see the same masking. Never index private payloads.
pub fn clean(raw: &str) -> String {
    static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        [
            (r"(?is)<(?:think|thinking|analysis|reasoning|thoughts?|system|developer|system_note)\b[^>]*>.*?(?:</(?:think|thinking|analysis|reasoning|thoughts?|system|developer|system_note)>|\z)", ""),
            (r"(\w+://)[^/\s@]+:[^/\s@]+@", "$1[redacted]@"),
            (r#"(?:密码|口令|密钥|令牌|验证码|访问凭证)\s*(?:为|是|[:=：])?\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s，。；,;]+)"#, "[redacted]"),
            (r"\b(?:AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b", "[redacted]"),
            (r"(?is)-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|\z)", "[private key]"),
            (r#"(?i)(?:^|[\s"'])(?:authorization|cookie|set-cookie|x-api-key|proxy-authorization)["']?\s*[:=][^\n]*"#, " [header]"),
            (r#"(?i)(\b(?:[\w-]*(?:password|passwd|secret|token|api[ _-]?key)|bearer)\b["']?[ \t]*(?:(?:[:=：]|\bis\b)[ \t]*)?(?:bearer[ \t]+)?)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)"#, "$1[redacted]"),
            (r"\b(?:sk-|gh[pousr]_|github_pat_|AIza|xox[baprs]-)[\w-]{10,}", "[redacted]"),
            (r"[\x00-\x08\x0b-\x1f\x7f]", ""),
        ].into_iter().map(|(rule, mask)| (Regex::new(rule).unwrap(), mask)).collect()
    });
    let mut text = raw.to_owned();
    for (rule, mask) in &*RULES {
        if let std::borrow::Cow::Owned(v) = rule.replace_all(&text, *mask) {
            text = v;
        }
    }
    text.trim().to_string()
}

fn local_path(s: &str) -> String {
    s.strip_prefix(r"\\?\")
        .unwrap_or(s)
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn canonical_file(path: &Path) -> Result<()> {
    let actual = fs::canonicalize(path)?;
    ensure!(
        path.is_absolute()
            && path.is_file()
            && !path.is_symlink()
            && local_path(&actual.to_string_lossy()) == local_path(&path.to_string_lossy()),
        "数据库路径无法验证"
    );
    Ok(())
}

fn open(path: &Path) -> Result<Connection> {
    canonical_file(path)?;
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN")?;
    Ok(db)
}

fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))[..32].into()
}
fn uuid(hex: &str) -> String {
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

// Only metadata is read from the client databases. Follow windows.cjs
// codexThread() / agyOwner(), including its exclusion of side conversations.
#[derive(Default)]
struct Owners {
    codex: Option<Connection>,
    agy: Vec<Connection>,
}
impl Owners {
    fn load(home: &Path, sessions: &[Thread]) -> Result<Self> {
        let mut owners = Self::default();
        if sessions.iter().any(|t| t.client == "codex") {
            let dir = home.join(".codex");
            if let Ok(other) = env::var("CODEX_HOME") {
                ensure!(
                    local_path(&other) == local_path(&dir.to_string_lossy()),
                    "Codex 用户目录不一致"
                );
            }
            owners.codex = Some(open(&dir.join("state_5.sqlite"))?);
        }
        if sessions.iter().any(|t| t.client == "agy") {
            for app in ["antigravity", "antigravity-cli", "antigravity-ide"] {
                let path = home
                    .join(".gemini")
                    .join(app)
                    .join("conversation_summaries.db");
                if path.try_exists()? {
                    owners.agy.push(open(&path)?);
                }
            }
            ensure!(!owners.agy.is_empty(), "找不到 Antigravity 主会话归属");
        }
        Ok(owners)
    }

    fn allowed(&self, p: &Project, t: &Thread) -> Result<bool> {
        match t.client {
            "codex" => {
                let db = self
                    .codex
                    .as_ref()
                    .ok_or_else(|| anyhow!("Codex 归属未核实"))?;
                let found: Option<String>=db.query_row(
                    "SELECT cwd FROM threads WHERE id=?1 AND attached_thread_parent_id IS NULL
                     AND agent_role IS NULL AND agent_path IS NULL AND agent_nickname IS NULL
                     AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=threads.id)
                     AND ((source='vscode' AND originator='Codex Desktop' AND thread_source IN ('agent_created_thread','user'))
                       OR (source IN ('exec','cli') AND thread_source='user'))",
                    [&t.sid],|row|row.get(0)).optional()?;
                Ok(found.is_some_and(|cwd| local_path(&cwd) == local_path(&p.root)))
            }
            "agy" => {
                let mut found = false;
                for db in &self.agy {
                    let (total,children):(i64,i64)=db.query_row(
                        "SELECT count(*), count(*) FILTER(WHERE coalesce(nesting_depth,0)<>0
                         OR trim(coalesce(parent_conversation_id,''))<>'' OR trim(coalesce(agent_name,''))<>'')
                         FROM conversation_summaries WHERE conversation_id=?1 COLLATE NOCASE",
                        [&t.sid],|row|Ok((row.get(0)?,row.get(1)?)))?;
                    if children > 0 {
                        return Ok(false);
                    }
                    found |= total > 0;
                }
                Ok(found)
            }
            "gemini" => {
                // No ownership database. Require a completed receipt produced
                // by the bridge after its main-agent and policy checks.
                let key = digest(&format!("gemini:{}", t.sid));
                let path = p.dir.join("turns").join(format!("{key}.json"));
                if !path.try_exists()? {
                    return Ok(false);
                }
                canonical_file(&path)?;
                let v: serde_json::Value = serde_json::from_slice(&fs::read(path)?)?;
                Ok(v["done"] == true && v["sid"] == t.sid && v["client"] == "gemini")
            }
            _ => Ok(false),
        }
    }
}

struct Thread {
    id: Vec<u8>,
    sid: String,
    client: &'static str,
}

#[derive(PartialEq, Eq)]
struct Scope {
    project: Vec<u8>,
    workspace: Vec<u8>,
}

fn allowed(p: &Project, client: &str) -> bool {
    p.clients.iter().any(|c| c == client)
}

fn candidates(db: &Connection, p: &Project) -> Result<(Option<Scope>, Vec<Thread>)> {
    ensure!(
        !db.query_row("SELECT EXISTS(SELECT 1 FROM users)", [], |row| row
            .get::<_, bool>(0))?,
        "当前主库启用了多用户权限，禁止从本机文件读取"
    );
    let mut scope = None;
    let mut threads = vec![];
    let mut stmt = db.prepare(
        r"SELECT s.id,lower(hex(s.id)),s.agent_kind,s.project_id,s.workspace_id,s.cwd,p.access_mode
         FROM sessions s JOIN projects p ON p.id=s.project_id AND p.workspace_id=s.workspace_id
         JOIN workspaces w ON w.id=s.workspace_id
         WHERE s.origin IS NULL AND s.actor_user IS NULL AND length(s.id)=16
           AND (?1='' OR p.name=?1) AND (?2='' OR w.name=?2)
           AND rtrim(replace(replace(s.cwd,'\\?\',''),'/','\'),'\')=?3 COLLATE NOCASE",
    )?;
    let root = local_path(&p.root);
    let mut rows = stmt.query(params![p.project, p.workspace, root])?;
    while let Some(row) = rows.next()? {
        if local_path(&row.get::<_, String>(5)?) != root {
            continue;
        }
        ensure!(row.get::<_, String>(6)? == "open", "当前项目未开放读取");
        let current = Scope {
            project: row.get(3)?,
            workspace: row.get(4)?,
        };
        if let Some(prev) = &scope {
            ensure!(prev == &current, "该目录对应多个主库项目，请先核对项目标记")
        } else {
            scope = Some(current)
        }
        let client = match row.get::<_, String>(2)?.as_str() {
            "codex" => "codex",
            "antigravity-cli" => "agy",
            "gemini-cli" => "gemini",
            _ => continue,
        };
        if allowed(p, client) {
            let hex: String = row.get(1)?;
            threads.push(Thread {
                id: row.get(0)?,
                sid: uuid(&hex),
                client,
            });
        }
    }
    if scope.is_none() && !p.project.is_empty() && !p.workspace.is_empty() {
        scope=db.query_row(
            "SELECT p.id,p.workspace_id FROM projects p JOIN workspaces w ON w.id=p.workspace_id
             WHERE p.name=?1 AND w.name=?2 AND p.access_mode='open'",
            params![p.project,p.workspace], |r| Ok(Scope{project:r.get(0)?,workspace:r.get(1)?})).optional()?;
    }
    Ok((scope, threads))
}

fn visible(raw: &str, client: &str) -> String {
    let raw = raw.trim();
    if [
        "<codex_delegation",
        "<environment_context",
        "<system-reminder",
        "<system_note",
        "# AGENTS.md instructions",
        "<developer_instructions",
        "<permissions instructions",
        "<turn_aborted",
        "<context_mode_recall",
    ]
    .iter()
    .any(|tag| raw.starts_with(tag))
    {
        return String::new();
    }
    let raw = if client == "gemini" {
        raw.split("\n--- Content from referenced files ---")
            .next()
            .unwrap_or("")
            .split("\n<system_note>")
            .next()
            .unwrap_or("")
    } else {
        raw
    };
    clean(raw)
}

struct Results {
    query: String,
    keep: usize,
    items: Vec<Record>,
}
impl Results {
    fn add(&mut self, item: Record) -> bool {
        if item.text.is_empty()
            || (!self.query.is_empty() && !item.text.to_lowercase().contains(&self.query))
        {
            return false;
        }
        self.items.push(item);
        true
    }
    fn trim(&mut self) {
        self.items
            .sort_unstable_by(|a, b| b.at.cmp(&a.at).then_with(|| b.id.cmp(&a.id)));
        self.items.truncate(self.keep);
    }
}

fn turns(
    db: &Connection,
    scope: &Scope,
    threads: &[Thread],
    owners: &Owners,
    p: &Project,
    result: &mut Results,
) -> Result<()> {
    let mut stmt=db.prepare(
        "SELECT lower(hex(id)), created_at/1000,kind,body
         FROM observations INDEXED BY idx_observations_session
         WHERE session_id=?1 AND project_id=?2 AND workspace_id=?3 AND kind IN ('user-prompt','stop')
         ORDER BY created_at DESC,id DESC")?;
    for t in threads {
        if !owners.allowed(p, t)? {
            continue;
        }
        let mut rows = stmt.query(params![t.id, scope.project, scope.workspace])?;
        let mut count = 0;
        while let Some(r) = rows.next()? {
            let role = if r.get::<_, String>(2)? == "user-prompt" {
                "user"
            } else {
                "assistant"
            };
            let body: String = r.get(3)?;
            let text = visible(&body, t.client);
            if result.add(Record {
                id: r.get(0)?,
                at: r.get(1)?,
                session: t.sid.clone(),
                client: t.client.into(),
                role: role.into(),
                text,
                source: "primary".into(),
            }) {
                count += 1;
                if count >= result.keep {
                    break;
                }
            }
        }
        result.trim();
    }
    Ok(())
}

// Only bridge-owned pages are eligible. Both the bank-scoped content digest
// and the original project's web write receipt must agree.
fn web_note(bank: &str, key: &str, body: &str) -> Option<(&'static str, String)> {
    let (site, body) = body
        .trim()
        .strip_prefix("# ")?
        .split_once(" 网页交接\n\n任务：")?;
    let client = match site {
        "chatgpt" => "web-chatgpt",
        "gemini" => "web-gemini",
        _ => return None,
    };
    let (task, answer) = body.split_once("\n\n本轮结果：")?;
    let stored = digest(&[bank, client, task, answer].join("\n"));
    if stored != key {
        return None;
    }
    Some((
        client,
        clean(&format!("任务：{task}\n\n本轮结果：{answer}")),
    ))
}

fn notes(
    db: &Connection,
    p: &Project,
    scope: &Scope,
    only: Option<&str>,
    result: &mut Results,
) -> Result<()> {
    if !allowed(p, "web") {
        return Ok(());
    }
    let mut stmt=db.prepare(
        "SELECT path,updated_at/1000,body FROM pages
         WHERE project_id=?1 AND workspace_id=?2 AND author_id IS NULL AND is_latest=1
           AND path GLOB 'notes/memory-web-*.md' AND (expires_at IS NULL OR expires_at>unixepoch()*1000000)
         ORDER BY updated_at DESC,path DESC")?;
    let mut rows = stmt.query(params![scope.project, scope.workspace])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        let path: String = row.get(0)?;
        let Some(key) = path
            .strip_prefix("notes/memory-web-")
            .and_then(|path| path.strip_suffix(".md"))
        else {
            continue;
        };
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let sid = format!("web-{key}");
        if only.is_some_and(|id| id != sid) {
            continue;
        }
        let receipt = p.dir.join("done").join(format!("{sid}.ok"));
        if !receipt.try_exists()? {
            continue;
        }
        canonical_file(&receipt)?;
        let Some((client, text)) = web_note(&p.bank, key, &row.get::<_, String>(2)?) else {
            continue;
        };
        if result.add(Record {
            id: sid.clone(),
            at: row.get(1)?,
            session: sid,
            client: client.into(),
            role: "note".into(),
            text,
            source: "primary".into(),
        }) {
            count += 1;
            if count >= result.keep {
                break;
            }
        }
    }
    result.trim();
    Ok(())
}

fn read(
    p: &Project,
    query: &str,
    only: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<Vec<Record>> {
    if limit == 0 {
        return Ok(vec![]);
    }
    let root = Path::new(&p.root);
    ensure!(
        root.is_absolute()
            && root.is_dir()
            && local_path(&p.root) == local_path(&fs::canonicalize(root)?.to_string_lossy()),
        "请先确认项目的原始目录"
    );
    ensure!(
        env::var_os("AI_MEMORY_DATA_DIR").is_none()
            && env::var_os("AI_MEMORY_CONFIG").is_none()
            && env::var("AI_MEMORY_SERVER_URL").map_or(true, |url| url == "http://127.0.0.1:49374"),
        "主库路径与当前部署不一致"
    );
    let local =
        PathBuf::from(env::var_os("LOCALAPPDATA").ok_or_else(|| anyhow!("缺少本机程序目录"))?);
    let home = PathBuf::from(env::var_os("USERPROFILE").ok_or_else(|| anyhow!("缺少用户目录"))?);
    let db = open(&local.join("ai-memory/db/memory.sqlite"))?;
    let (scope, mut threads) = candidates(&db, p)?;
    let Some(scope) = scope else {
        return Ok(vec![]);
    };
    if let Some(id) = only {
        threads.retain(|t| t.sid == id);
    }
    let owners = Owners::load(&home, &threads)?;
    let mut result = Results {
        query: query.trim().to_lowercase(),
        keep: offset.saturating_add(limit),
        items: vec![],
    };
    turns(&db, &scope, &threads, &owners, p, &mut result)?;
    if only.is_none_or(|id| id.starts_with("web-")) {
        notes(&db, p, &scope, only, &mut result)?;
    }
    if only.is_some() {
        ensure!(!result.items.is_empty(), "无法核实该会话在本项目的归属")
    }
    Ok(result.items.into_iter().skip(offset).collect())
}

pub fn fetch(p: &Project, query: &str, offset: usize, limit: usize) -> Result<Vec<Record>> {
    read(p, query, None, offset, limit)
}

pub fn session(p: &Project, id: &str, offset: usize, limit: usize) -> Result<Vec<Record>> {
    read(p, "", Some(id), offset, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Project {
        Project {
            root: r"D:\资料\Demo".into(),
            bank: "mf-example".into(),
            port: 19077,
            dir: PathBuf::new(),
            project: String::new(),
            workspace: String::new(),
            state: String::new(),
            clients: vec!["agy".into(), "codex".into(), "web".into()],
        }
    }

    #[test]
    fn mask_before_matching_and_display() {
        let raw = "项目 Alpha <thinking>仅内部</thinking>\n密码：口令示例 token='mockvalue'\nAuthorization: Bearer example\n保留<analysis>未闭合";
        let masked = clean(raw);
        assert!(masked.contains("项目 Alpha") && masked.contains("保留"));
        for hidden in ["仅内部", "口令示例", "mockvalue", "example", "未闭合"] {
            assert!(!masked.contains(hidden));
        }
        assert_eq!(
            clean("https://a:b@test.local"),
            "https://[redacted]@test.local"
        );
        assert_eq!(visible("<codex_delegation>omit", "codex"), "");
        assert_eq!(
            visible("任务\n--- Content from referenced files ---\n略", "gemini"),
            "任务"
        );
    }

    #[test]
    fn require_matching_web_bank_and_content() {
        let key = digest("bank\nweb-chatgpt\n任务A\n回复B");
        let raw = "# chatgpt 网页交接\n\n任务：任务A\n\n本轮结果：回复B";
        assert_eq!(web_note("bank", &key, raw).unwrap().0, "web-chatgpt");
        assert!(web_note("other", &key, raw).is_none());
        assert!(web_note("bank", &key, &raw.replace("回复B", "回复A")).is_none());
    }

    fn fixture() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(r"
        CREATE TABLE users(id BLOB);
        CREATE TABLE workspaces(id BLOB,name TEXT);
        CREATE TABLE projects(id BLOB,workspace_id BLOB,name TEXT,access_mode TEXT);
        CREATE TABLE sessions(id BLOB,project_id BLOB,workspace_id BLOB,cwd TEXT,
            agent_kind TEXT,origin TEXT,actor_user TEXT);
        CREATE TABLE observations(id BLOB,session_id BLOB,project_id BLOB,workspace_id BLOB,
            kind TEXT,body TEXT,created_at INTEGER);
        CREATE INDEX idx_observations_session ON observations(session_id,created_at);
        INSERT INTO workspaces VALUES(x'10','default');
        INSERT INTO projects VALUES(x'20',x'10','alpha','open');
        INSERT INTO sessions VALUES(zeroblob(16),x'20',x'10','\\?\d:\资料\DEMO\','codex',NULL,NULL);
        INSERT INTO sessions VALUES(randomblob(16),x'20',x'10','D:\资料\Demo\sub','codex',NULL,NULL);
        INSERT INTO sessions VALUES(randomblob(16),x'20',x'10','D:\资料\Demo','codex','imported',NULL);
        INSERT INTO sessions VALUES(randomblob(16),x'20',x'10','D:\资料\Demo','codex',NULL,'someone');
        INSERT INTO observations VALUES(x'01',zeroblob(16),x'20',x'10','user-prompt','中文搜索 Alpha',1200000);
        INSERT INTO observations VALUES(x'02',zeroblob(16),x'20',x'10','stop','<think>秘密</think>搜索结果',1300000);
        INSERT INTO observations VALUES(x'03',zeroblob(16),x'20',x'10','post-tool-use','搜索工具',1400000);
        INSERT INTO observations VALUES(x'04',zeroblob(16),x'21',x'10','stop','搜索其他项目',1500000);
        INSERT INTO observations VALUES(x'05',zeroblob(16),x'20',x'11','stop','搜索其他工作区',1600000);
        ")?;
        Ok(db)
    }

    #[test]
    fn reject_ambiguous_private_and_multiuser_projects() -> Result<()> {
        let db = fixture()?;
        let mut p = project();
        assert_eq!(candidates(&db, &p)?.1.len(), 1);
        db.execute_batch(r"INSERT INTO projects VALUES(x'21',x'10','beta','open');
            INSERT INTO sessions VALUES(randomblob(16),x'21',x'10','D:\资料\Demo','agy',NULL,NULL);")?;
        assert!(candidates(&db, &p).is_err());
        p.project = "alpha".into();
        assert_eq!(candidates(&db, &p)?.1.len(), 1);
        db.execute_batch("UPDATE projects SET access_mode='private' WHERE name='alpha'")?;
        assert!(candidates(&db, &p).is_err());
        db.execute_batch(
            "UPDATE projects SET access_mode='open';INSERT INTO users VALUES(x'01');",
        )?;
        assert!(candidates(&db, &p).is_err());
        Ok(())
    }

    #[test]
    fn allow_only_owned_visible_turns_in_one_scope() -> Result<()> {
        let db = fixture()?;
        let p = project();
        let (scope, threads) = candidates(&db, &p)?;
        let scope = scope.unwrap();
        let codex = Connection::open_in_memory()?;
        codex.execute_batch(
            r"
          CREATE TABLE threads(id TEXT,cwd TEXT,attached_thread_parent_id TEXT,agent_role TEXT,
             agent_path TEXT, agent_nickname TEXT, source TEXT,originator TEXT,thread_source TEXT);
          CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
          INSERT INTO threads VALUES('00000000-0000-0000-0000-000000000000','D:\资料\demo',
             NULL,NULL,NULL,NULL,'vscode','Codex Desktop','user');",
        )?;
        let owners = Owners {
            codex: Some(codex),
            agy: vec![],
        };
        let run = |q: &str, keep| -> Result<Vec<Record>> {
            let mut out = Results {
                query: q.into(),
                keep,
                items: vec![],
            };
            turns(&db, &scope, &threads, &owners, &p, &mut out)?;
            Ok(out.items)
        };
        let items = run("搜索", 10)?;
        assert_eq!(items.len(), 2);
        assert_eq!((items[0].at, items[0].text.as_str()), (1300, "搜索结果"));
        assert_eq!(run("搜索", 1)?.len(), 1);
        assert_eq!(run("alpha", 10)?[0].role, "user");
        assert!(run("秘密", 10)?.is_empty());
        owners
            .codex
            .as_ref()
            .unwrap()
            .execute("INSERT INTO thread_spawn_edges SELECT id FROM threads", [])?;
        assert!(run("", 10)?.is_empty());
        Ok(())
    }

    #[test]
    fn deny_ambiguous_antigravity_child() -> Result<()> {
        let mut owners = Owners::default();
        for parent in ["", "another-session"] {
            let db = Connection::open_in_memory()?;
            db.execute(
                "CREATE TABLE conversation_summaries(conversation_id TEXT,nesting_depth INTEGER,
                parent_conversation_id TEXT,agent_name TEXT)",
                [],
            )?;
            db.execute(
                "INSERT INTO conversation_summaries VALUES('sid',0,?1,'')",
                [parent],
            )?;
            owners.agy.push(db);
            let t = Thread {
                id: vec![],
                sid: "SID".into(),
                client: "agy",
            };
            assert_eq!(owners.allowed(&project(), &t)?, parent.is_empty());
        }
        Ok(())
    }
}
