//! Text expander: typing a snippet's abbreviation (e.g. `;addr`) in any app
//! replaces it with the snippet.
//!
//! Windows only, through a low-level keyboard hook. The hook is installed only
//! while the feature is switched on, and removed when it is switched off. The
//! last few typed characters live in memory only, are capped at the longest
//! possible abbreviation, and are never logged or stored. Keys Movo sends
//! itself (the backspaces and the paste) are ignored. Nothing is expanded
//! while Movo's own window or an excluded app (password managers) has focus.
//!
//! ponytail: macOS/Linux need an event tap / input-method hook and the
//! matching permission prompt; `set_enabled` is a no-op there for now.

use std::sync::Arc;

use movo_store::Store;

use crate::config::Settings;

/// Longest abbreviation the store accepts, so the buffer never needs more.
pub const MAX_ABBREV: usize = 32;

/// Fill a snippet's variables at expansion time, like the overlay does.
pub fn expand_variables(text: &str, clipboard: Option<&str>, date: &str, time: &str) -> String {
    text.replace("{datetime}", &format!("{date} {time}"))
        .replace("{date}", date)
        .replace("{time}", time)
        .replace("{clipboard}", clipboard.unwrap_or(""))
}

/// The abbreviation `typed` ends with, if any. One that starts with a letter
/// or digit must also start a word (`sig` does not fire inside `design`);
/// one that starts with a symbol, like `;addr`, fires anywhere.
pub fn find_match<'a>(typed: &str, abbrevs: &'a [(String, String)]) -> Option<&'a (String, String)> {
    abbrevs.iter().find(|(abbr, _)| {
        !abbr.is_empty()
            && typed.ends_with(abbr.as_str())
            && (!abbr.starts_with(char::is_alphanumeric)
                || typed[..typed.len() - abbr.len()]
                    .chars()
                    .next_back()
                    .is_none_or(|c| !c.is_alphanumeric()))
    })
}

/// Shared state the hook thread and the expansion worker need.
pub struct Context {
    pub store: Arc<Store>,
    pub settings: Arc<Settings>,
}

#[cfg(windows)]
pub use win::Expander;

#[cfg(not(windows))]
pub struct Expander;

#[cfg(not(windows))]
impl Expander {
    pub fn new(_ctx: Context) -> Self {
        Expander
    }
    pub fn set_enabled(&self, _on: bool) {}
}

