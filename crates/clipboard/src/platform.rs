//! Platform clipboard change counter. Cheap to poll (no clipboard open), used
//! to detect changes without a hidden window / event loop.
// ponytail: polling GetClipboardSequenceNumber / changeCount every 150ms is
// near-0 CPU. Switch to AddClipboardFormatListener (win) / notifications (mac)
// only if idle wakeups ever show up in profiling.

/// Monotonic-ish clipboard change counter for the current session.
#[cfg(windows)]
pub fn change_count() -> u32 {
    // SAFETY: no arguments, returns a plain u32; always safe to call.
    unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

#[cfg(target_os = "macos")]
pub fn change_count() -> u32 {
    use objc2_app_kit::NSPasteboard;
    // SAFETY: generalPasteboard is a documented class method; changeCount reads
    // an integer. Not verified on-device in this environment.
    unsafe { NSPasteboard::generalPasteboard().changeCount() as u32 }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn change_count() -> u32 {
    // Unsupported platform: report a constant so the watcher never fires.
    0
}
