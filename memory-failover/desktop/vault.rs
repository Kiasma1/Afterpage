//! Fixed commands only. The helper uses the same private interpreter as Hindsight.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::io::Write;
use std::os::windows::fs::MetadataExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn valid(action: &str, id: &str) -> bool {
    match action {
        "list" | "create" => id.is_empty(),
        "verify" | "restore" => id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        _ => false,
    }
}

pub fn run(base: &Path, action: &str, id: &str) -> Result<Value> {
    ensure!(valid(action, id), "备份操作或编号无效");
    let home = PathBuf::from(std::env::var_os("USERPROFILE").context("缺少用户目录")?);
    let mut python = home.join(".memory-failover");
    ensure!(base == python, "备份目录不符");
    for part in ["", "env", "Scripts", "python.exe"] {
        if !part.is_empty() {
            python.push(part);
        }
        let attrs = python
            .symlink_metadata()
            .context("找不到 Hindsight 运行环境")?;
        ensure!(attrs.file_attributes() & 0x400 == 0, "备份运行路径含重定向");
    }
    let mut child = Command::new(python)
        .args(["-I", "-B", "-X", "utf8", "-", action, id])
        .current_dir(base)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()
        .context("无法启动本机备份助手")?;
    let sent = child
        .stdin
        .take()
        .context("备份助手未就绪")?
        .write_all(include_bytes!("vault.py"));
    let output = child.wait_with_output().context("等待备份助手失败")?;
    sent.context("无法传入备份助手")?;
    let reply: Value = serde_json::from_slice(&output.stdout).context("备份助手未返回结果")?;
    if let Some(reason) = reply.get("error").and_then(Value::as_str) {
        bail!("{}", reason);
    }
    ensure!(output.status.success(), "备份助手异常退出");
    Ok(reply)
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_known_commands_and_opaque_ids() {
        use super::valid;
        assert!(valid("list", ""));
        assert!(valid("restore", &"0".repeat(32)));
        for (op, id) in [
            ("list", "x"),
            ("verify", "../db"),
            ("restore", ""),
            ("delete", ""),
        ] {
            assert!(!valid(op, id));
        }
    }
}
