//! The managed Node process owns the per-user engine lock. Its Rust host is
//! the only process which should own a notification icon.
use std::{
    env,
    fs::File,
    io::{self, Read},
    os::windows::io::AsRawHandle,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    ptr::{null, null_mut},
    sync::OnceLock,
};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM},
        System::{
            LibraryLoader::GetModuleHandleW,
            Threading::{INFINITE, WaitForSingleObject},
        },
        UI::{
            Shell::{
                NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
                Shell_NotifyIconW,
            },
            WindowsAndMessaging::*,
        },
    },
    core::w,
};

const CLASS: *const u16 = w!("Afterpage.ManagedTray.1");
const ICON_ID: u32 = 1;
const CALLBACK: u32 = WM_APP + 21;
const OPEN: u32 = 1001;
const ADVANCED: u32 = 1011;
const RETRY: usize = 1;
const IN_MENU: usize = 2;

fn taskbar_created() -> u32 {
    static ID: OnceLock<u32> = OnceLock::new();
    *ID.get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) })
}

fn owner(status: &Path, pid: u32) -> bool {
    let Ok(file) = File::open(status) else {
        return false;
    };
    let Ok(state) = serde_json::from_reader::<_, serde_json::Value>(file.take(1024 * 1024)) else {
        return false;
    };
    let age = chrono::Local::now()
        .timestamp_millis()
        .saturating_sub(state["at"].as_i64().unwrap_or(0));
    state["managerPid"].as_u64() == Some(pid as u64) && (0..15_000).contains(&age)
}

fn arguments(action: u32) -> Option<&'static [&'static str]> {
    match action {
        OPEN => Some(&[]),
        ADVANCED => Some(&["--advanced"]),
        _ => None,
    }
}

fn launch(action: u32) {
    let (Some(args), Ok(exe)) = (arguments(action), env::current_exe()) else {
        return;
    };
    let Some(dir) = exe.parent() else { return };
    let _ = Command::new(&exe)
        .current_dir(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

// Use the legacy notification callback layout so mouse events carry the
// original WM_LBUTTONDBLCLK, without turning single clicks into activations.
fn tray_action(event: u32, context: impl FnOnce() -> u32) -> u32 {
    match event {
        WM_LBUTTONDBLCLK => OPEN,
        WM_RBUTTONUP | WM_CONTEXTMENU => context(),
        _ => 0,
    }
}

fn make_menu() -> HMENU {
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return menu;
        }
        if AppendMenuW(menu, MF_STRING, OPEN as usize, w!("打开主窗口")) == 0
            || AppendMenuW(menu, MF_STRING, ADVANCED as usize, w!("高级管理")) == 0
            || SetMenuDefaultItem(menu, OPEN, 0) == 0
        {
            DestroyMenu(menu);
            return null_mut();
        }
        menu
    }
}

fn context_menu(hwnd: HWND) -> u32 {
    unsafe {
        let mut cursor = POINT::default();
        if GetCursorPos(&mut cursor) == 0 {
            return 0;
        }
        let menu = make_menu();
        if menu.is_null() {
            return 0;
        }
        // The modal menu has its own message loop. Let an uninstall stop it
        // even when the user has not dismissed the menu.
        SetTimer(hwnd, IN_MENU, 400, None);
        SetForegroundWindow(hwnd);
        let command = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
            cursor.x,
            cursor.y,
            0,
            hwnd,
            null(),
        );
        KillTimer(hwnd, IN_MENU);
        PostMessageW(hwnd, WM_NULL, 0, 0);
        DestroyMenu(menu);
        command as u32
    }
}

fn identity(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: ICON_ID,
        ..Default::default()
    }
}

