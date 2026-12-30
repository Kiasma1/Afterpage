//! Adapter for the pinned Windows companion at fork 617c0e086.
//! Its menu IDs are private to this build. A new build must be audited first.
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io::{self, Read},
    os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    ptr::null_mut,
    sync::{Mutex, MutexGuard},
};
use windows_sys::{
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, FILETIME, GetLastError, HWND, NO_ERROR, WAIT_TIMEOUT},
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID,
            TCP_TABLE_OWNER_PID_LISTENER,
        },
        Networking::WinSock::{AF_INET, AF_INET6},
        System::{
            Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW},
            RemoteDesktop::ProcessIdToSessionId,
            Threading::{
                GetProcessTimes, OpenMutexW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW, SYNCHRONIZATION_SYNCHRONIZE,
                WaitForSingleObject,
            },
        },
        UI::WindowsAndMessaging::{
            FindWindowExW, GetWindowThreadProcessId, PostMessageW, WM_COMMAND,
        },
    },
    core::w,
};

// The installed companion has no Authenticode signature. Pin the whole image.
const DIGEST: &str = "6865e777ff034a28f96049695392d3037d4ade049ecbe4e37584245219a3e993";
const LEGACY_DIGEST: &str = "3d050a17813873dcd7f2d75e85f6a2dae414419f932f343d68eb42734b3688cb";
const COMPANION: &str = r"Programs\ai-memory\ai-memory-windows.exe";
const UNKNOWN: &str = "托盘程序版本或安装位置未通过核验，已禁用控制";
const CHANGED: &str = "托盘正在切换或身份无法核对，请稍后刷新";
const SERVICE: &str = "无法确认主库服务进程和端口归属，已取消操作";

// Cover the short gap between spawning the companion and the companion
// acquiring its native single-instance mutex.
static STARTED: Mutex<Option<Child>> = Mutex::new(None);

fn ready_to_start(exe: &Path) -> Result<MutexGuard<'static, Option<Child>>> {
    let mut guard = STARTED.lock().map_err(|_| anyhow::anyhow!(CHANGED))?;
    if let Some(child) = guard.as_mut() {
        ensure!(child.try_wait().context(CHANGED)?.is_some(), CHANGED);
        *guard = None;
    }
    let cli = exe.with_file_name("ai-memory.exe");
    ensure!(plain(&cli) && cli.is_file(), UNKNOWN);
    ensure!(window()?.is_none(), CHANGED);
    Ok(guard)
}

fn route(id: &str, confirm: bool) -> Result<Option<usize>> {
    let menu = match id {
        "window" => return Ok(Some(1011)),
        "browser" => Some(1002),
        "drain" => Some(1003),
        "backup" => Some(1004),
        "logs" => return Ok(Some(1005)),
        "restart" => Some(1006),
        "stop" => Some(1007),
        "autostart-on" | "autostart-off" => Some(1008),
        "exit" => Some(1009),
        "stop-exit" => Some(1010),
        "start-tray" => None,
        _ => bail!("未知的托盘操作"),
    };
    ensure!(confirm, "请先确认托盘操作");
    Ok(menu)
}

fn local() -> Result<PathBuf> {
    let dir = PathBuf::from(env::var_os("LOCALAPPDATA").context("缺少本机应用目录")?);
    ensure!(dir.is_absolute(), UNKNOWN);
    Ok(dir)
}

fn plain(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.file_attributes() & 0x400 == 0)
}

fn installed(exe: &Path) -> Result<File> {
    ensure!(exe.ancestors().all(plain), UNKNOWN);
    // Keep a non-write/non-delete-sharing handle until the request has been issued.
    let mut file = File::options()
        .read(true)
        .share_mode(1)
        .open(exe)
        .context(UNKNOWN)?;
    let size = file.metadata().context(UNKNOWN)?.len();
    ensure!(matches!(size, 742_400 | 609_792), UNKNOWN);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).context(UNKNOWN)?;
    ensure!(
        format!("{:x}", Sha256::digest(bytes))
            == if size == 742_400 {
                DIGEST
            } else {
                LEGACY_DIGEST
            },
        UNKNOWN
    );
    Ok(file)
}

