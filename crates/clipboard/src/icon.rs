//! The icon of a source app, as a small PNG, for the source filter.
//!
//! Windows: the source id is an exe basename, so find a running process with
//! that name, take its full path, and extract the exe's icon. Apps that are
//! not running (or run elevated) yield `None` and the UI shows a letter.
//! macOS and others: not implemented yet, always `None`.

/// Icon edge in pixels: shown at ~18px, so 32 stays sharp at 175% scaling.
#[cfg(windows)]
const ICON_SIZE: u32 = 32;

#[cfg(windows)]
pub fn app_icon_png(app: &str) -> Option<Vec<u8>> {
    let path = running_exe_path(app)?;
    exe_icon_png(&path, ICON_SIZE)
}

#[cfg(not(windows))]
pub fn app_icon_png(_app: &str) -> Option<Vec<u8>> {
    None
}

/// Full path of a running process whose exe basename is `app`.
#[cfg(windows)]
fn running_exe_path(app: &str) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // SAFETY: standard Toolhelp walk; every handle opened here is closed
    // before returning, and buffers are fixed-size with bounded lengths.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = None;
        let mut more = Process32FirstW(snap, &mut entry).is_ok();
        while more {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
            if name.eq_ignore_ascii_case(app) {
                if let Ok(handle) =
                    OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, entry.th32ProcessID)
                {
                    let mut buf = [0u16; 1024];
                    let mut size = buf.len() as u32;
                    let ok = QueryFullProcessImageNameW(
                        handle,
                        PROCESS_NAME_WIN32,
                        PWSTR(buf.as_mut_ptr()),
                        &mut size,
                    )
                    .is_ok();
                    let _ = CloseHandle(handle);
                    if ok {
                        found = Some(String::from_utf16_lossy(&buf[..size as usize]));
                        break;
                    }
                }
            }
            more = Process32NextW(snap, &mut entry).is_ok();
        }
        let _ = CloseHandle(snap);
        found
    }
}

/// The first icon in an exe (or any file with icon resources) as a PNG.
#[cfg(windows)]
pub fn exe_icon_png(path: &str, size: u32) -> Option<Vec<u8>> {
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HGDIOBJ,
    };
    use windows::Win32::UI::Shell::SHDefExtractIconW;
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();

    /// 32-bit top-down BGRA pixels of a bitmap.
    unsafe fn pixels(bmp: HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
        let hdc = GetDC(None);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let lines = GetDIBits(
            hdc,
            bmp,
            0,
            h as u32,
            Some(buf.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        );
        ReleaseDC(None, hdc);
        (lines == h).then_some(buf)
    }

    // SAFETY: the icon and both bitmaps GetIconInfo hands back are owned by
    // us and released below on every path; GetDIBits writes at most w*h*4
    // bytes into a buffer of exactly that size.
    unsafe {
        let mut icon = HICON::default();
        SHDefExtractIconW(PCWSTR(wide.as_ptr()), 0, 0, Some(&mut icon), None, size).ok().ok()?;
        if icon.is_invalid() {
            return None;
        }
        let mut ii = ICONINFO::default();
        let got = GetIconInfo(icon, &mut ii).is_ok();
        let _ = DestroyIcon(icon);
        if !got {
            return None;
        }
        let release = |ii: &ICONINFO| {
            if !ii.hbmColor.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(ii.hbmColor.0));
            }
            if !ii.hbmMask.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(ii.hbmMask.0));
            }
        };
        if ii.hbmColor.is_invalid() {
            release(&ii);
            return None;
        }
        let mut bm = BITMAP::default();
        let ok = GetObjectW(
            HGDIOBJ(ii.hbmColor.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut bm as *mut BITMAP).cast()),
        ) != 0;
        let (w, h) = (bm.bmWidth, bm.bmHeight);
        let color = if ok && w > 0 && h > 0 { pixels(ii.hbmColor, w, h) } else { None };
        // Icons without an alpha channel take transparency from the mask
        // (white = transparent).
        let mask = match &color {
            Some(c) if c.chunks_exact(4).all(|p| p[3] == 0) => pixels(ii.hbmMask, w, h),
            _ => None,
        };
        release(&ii);
        let mut rgba = color?;
        for (i, p) in rgba.chunks_exact_mut(4).enumerate() {
            p.swap(0, 2);
            if let Some(m) = &mask {
                p[3] = if m[i * 4] == 0 { 255 } else { 0 };
            }
        }
        let img = image::RgbaImage::from_raw(w as u32, h as u32, rgba)?;
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).ok()?;
        Some(out.into_inner())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn extracts_an_exe_icon() {
        let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".into());
        let png = exe_icon_png(&format!(r"{windir}\explorer.exe"), ICON_SIZE).expect("icon");
        assert_eq!(&png[1..4], b"PNG");
    }

    #[test]
    fn finds_this_test_process_by_name() {
        let me = std::env::current_exe().unwrap();
        let name = me.file_name().unwrap().to_string_lossy().to_string();
        assert!(running_exe_path(&name.to_uppercase()).is_some());
        assert!(running_exe_path("surely-not-running-movo.exe").is_none());
    }
}