fn add_icon(hwnd: HWND) {
    unsafe {
        let mut icon = identity(hwnd);
        icon.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        icon.uCallbackMessage = CALLBACK;
        // Resource 1 is the same multi-resolution Iris ICO as the main window.
        // LR_SHARED makes the system responsible for the handle's lifetime.
        icon.hIcon = LoadImageW(
            GetModuleHandleW(null()),
            1usize as *const u16,
            IMAGE_ICON,
            GetSystemMetrics(SM_CXSMICON),
            GetSystemMetrics(SM_CYSMICON),
            LR_SHARED,
        );
        for (unit, ch) in icon.szTip.iter_mut().zip("续页 · Afterpage".encode_utf16()) {
            *unit = ch;
        }
        if !icon.hIcon.is_null()
            && (Shell_NotifyIconW(NIM_ADD, &icon) != 0 || Shell_NotifyIconW(NIM_MODIFY, &icon) != 0)
        {
            KillTimer(hwnd, RETRY);
        } else {
            SetTimer(hwnd, RETRY, 3000, None);
        }
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        CALLBACK if wp == ICON_ID as usize => {
            launch(tray_action(lp as u32, || context_menu(hwnd)));
        }
        WM_TIMER if wp == IN_MENU => unsafe {
            let child = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut _;
            if WaitForSingleObject(child, 0) == WAIT_OBJECT_0 {
                EndMenu();
            }
        },
        WM_TIMER if wp == RETRY => add_icon(hwnd),
        m if m != 0 && m == taskbar_created() => add_icon(hwnd),
        WM_CLOSE => {} // Closing the tray must not stop or detach the engine.
        _ => return unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    }
    0
}

fn run_tray(child: &Child) {
    // This thread owns the hidden top-level window and all of its resources.
    // A message-only HWND would miss Explorer's TaskbarCreated broadcast.
    unsafe {
        let module = GetModuleHandleW(null());
        let class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: module,
            lpszClassName: CLASS,
            ..Default::default()
        };
        if module.is_null() || RegisterClassW(&class) == 0 {
            return;
        }
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            CLASS,
            w!("续页 · Afterpage 双库托盘"),
            WS_POPUP,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            module,
            null(),
        );
        if !hwnd.is_null() {
            let handle = child.as_raw_handle();
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, handle as isize);
            add_icon(hwnd);
            let mut msg = MSG::default();
            'pump: while MsgWaitForMultipleObjectsEx(
                1,
                &handle,
                INFINITE,
                QS_ALLINPUT,
                MWMO_INPUTAVAILABLE,
            ) == WAIT_OBJECT_0 + 1
            {
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    if msg.message == WM_QUIT {
                        break 'pump;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            Shell_NotifyIconW(NIM_DELETE, &identity(hwnd));
            DestroyWindow(hwnd);
        }
        UnregisterClassW(CLASS, module);
    }
}

pub(super) fn wait(child: &mut Child) -> io::Result<ExitStatus> {
    if env::var_os("AFTERPAGE_HEADLESS").as_deref() != Some(std::ffi::OsStr::new("1"))
        && let Ok(root) = super::local_root()
    {
        let status = root.join("engine/status.json");
        // Duplicate launches do not own the Node manager's lock. They exit
        // without ever publishing their PID, so no duplicate icon is shown.
        while unsafe { WaitForSingleObject(child.as_raw_handle(), 500) } == WAIT_TIMEOUT {
            if owner(&status, child.id()) {
                run_tray(child);
                break;
            }
        }
    }
    // Even when the Windows shell is unavailable, preserve the manager's
    // original lifetime and let engine::host close the job object.
    child.wait()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_main_paths_have_no_arguments_and_only_advanced_opens_the_console() {
        let double = tray_action(WM_LBUTTONDBLCLK, || panic!("unexpected menu"));
        let open = tray_action(WM_RBUTTONUP, || OPEN);
        assert_eq!(double, open);
        assert_eq!(arguments(open), Some(&[][..]));
        assert_eq!(
            arguments(tray_action(WM_RBUTTONUP, || ADVANCED)),
            Some(&["--advanced"][..])
        );
        assert_eq!(arguments(tray_action(WM_RBUTTONUP, || 0)), None);
        assert_eq!(arguments(tray_action(WM_LBUTTONUP, || OPEN)), None);
        assert_eq!(arguments(1010), None);
    }

    #[test]
    fn native_menu_contains_only_the_two_expected_actions() {
        // Inspect an unattached HMENU. No visible popup, icon or launch.
        unsafe {
            let menu = make_menu();
            assert!(!menu.is_null());
            assert_eq!(GetMenuDefaultItem(menu, 0, 0), OPEN);
            assert_eq!(GetMenuItemCount(menu), 2);
            for (id, label) in [(OPEN, "打开主窗口"), (ADVANCED, "高级管理")] {
                let mut buf = [0u16; 32];
                let n = GetMenuStringW(menu, id, buf.as_mut_ptr(), buf.len() as i32, MF_BYCOMMAND);
                assert_eq!(String::from_utf16_lossy(&buf[..n as usize]), label);
            }
            DestroyMenu(menu);
        }
    }
}