fn process(pid: u32, expected: &Path, min_birth: u64) -> Result<OwnedHandle> {
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    let (mut ours, mut theirs) = (0, 0);
    let [mut born, mut exit, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: handle is uniquely owned, output buffers are sized and non-overlapping.
    unsafe {
        let raw = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        ensure!(!raw.is_null(), CHANGED);
        let handle = OwnedHandle::from_raw_handle(raw);
        ensure!(
            ProcessIdToSessionId(std::process::id(), &mut ours) != 0
                && ProcessIdToSessionId(pid, &mut theirs) != 0
                && ours != 0
                && ours == theirs
                && QueryFullProcessImageNameW(raw, 0, path.as_mut_ptr(), &mut len) != 0
                && GetProcessTimes(raw, &mut born, &mut exit, &mut kernel, &mut user) != 0
                && WaitForSingleObject(raw, 0) == WAIT_TIMEOUT,
            CHANGED
        );
        let image = std::ffi::OsString::from_wide(&path[..len as usize]);
        let ticks = (u64::from(born.dwHighDateTime) << 32) | u64::from(born.dwLowDateTime);
        ensure!(
            image.eq_ignore_ascii_case(expected.as_os_str()) && ticks >= min_birth,
            CHANGED
        );
        Ok(handle)
    }
}

pub(super) fn same_image(pid: u32) -> bool {
    env::current_exe().is_ok_and(|image| process(pid, &image, 0).is_ok())
}

fn window() -> Result<Option<(HWND, u32)>> {
    // The hidden host is a top-level tool window. Reject duplicate hosts and
    // the interval between acquiring the single-instance mutex and creating it.
    unsafe {
        let class = w!("AiMemoryWindowsHost");
        let hwnd = FindWindowExW(null_mut(), null_mut(), class, std::ptr::null());
        let lock = OpenMutexW(
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            w!("Local\\ai-memory-windows-app"),
        );
        if lock.is_null() {
            ensure!(
                GetLastError() == ERROR_FILE_NOT_FOUND && hwnd.is_null(),
                CHANGED
            );
            return Ok(None);
        }
        drop(OwnedHandle::from_raw_handle(lock));
        let mut pid = 0;
        ensure!(
            !hwnd.is_null()
                && FindWindowExW(null_mut(), hwnd, class, std::ptr::null()).is_null()
                && GetWindowThreadProcessId(hwnd, &mut pid) != 0
                && pid != 0,
            CHANGED
        );
        Ok(Some((hwnd, pid)))
    }
}

fn target(exe: &Path, file: &File) -> Result<Option<(HWND, u32, OwnedHandle)>> {
    let Some((hwnd, pid)) = window()? else {
        return Ok(None);
    };
    let meta = file.metadata().context(UNKNOWN)?;
    let guard = process(pid, exe, meta.creation_time().max(meta.last_write_time()))?;
    ensure!(window()? == Some((hwnd, pid)), CHANGED);
    Ok(Some((hwnd, pid, guard)))
}

fn autostart(exe: &Path) -> Option<bool> {
    let mut buf = vec![0u16; 32768];
    let mut bytes = (buf.len() * 2) as u32;
    let key = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    // Never overwrite an unknown Run value. The companion also deletes a
    // legacy entry when enabling, so allow enabling only if that entry is absent.
    unsafe {
        match RegGetValueW(
            HKEY_CURRENT_USER,
            key,
            w!("ai-memory-windows"),
            RRF_RT_REG_SZ,
            null_mut(),
            buf.as_mut_ptr().cast(),
            &mut bytes,
        ) {
            ERROR_FILE_NOT_FOUND => {
                let old = RegGetValueW(
                    HKEY_CURRENT_USER,
                    key,
                    w!("ai-memory-tray"),
                    RRF_RT_REG_SZ,
                    null_mut(),
                    null_mut(),
                    &mut bytes,
                );
                (old == ERROR_FILE_NOT_FOUND).then_some(false)
            }
            NO_ERROR if bytes > 2 && bytes % 2 == 0 => {
                let cmd = String::from_utf16(&buf[..bytes as usize / 2 - 1]).ok()?;
                cmd.eq_ignore_ascii_case(&format!("\"{}\" --minimized", exe.display()))
                    .then_some(true)
            }
            _ => None,
        }
    }
}

// Read only listener ownership. Never connect to an unknown server or send credentials.
fn server_pid() -> Result<Option<u32>> {
    let mut found = None;
    let mut table = vec![0u32; 65536];
    for family in [AF_INET, AF_INET6] {
        let mut len = std::mem::size_of_val(&table[..]) as u32;
        // SAFETY: MIB tables are DWORD-aligned. Check row count against the buffer.
        let result = unsafe {
            GetExtendedTcpTable(
                table.as_mut_ptr().cast(),
                &mut len,
                0,
                family.into(),
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        ensure!(result == NO_ERROR, SERVICE);
        let (width, port) = if family == AF_INET {
            (
                size_of::<MIB_TCPROW_OWNER_PID>(),
                std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwLocalPort),
            )
        } else {
            (
                size_of::<MIB_TCP6ROW_OWNER_PID>(),
                std::mem::offset_of!(MIB_TCP6ROW_OWNER_PID, dwLocalPort),
            )
        };
        let rows = table[1..].chunks_exact(width / 4);
        ensure!(table[0] as usize <= rows.len(), SERVICE);
        for row in rows.take(table[0] as usize) {
            if u16::from_be(row[port / 4] as u16) == 49374 {
                ensure!(
                    family == AF_INET
                        && found.is_none()
                        && row[std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwLocalAddr) / 4]
                            .to_ne_bytes()
                            == [127, 0, 0, 1],
                    SERVICE
                );
                found = Some(row[std::mem::offset_of!(MIB_TCPROW_OWNER_PID, dwOwningPid) / 4]);
            }
        }
    }
    Ok(found)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Service {
    supervisor_pid: u32,
    server_pid: u32,
}

fn service_ids(raw: Option<&[u8]>, owner: Option<u32>, allow_stopped: bool) -> Result<Vec<u32>> {
    // An empty or malformed record can mean a transition. Only a missing
    // record together with a free port is evidence of a stopped service.
    let Some(raw) = raw else {
        ensure!(allow_stopped && owner.is_none(), SERVICE);
        return Ok(Vec::new());
    };
    let s: Service = serde_json::from_slice(raw).context(SERVICE)?;
    ensure!(
        s.supervisor_pid > 0
            && s.server_pid > 0
            && s.supervisor_pid != s.server_pid
            && owner == Some(s.server_pid),
        SERVICE
    );
    Ok(vec![s.supervisor_pid, s.server_pid])
}

fn service_guards(exe: &Path, allow_stopped: bool) -> Result<Vec<OwnedHandle>> {
    let state = local()?.join("ai-memory/service-host.json");
    let raw = match fs::symlink_metadata(&state) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Ok(m) if m.is_file() && m.len() <= 4096 && state.ancestors().all(plain) => {
            Some(fs::read(&state).context(SERVICE)?)
        }
        _ => bail!(SERVICE),
    };
    let cli = exe.with_file_name("ai-memory.exe");
    ensure!(cli.is_file() && cli.ancestors().all(plain), SERVICE);
    service_ids(raw.as_deref(), server_pid()?, allow_stopped)?
        .into_iter()
        .map(|pid| process(pid, &cli, 0).context(SERVICE))
        .collect()
}

pub fn status() -> Result<Value> {
    let dir = local()?;
    let exe = dir.join(COMPANION);
    let backup = if Path::new("D:\\").exists() {
        PathBuf::from(r"D:\ai-memory-backups")
    } else {
        dir.join(r"ai-memory\backups")
    };
    // Project access is independent of the local supervisor and listener.
    // Commands recheck ownership and retain the handles until submission.
    let service = match service_guards(&exe, true) {
        Ok(handles) if handles.is_empty() => "stopped",
        Ok(_) => "running",
        Err(_) => "unknown",
    };
    let mut out = json!({"available":false, "canStart":false, "serviceState":service,"backupDir":backup,
        "autostart":autostart(&exe)});
    match installed(&exe).and_then(|f| {
        let found = target(&exe, &f)?;
        if found.is_none() {
            drop(ready_to_start(&exe)?);
        }
        Ok(found)
    }) {
        Ok(Some((_, pid, _))) => {
            out["available"] = json!(true);
            out["pid"] = json!(pid);
        }
        Ok(None) => {
            out["canStart"] = json!(true);
            out["reason"] = json!("托盘尚未运行");
        }
        Err(e) => out["reason"] = json!(e.to_string()),
    }
    Ok(out)
}

fn console_id(command: usize, bytes: u64) -> usize {
    if command == 1011 && bytes == 609_792 {
        1001
    } else {
        command
    }
}

pub fn command(id: &str, confirm: bool) -> Result<Value> {
    let menu = route(id, confirm)?;
    let exe = local()?.join(COMPANION);
    let file = installed(&exe)?;
    let tray = target(&exe, &file)?;
    let Some(cmd) = menu else {
        ensure!(tray.is_none(), "托盘已经运行，请刷新");
        let mut started = ready_to_start(&exe)?;
        let child = Command::new(&exe)
            .arg("--minimized")
            .env_remove("AI_MEMORY_DATA_DIR")
            .current_dir(exe.parent().context(UNKNOWN)?)
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("未能启动托盘")?;
        *started = Some(child);
        return Ok(json!({"message":"已提交托盘启动请求，请稍后刷新状态"}));
    };
    // The verified pre-0.2.1 companion calls its native console 1001.
    let cmd = console_id(cmd, file.metadata().context(UNKNOWN)?.len());
    let (hwnd, pid, guard) = tray.context("请先启动 ai-memory 托盘")?;
    let service = if matches!(id, "stop" | "restart" | "stop-exit") {
        service_guards(&exe, id == "restart")?
    } else {
        Vec::new()
    };
    if cmd == 1008 {
        ensure!(
            autostart(&exe) == Some(id == "autostart-off"),
            "自启状态已变化或无法核对，请刷新"
        );
    }
    ensure!(window()? == Some((hwnd, pid)), CHANGED);
    // No external string or pointer is passed to the companion.
    unsafe {
        ensure!(
            service
                .iter()
                .chain([&guard])
                .all(|p| WaitForSingleObject(p.as_raw_handle(), 0) == WAIT_TIMEOUT),
            CHANGED
        );
        ensure!(
            PostMessageW(hwnd, WM_COMMAND, cmd, 0) != 0,
            "未能提交托盘请求"
        );
    }
    Ok(json!({"message":"已向 ai-memory 托盘提交请求，请稍后核对执行结果"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_commands_with_confirmation() {
        for (i, id) in [
            "window",
            "browser",
            "drain",
            "backup",
            "logs",
            "restart",
            "stop",
            "autostart-on",
            "exit",
            "stop-exit",
        ]
        .iter()
        .enumerate()
        {
            let cmd = route(id, true).unwrap().unwrap();
            assert_eq!(cmd, if i == 0 { 1011 } else { 1001 + i });
            assert_eq!(console_id(cmd, 742_400), cmd);
            assert_eq!(console_id(cmd, 609_792), 1001 + i);
            assert_eq!(route(id, false).is_ok(), matches!(*id, "window" | "logs"));
        }
        assert_eq!(route("autostart-off", true).unwrap(), Some(1008));
        assert_eq!(route("start-tray", true).unwrap(), None);
        for id in ["start-tray", "autostart-off"] {
            assert!(route(id, false).is_err());
        }
        for id in ["1001", "WINDOW", "open", "stop ", "", "exit\0"] {
            assert!(route(id, true).is_err());
        }
    }

    #[test]
    fn service_record_must_match_owner() {
        let state = Some(br#"{"supervisor_pid":21,"server_pid":22}"#.as_slice());
        assert_eq!(service_ids(state, Some(22), false).unwrap(), [21, 22]);
        assert!(service_ids(state, Some(23), true).is_err());
        assert!(service_ids(state, None, true).is_err());
        assert!(service_ids(Some(b""), None, true).is_err());
        assert!(service_ids(None, Some(22), true).is_err());
        assert!(service_ids(None, None, false).is_err());
        assert!(service_ids(None, None, true).unwrap().is_empty());
        assert!(
            service_ids(
                Some(br#"{"supervisor_pid":22,"server_pid":22}"#),
                Some(22),
                true
            )
            .is_err()
        );
        assert!(
            service_ids(
                Some(br#"{"supervisor_pid":21,"server_pid":22,"server_pid":23}"#),
                Some(23),
                false
            )
            .is_err()
        );
    }

    #[test]
    #[ignore = "requires the installed Windows companion and its supervisor, never sends a command"]
    fn live_companion_and_service_owners() -> Result<()> {
        let exe = local()?.join(COMPANION);
        let file = installed(&exe)?;
        ensure!(target(&exe, &file)?.is_some(), CHANGED);
        ensure!(autostart(&exe).is_some(), CHANGED);
        ensure!(service_guards(&exe, false)?.len() == 2, SERVICE);
        ensure!(status()?["serviceState"] == "running", SERVICE);
        Ok(())
    }

    #[test]
    fn read_only_status_has_an_unambiguous_state() {
        let v = status().unwrap();
        assert!(matches!(
            v["serviceState"].as_str(),
            Some("running" | "stopped" | "unknown")
        ));
        assert_ne!(
            (v["available"].as_bool(), v["canStart"].as_bool()),
            (Some(true), Some(true))
        );
        assert_eq!(v["available"] == true, v["pid"].as_u64().is_some());
        assert!(v["available"] == true || v["reason"].is_string());
    }
}
