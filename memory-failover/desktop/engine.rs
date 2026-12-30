use super::*;
use std::{fs, io, os::windows::io::AsRawHandle, process::Stdio};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    },
};

pub(super) fn command(kind: &str) -> Result<Command> {
    let dir = env::current_exe()?
        .parent()
        .context("缺少程序目录")?
        .join("engine");
    ensure!(
        dir.join("engine.cjs").is_file() && dir.join("node.exe").is_file(),
        "未安装双库运行环境"
    );
    let mut cmd = Command::new(dir.join("node.exe"));
    cmd.current_dir(&dir)
        .arg("--no-warnings")
        .arg(dir.join(if kind == "console" {
            "aim-runtime.cjs"
        } else {
            "engine.cjs"
        }))
        .arg(kind)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_EXTRA_CA_CERTS")
        .env_remove("NODE_USE_ENV_PROXY")
        .env_remove("NODE_COMPILE_CACHE")
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    Ok(cmd)
}

// Keep the launcher alive without a window. Windows stops only the descendants
// of this launch if the manager crashes or exits during an interrupted download.
pub(super) fn host(kind: &str) -> Result<()> {
    let mut cmd = command(kind)?;
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        ensure!(!job.is_null(), "无法创建后台任务");
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
        {
            CloseHandle(job);
            bail!("无法隔离后台任务")
        }
        let mut child = cmd.stdout(Stdio::null()).spawn()?;
        if AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
            let _ = child.kill();
            CloseHandle(job);
            bail!("无法隔离后台服务")
        }
        let result = if matches!(kind, "serve" | "enable") && installed() {
            crate::managed_tray::wait(&mut child)
        } else {
            child.wait()
        };
        CloseHandle(job);
        ensure!(result?.success(), "后台服务未正常结束");
    }
    Ok(())
}
pub(super) fn launch() -> Result<()> {
    Command::new(env::current_exe()?)
        .arg("--engine")
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::null())
        .spawn()?;
    Ok(())
}
pub(super) fn installed() -> bool {
    bridge_mode() == "missing" && command("serve").is_ok()
}
pub(super) fn dispatch(r: &Request) -> Result<Value> {
    ensure!(installed(), "已有独立桥接或缺少运行文件");
    let base = local_root()?.join("engine");
    if r.action == "engine-status" {
        let data = match fs::read(base.join("status.json")) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(json!({"starting":true})),
            Err(e) => return Err(e.into()),
        };
        ensure!(data.len() < 1024 * 1024, "双库状态异常");
        let mut v: Value = serde_json::from_slice(&data)?;
        ensure!(v.is_object(), "双库状态异常");
        v["stale"] = json!(
            chrono::Local::now()
                .timestamp_millis()
                .saturating_sub(v["at"].as_i64().unwrap_or(0))
                > 15000
        );
        v["paused"] = json!(base.join("paused").exists());
        return Ok(v);
    }
    let action = match r.action.as_str() {
        "engine-rescan" => "rescan",
        "engine-pause" => "pause",
        "engine-resume" => "resume",
        "engine-read" => "read",
        _ => bail!("无效请求"),
    };
    if action == "rescan" {
        launch()?;
    }
    let mut cmd = command(action)?;
    if action == "read" {
        ensure!(
            !r.id.is_empty() && r.id.len() <= 15 && r.id.bytes().all(|x| x.is_ascii_digit()),
            "编号无效"
        );
        cmd.arg(&r.id);
    }
    let out = cmd.output()?;
    ensure!(
        out.status.success(),
        "暂时无法核验记录或服务，请检查双库连接"
    );
    if action == "read" {
        return Ok(serde_json::from_slice(&out.stdout)?);
    }
    Ok(json!(true))
}