#[cfg(windows)]
mod win {
    use std::sync::{
        mpsc::{sync_channel, Receiver, SyncSender},
        Mutex, OnceLock,
    };
    use std::time::{Duration, Instant};

    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Globalization::{GetDateFormatEx, GetTimeFormatEx, DATE_SHORTDATE, TIME_NOSECONDS};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, GetKeyState, GetKeyboardLayout, ToUnicodeEx, VK_BACK, VK_CAPITAL, VK_CONTROL,
        VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN,
        VK_SHIFT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId,
        PostThreadMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, KBDLLHOOKSTRUCT,
        LLKHF_INJECTED, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_QUIT, WM_SYSKEYDOWN,
    };

    use super::{expand_variables, find_match, Context, MAX_ABBREV};

    enum Ev {
        Char(char),
        Back,
        Reset,
    }

    /// The hook callback has no user data, so it reaches the worker through this.
    static EVENTS: OnceLock<SyncSender<Ev>> = OnceLock::new();

    pub struct Expander {
        /// Thread id of the running hook's message loop, while switched on.
        hook_thread: Mutex<Option<u32>>,
    }

    impl Expander {
        pub fn new(ctx: Context) -> Self {
            let (tx, rx) = sync_channel(256);
            let _ = EVENTS.set(tx);
            std::thread::spawn(move || worker(ctx, rx));
            Expander { hook_thread: Mutex::new(None) }
        }

        pub fn set_enabled(&self, on: bool) {
            let mut slot = self.hook_thread.lock().expect("expander mutex poisoned");
            match (on, *slot) {
                (true, None) => {
                    let (tid_tx, tid_rx) = std::sync::mpsc::channel();
                    std::thread::spawn(move || run_hook(tid_tx));
                    *slot = tid_rx.recv_timeout(Duration::from_secs(2)).ok().flatten();
                }
                (false, Some(tid)) => {
                    unsafe {
                        let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                    }
                    *slot = None;
                }
                _ => {}
            }
        }
    }

    /// Install the hook and pump messages until WM_QUIT; reports its thread id
    /// (or None if the hook could not be installed).
    fn run_hook(tid_tx: std::sync::mpsc::Sender<Option<u32>>) {
        unsafe {
            let module = GetModuleHandleW(None).map(|m| HINSTANCE(m.0)).unwrap_or_default();
            let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), module, 0) {
                Ok(h) => h,
                Err(e) => {
                    eprintln!("[movo] text expander hook failed: {e}");
                    let _ = tid_tx.send(None);
                    return;
                }
            };
            let _ = tid_tx.send(Some(GetCurrentThreadId()));
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = UnhookWindowsHookEx(hook);
        }
    }

    fn down(vk: u16) -> bool {
        unsafe { GetAsyncKeyState(vk as i32) as u16 & 0x8000 != 0 }
    }

    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && (wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN) {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            // Keys Movo sends itself (backspaces, the paste) are not typing.
            if kb.flags.0 & LLKHF_INJECTED.0 == 0 {
                if let Some(ev) = translate(kb) {
                    if let Some(tx) = EVENTS.get() {
                        let _ = tx.try_send(ev);
                    }
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    /// What a key press means for the typed buffer.
    unsafe fn translate(kb: &KBDLLHOOKSTRUCT) -> Option<Ev> {
        let vk = kb.vkCode as u16;
        let modifiers = [
            VK_SHIFT, VK_LSHIFT, VK_RSHIFT, VK_CONTROL, VK_LCONTROL, VK_RCONTROL, VK_MENU, VK_LMENU, VK_RMENU,
            VK_CAPITAL, VK_LWIN, VK_RWIN,
        ];
        if modifiers.iter().any(|m| m.0 == vk) {
            return None; // a modifier alone changes nothing yet
        }
        if vk == VK_BACK.0 {
            return Some(Ev::Back);
        }
        if down(VK_LWIN.0) || down(VK_RWIN.0) {
            return Some(Ev::Reset);
        }
        let mut state = [0u8; 256];
        for m in [VK_SHIFT, VK_LSHIFT, VK_RSHIFT, VK_CONTROL, VK_LCONTROL, VK_RCONTROL, VK_MENU, VK_LMENU, VK_RMENU] {
            if down(m.0) {
                state[m.0 as usize] = 0x80;
            }
        }
        if GetKeyState(VK_CAPITAL.0 as i32) & 1 != 0 {
            state[VK_CAPITAL.0 as usize] = 0x01;
        }
        // Translate with the layout of the app being typed into.
        let thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let layout = GetKeyboardLayout(thread);
        let mut buf = [0u16; 8];
        // Flag 0x4: do not change the keyboard state (keeps dead keys working).
        let n = ToUnicodeEx(kb.vkCode, kb.scanCode, &state, &mut buf, 0x4, layout);
        if n < 0 {
            return None; // dead key: the next key completes the character
        }
        let text = String::from_utf16_lossy(&buf[..n as usize]);
        match text.chars().next() {
            // Enter, Tab, Esc, Ctrl+letter and keys with no character (arrows,
            // Home, F-keys) end whatever was being typed.
            Some(c) if !c.is_control() => Some(Ev::Char(c)),
            _ => Some(Ev::Reset),
        }
    }

    fn foreground() -> (HWND, u32) {
        unsafe {
            let hwnd = GetForegroundWindow();
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            (hwnd, pid)
        }
    }

    fn worker(ctx: Context, rx: Receiver<Ev>) {
        let own_pid = unsafe { GetCurrentProcessId() };
        let mut typed = String::new();
        let mut window = HWND::default();
        let mut skip = false;
        let mut abbrevs: Vec<(String, String)> = Vec::new();
        let mut loaded: Option<Instant> = None;
        for ev in rx {
            let (hwnd, pid) = foreground();
            if hwnd != window {
                // New window: start over, and decide once whether to listen.
                window = hwnd;
                typed.clear();
                skip = pid == own_pid
                    || movo_clipboard::foreground_app()
                        .is_some_and(|app| movo_clipboard::is_excluded_source(&app) || ctx.settings.is_user_excluded(&app));
            }
            if skip {
                continue;
            }
            match ev {
                Ev::Reset => typed.clear(),
                Ev::Back => {
                    typed.pop();
                }
                Ev::Char(c) => {
                    typed.push(c);
                    if typed.chars().count() > MAX_ABBREV {
                        let cut = typed.char_indices().nth(1).map_or(typed.len(), |(i, _)| i);
                        typed.drain(..cut);
                    }
                    // Snippets change rarely; re-read them every few seconds.
                    if loaded.is_none_or(|t| t.elapsed() > Duration::from_secs(3)) {
                        abbrevs = ctx.store.abbreviations().unwrap_or_default();
                        loaded = Some(Instant::now());
                    }
                    if let Some((abbr, id)) = find_match(&typed, &abbrevs).cloned() {
                        typed.clear();
                        expand(&ctx, &abbr, &id);
                    }
                }
            }
        }
    }

    /// Replace the abbreviation just typed with the snippet: erase it, paste the
    /// snippet through the clipboard (marked "do not record"), then put back
    /// whatever text was on the clipboard before.
    fn expand(ctx: &Context, abbr: &str, id: &str) {
        use enigo::{Direction, Enigo, Key, Keyboard, Settings};
        let Ok(Some(text)) = ctx.store.plain_text(id) else { return };
        let previous = movo_clipboard::read_text();
        let (date, time) = local_date_time();
        let text = expand_variables(&text, previous.as_deref(), &date, &time);
        let Ok(mut enigo) = Enigo::new(&Settings::default()) else { return };
        for _ in 0..abbr.chars().count() {
            let _ = enigo.key(Key::Backspace, Direction::Click);
        }
        if movo_clipboard::write_text_concealed(&text).is_err() {
            return;
        }
        std::thread::sleep(Duration::from_millis(30));
        let _ = enigo.key(Key::Control, Direction::Press);
        let _ = enigo.key(Key::Unicode('v'), Direction::Click);
        let _ = enigo.key(Key::Control, Direction::Release);
        // Give the target app time to read the clipboard before restoring it.
        std::thread::sleep(Duration::from_millis(300));
        if let Some(prev) = previous {
            let _ = movo_clipboard::write_text_concealed(&prev);
        }
    }

    /// Short date and time in the user's own format, e.g. "2026/12/15" "14:05".
    fn local_date_time() -> (String, String) {
        let mut d = [0u16; 64];
        let mut t = [0u16; 64];
        unsafe {
            let dn = GetDateFormatEx(None, DATE_SHORTDATE, None, None, Some(&mut d), None);
            let tn = GetTimeFormatEx(None, TIME_NOSECONDS, None, None, Some(&mut t));
            let s = |b: &[u16], n: i32| String::from_utf16_lossy(&b[..(n.max(1) as usize - 1)]);
            (s(&d, dn), s(&t, tn))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn abbrevs() -> Vec<(String, String)> {
        vec![(";addr".into(), "a".into()), ("sig".into(), "s".into())]
    }

    #[test]
    fn matches_abbreviation_at_word_start_only() {
        let list = abbrevs();
        assert_eq!(find_match("send to ;addr", &list).unwrap().1, "a");
        assert_eq!(find_match(";addr", &list).unwrap().1, "a");
        assert_eq!(find_match("x;addr", &list).unwrap().1, "a"); // symbol prefix fires anywhere
        assert_eq!(find_match("best, sig", &list).unwrap().1, "s");
        assert!(find_match("design", &list).is_none()); // inside a word
        assert!(find_match(";add", &list).is_none());
    }

    #[test]
    fn fills_variables() {
        let out = expand_variables("{date} {time} | {datetime} | {clipboard}", Some("clip"), "D", "T");
        assert_eq!(out, "D T | D T | clip");
        assert_eq!(expand_variables("{clipboard}", None, "D", "T"), "");
    }
}
