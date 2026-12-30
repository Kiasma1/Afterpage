//! User-initiated opens share one window per installation and per role.
//! Hidden probes and service processes never claim either slot.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    os::windows::{
        ffi::OsStrExt,
        io::{FromRawHandle, OwnedHandle},
    },
    ptr::null_mut,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
    System::Threading::CreateMutexW,
    UI::WindowsAndMessaging::{
        FindWindowExW, GetPropW, GetWindowThreadProcessId, IsIconic, SW_RESTORE,
        SetForegroundWindow, SetPropW, ShowWindowAsync,
    },
};
fn names(advanced: bool) -> Result<(Vec<u16>, Vec<u16>)> {
    let exe = env::current_exe()?.canonicalize()?;
    let bytes = exe
        .as_os_str()
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();
    let key = format!(
        "Afterpage.{:x}.{}",
        Sha256::digest(bytes),
        if advanced { "console" } else { "desk" }
    );
    Ok((
        format!("Local\\{key}\0").encode_utf16().collect(),
        format!("{key}\0").encode_utf16().collect(),
    ))
}
pub fn mark(hwnd: HWND, advanced: bool) -> Result<()> {
    let (_, prop) = names(advanced)?;
    // The window manager releases the property when this window is destroyed.
    ensure!(
        unsafe { SetPropW(hwnd, prop.as_ptr(), std::process::id() as usize as _) } != 0,
        "无法登记窗口"
    );
    Ok(())
}
fn existing(prop: &[u16]) -> Option<HWND> {
    let mut window = null_mut();
    unsafe {
        loop {
            window = FindWindowExW(null_mut(), window, std::ptr::null(), std::ptr::null());
            if window.is_null() {
                return None;
            }
            let marker = GetPropW(window, prop.as_ptr()) as usize;
            if marker == 0 {
                continue;
            }
            let mut pid = 0;
            if GetWindowThreadProcessId(window, &mut pid) != 0
                && pid as usize == marker
                && super::tray::same_image(pid)
            {
                return Some(window);
            }
        }
    }
}
pub fn claim(advanced: bool) -> Result<Option<OwnedHandle>> {
    let (mutex, prop) = names(advanced)?;
    for _ in 0..60 {
        unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, mutex.as_ptr());
            let prior = GetLastError();
            ensure!(!h.is_null(), "无法校验窗口归属");
            let guard = OwnedHandle::from_raw_handle(h);
            if prior != ERROR_ALREADY_EXISTS {
                return Ok(Some(guard));
            }
            if let Some(hwnd) = existing(&prop) {
                if IsIconic(hwnd) != 0 {
                    ShowWindowAsync(hwnd, SW_RESTORE);
                }
                SetForegroundWindow(hwnd);
                return Ok(None);
            }
        }
        thread::sleep(Duration::from_millis(75));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, IsWindowVisible,
    };
    #[test]
    fn hidden_window_ownership_and_role_are_distinct() {
        unsafe {
            let wnd = CreateWindowExW(
                0,
                w!("STATIC"),
                w!(""),
                0,
                0,
                0,
                1,
                1,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            );
            assert!(!wnd.is_null());
            mark(wnd, false).unwrap();
            assert_eq!(existing(&names(false).unwrap().1), Some(wnd));
            assert!(existing(&names(true).unwrap().1).is_none());
            assert_eq!(IsWindowVisible(wnd), 0);
            DestroyWindow(wnd);
        }
    }
}
