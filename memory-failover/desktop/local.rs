//! Per-user notes. This mode never loads a bridge, scans project folders or contacts a service.
use crate::{PAGE, Request, local_root};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{fs, io::ErrorKind, os::windows::fs::MetadataExt, path::Path, time::Duration};

const INBOX: &str = "收件箱";
const CHANGED: &str = "记忆已更改或不存在，请刷新后重试";

fn regular(path: &Path, directory: bool) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => {
            ensure!(
                meta.file_attributes() & 0x400 == 0
                    && if directory {
                        meta.is_dir()
                    } else {
                        meta.is_file()
                    },
                "本地记忆路径不可用"
            );
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).context("无法核对本地记忆路径"),
    }
}

fn open(root: &Path, create: bool) -> Result<Connection> {
    ensure!(root.is_absolute(), "本地记忆路径无效");
    if !regular(root, true)? && create {
        fs::create_dir_all(root)?;
        ensure!(regular(root, true)?, "无法建立本地记忆目录");
    }
    let path = root.join("local.sqlite3");
    if !regular(&path, false)? && !create {
        // Opening an empty inbox (including --check-ui) leaves no database on disk.
        return Ok(Connection::open_in_memory()?);
    }
    for suffix in ["-journal", "-wal", "-shm"] {
        regular(&root.join(format!("local.sqlite3{suffix}")), false)?;
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let db = Connection::open_with_flags(path, flags)?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;")?;
    Ok(db)
}

pub(super) fn dispatch(r: &Request) -> Result<Value> {
    let mut db = open(&local_root()?, r.action == "local-save")
        .context("无法打开本地记忆，请检查当前用户的数据目录")?;
    execute(&mut db, r)
}

fn execute(db: &mut Connection, r: &Request) -> Result<Value> {
    let project = if r.bank.is_empty() && r.action == "local-list" {
        INBOX
    } else {
        r.bank.trim()
    };
    ensure!(
        !project.is_empty()
            && project.chars().count() <= 48
            && !project.chars().any(char::is_control),
        "项目名应为 1 至 48 个字符"
    );
    ensure!(
        r.query.chars().count() <= 160 && !r.query.contains('\0') && r.offset <= 2_000_000,
        "请缩短关键词或缩小搜索范围"
    );
    let behavior = match r.action.as_str() {
        "local-list" => TransactionBehavior::Deferred,
        "local-save" => {
            ensure!(
                !r.text.trim().is_empty()
                    && !r.text.contains('\0')
                    && r.text.chars().count() <= 16_000,
                "记忆正文应为 1 至 16000 个字符"
            );
            TransactionBehavior::Immediate
        }
        "local-delete" if r.confirm => TransactionBehavior::Immediate,
        "local-delete" => bail!("请先确认删除"),
        _ => bail!("未知的本地记忆操作"),
    };
    let tx = db
        .transaction_with_behavior(behavior)
        .context("本地记忆忙，请稍后再试")?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version == 0 {
        let empty: bool = tx.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)",
            [],
            |row| row.get(0),
        )?;
        ensure!(empty, "无法识别本地记忆数据库");
        match r.action.as_str() {
            "local-list" => {
                return Ok(json!({
                    "projects":[{"name":INBOX,"count":0}],"items":[],"more":false,"total":0
                }));
            }
            "local-delete" => bail!(CHANGED),
            _ => tx.execute_batch(
                "CREATE TABLE notes (
                    id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
                    project TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
                 );
                 CREATE INDEX notes_project_at ON notes(project, at DESC);
                 PRAGMA user_version=1;",
            )?,
        }
    } else {
        ensure!(version == 1, "本地记忆格式不兼容，请检查续页版本");
    }
    let reply = if r.action == "local-list" {
        list(&tx, project, r)?
    } else if r.action == "local-save" && r.id.is_empty() {
        ensure!(r.query.is_empty(), "新建记忆时不应指定旧版本");
        let at = chrono::Utc::now().timestamp_millis();
        tx.query_row(
            "INSERT INTO notes(project,body,at)
             VALUES (?1,?2,max(?3,coalesce((SELECT max(at)+1 FROM notes WHERE project=?1),0)))
             RETURNING id,at",
            params![project, r.text, at],
            |row| Ok(json!({"id":row.get::<_,String>(0)?,"at":row.get::<_,i64>(1)?})),
        )?
    } else {
        ensure!(
            r.id.len() == 32 && r.id.bytes().all(|c| c.is_ascii_hexdigit()),
            "记忆编号无效"
        );
        let old = r.query.parse::<i64>().context("缺少有效的记忆版本")?;
        ensure!(old > 0 && old.to_string() == r.query, "记忆版本无效");
        if r.action == "local-delete" {
            let changed = tx.execute(
                "DELETE FROM notes WHERE project=?1 AND id=?2 AND at=?3",
                params![project, r.id, old],
            )?;
            ensure!(changed == 1, CHANGED);
            json!({})
        } else {
            let now = chrono::Utc::now().timestamp_millis();
            let at = tx.query_row(
                "UPDATE notes SET body=?4, at=max(?5,(SELECT max(at)+1 FROM notes WHERE project=?1))
                 WHERE project=?1 AND id=?2 AND at=?3 RETURNING at",
                params![project, r.id, old, r.text, now],
                |row| row.get::<_, i64>(0),
            ).context(CHANGED)?;
            json!({"id":r.id,"at":at})
        }
    };
    tx.commit()
        .context("本地记忆未能提交，请检查磁盘空间并刷新")?;
    Ok(reply)
}

