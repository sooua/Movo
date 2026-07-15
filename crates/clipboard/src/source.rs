//! Source-application detection + exclusion. Used to (a) record which app a
//! clipboard entry came from and (b) drop entries from password managers /
//! secure inputs entirely.

/// Foreground app identifier: process exe basename on Windows, bundle id on
/// macOS. `None` if it can't be determined.
#[cfg(windows)]
pub fn foreground_app() -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    // SAFETY: standard Win32 sequence; the process handle is closed before
    // returning and buffer length is bounded.
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 260];
        let mut len = buf.len() as u32;
        let res = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);
        res.ok()?;
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        let name = path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string();
        Some(name)
    }
}

#[cfg(target_os = "macos")]
pub fn foreground_app() -> Option<String> {
    use objc2_app_kit::NSWorkspace;
    // SAFETY: AppKit accessors; not verified on-device in this environment.
    unsafe {
        let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        app.bundleIdentifier().map(|s| s.to_string())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn foreground_app() -> Option<String> {
    None
}

/// Substrings of apps whose clipboard content is never recorded. Matched
/// case-insensitively against the foreground app id.
// ponytail: hard-coded defaults. A user-editable exclusion list comes with the
// settings UI (later); wire that in front of this list then.
const EXCLUDED: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "dashlane",
    "lastpass",
    "nordpass",
    "protonpass",
    "enpass",
    "com.apple.passwords",
];

/// True if clipboard content from `app` should be dropped (password managers).
pub fn is_excluded_source(app: &str) -> bool {
    let a = app.to_lowercase();
    EXCLUDED.iter().any(|kw| a.contains(kw))
}

#[cfg(test)]
mod tests {
    use super::is_excluded_source;

    #[test]
    fn password_managers_excluded() {
        assert!(is_excluded_source("1Password.exe"));
        assert!(is_excluded_source("KeePassXC.exe"));
        assert!(is_excluded_source("com.bitwarden.desktop"));
        assert!(is_excluded_source("com.apple.Passwords"));
    }

    #[test]
    fn ordinary_apps_allowed() {
        assert!(!is_excluded_source("chrome.exe"));
        assert!(!is_excluded_source("Code.exe"));
        assert!(!is_excluded_source("com.apple.Terminal"));
    }
}