fn list(db: &Connection, project: &str, r: &Request) -> Result<Value> {
    let mut projects = vec![json!({"name": INBOX, "count": 0})];
    let mut groups =
        db.prepare("SELECT project,count(*) FROM notes GROUP BY project ORDER BY project")?;
    let mut names = groups.query([])?;
    while let Some(row) = names.next()? {
        let name: String = row.get(0)?;
        let count: i64 = row.get(1)?;
        if name == INBOX {
            projects[0]["count"] = json!(count);
        } else {
            projects.push(json!({"name":name,"count":count}));
        }
    }
    let total: i64 = db.query_row(
        "SELECT count(*) FROM notes WHERE project=?1 AND instr(lower(body), lower(?2))>0",
        params![project, r.query],
        |row| row.get(0),
    )?;
    let mut stmt = db.prepare(
        "SELECT id,body,at FROM notes WHERE project=?1 AND instr(lower(body), lower(?2))>0
         ORDER BY at DESC,id DESC LIMIT ?3 OFFSET ?4",
    )?;
    let rows = stmt.query_map(params![project,r.query,PAGE as i64,r.offset as i64], |row| {
        Ok(json!({"id":row.get::<_,String>(0)?,"text":row.get::<_,String>(1)?,"at":row.get::<_,i64>(2)?}))
    })?;
    let items = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"projects":projects,"items":items,"total":total,"more":((r.offset+items.len()) as i64) < total}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &str, project: &str) -> Request {
        Request {
            action: action.into(),
            bank: project.into(),
            ..Default::default()
        }
    }

    #[test]
    fn isolates_projects_and_rejects_stale_changes() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let mut r = request("local-list", "");
        assert_eq!(execute(&mut db, &r)?["projects"][0]["name"], INBOX);
        r = request("local-save", "甲");
        r.text = "中文 100%_ABC".into();
        let saved = execute(&mut db, &r)?;
        assert_eq!(execute(&mut db, &request("local-list", "乙"))?["total"], 0);
        let mut search = request("local-list", "甲");
        search.query = "%_abc".into();
        assert_eq!(execute(&mut db, &search)?["total"], 1);
        search.query = "%_x".into();
        assert_eq!(execute(&mut db, &search)?["total"], 0);
        r.id = saved["id"].as_str().unwrap().into();
        r.query = saved["at"].to_string();
        r.text = "改动".into();
        r.bank = "乙".into();
        assert!(execute(&mut db, &r).is_err());
        r.bank = "甲".into();
        let edited = execute(&mut db, &r)?;
        assert!(execute(&mut db, &r).is_err());
        r.action = "local-delete".into();
        r.confirm = true;
        assert!(execute(&mut db, &r).is_err());
        r.query = edited["at"].to_string();
        r.confirm = false;
        assert!(execute(&mut db, &r).is_err());
        r.confirm = true;
        r.bank = "乙".into();
        assert!(execute(&mut db, &r).is_err());
        r.bank = "甲".into();
        execute(&mut db, &r)?;
        let after = execute(&mut db, &request("local-list", "甲"))?;
        assert_eq!(after["projects"], json!([{"name":INBOX,"count":0}]));
        Ok(())
    }

    #[test]
    fn validates_input_and_paginates_newest_first() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let mut r = request("local-save", INBOX);
        for text in [
            "  ".to_string(),
            "字".repeat(16_001),
            "bad\0value".to_string(),
        ] {
            r.text = text;
            assert!(execute(&mut db, &r).is_err());
        }
        r.text = "字".repeat(16_000);
        r.bank = "名".repeat(49);
        assert!(execute(&mut db, &r).is_err());
        r.bank = INBOX.into();
        execute(&mut db, &r)?;
        for i in 1..=PAGE {
            r.text = i.to_string();
            execute(&mut db, &r)?;
        }
        let mut first = request("local-list", "");
        let data = execute(&mut db, &first)?;
        assert_eq!(data["total"], PAGE + 1);
        assert_eq!(data["items"][0]["text"], PAGE.to_string());
        assert_eq!(data["more"], true);
        first.offset = PAGE;
        let data = execute(&mut db, &first)?;
        assert_eq!(data["items"].as_array().unwrap().len(), 1);
        assert_eq!(data["more"], false);
        first.query = "x".repeat(161);
        assert!(execute(&mut db, &first).is_err());
        Ok(())
    }

    #[test]
    fn fresh_profile_writes_only_on_save_and_survives_restart() -> Result<()> {
        let root = std::env::temp_dir().join(format!(
            "afterpage-local-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        assert!(!root.exists());
        let r = request("local-list", "");
        let first = execute(&mut open(&root, false)?, &r)?;
        assert_eq!(first["total"], 0);
        assert!(!root.exists());
        let mut write = request("local-save", INBOX);
        write.text = "重启后仍可找到这条记忆 🪻".into();
        let saved = execute(&mut open(&root, true)?, &write)?;
        {
            let mut db = open(&root, false)?;
            let tx = db.transaction()?;
            tx.execute("DELETE FROM notes", [])?;
            // No commit. The reader below must still see the last complete save.
        }
        let reopened = execute(&mut open(&root, false)?, &r)?;
        assert_eq!(reopened["total"], 1);
        assert_eq!(reopened["items"][0]["text"], write.text);
        assert_eq!(reopened["items"][0]["id"], saved["id"]);
        fs::remove_file(root.join("local.sqlite3"))?;
        fs::remove_dir(root)?;
        Ok(())
    }
}
