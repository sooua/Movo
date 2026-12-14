//! On-device text recognition for image items, so screenshots become
//! searchable. Uses the OS engine only: nothing leaves the machine.

/// Recognise text in a PNG. `None` when the platform has no engine, the image
/// can't be decoded, or no text was found.
#[cfg(windows)]
pub fn recognize_text(png: &[u8]) -> Option<String> {
    use windows::{
        Graphics::Imaging::BitmapDecoder,
        Media::Ocr::OcrEngine,
        Storage::Streams::{DataWriter, InMemoryRandomAccessStream},
        Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED},
    };

    // WinRT needs an apartment on this thread; "already initialised" is fine.
    // SAFETY: plain initialisation call with no pointers involved.
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };

    let run = || -> windows::core::Result<String> {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(png)?;
        writer.StoreAsync()?.get()?;
        writer.FlushAsync()?.get()?;
        writer.DetachStream()?;
        stream.Seek(0)?;
        let decoder = BitmapDecoder::CreateAsync(&stream)?.get()?;
        let max = OcrEngine::MaxImageDimension()?;
        if decoder.PixelWidth()? > max || decoder.PixelHeight()? > max {
            return Ok(String::new());
        }
        let bitmap = decoder.GetSoftwareBitmapAsync()?.get()?;
        let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;
        let result = engine.RecognizeAsync(&bitmap)?.get()?;
        // Keep line breaks: Text() joins every line with spaces.
        let mut out = Vec::new();
        for line in result.Lines()? {
            out.push(line.Text()?.to_string());
        }
        Ok(out.join("\n"))
    };
    match run() {
        Ok(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Ok(_) => None,
        Err(e) => {
            eprintln!("[movo] ocr failed: {e}");
            None
        }
    }
}

// ponytail: macOS (Vision) and Linux engines aren't wired yet; images there stay
// unsearchable by content.
#[cfg(not(windows))]
pub fn recognize_text(_png: &[u8]) -> Option<String> {
    None
}

#[cfg(all(test, windows))]
mod tests {
    /// Needs a PNG with readable text: set MOVO_OCR_PNG and run with --ignored.
    #[test]
    #[ignore]
    fn recognizes_text_in_png() {
        let path = std::env::var("MOVO_OCR_PNG").expect("set MOVO_OCR_PNG");
        let png = std::fs::read(path).unwrap();
        let text = super::recognize_text(&png).expect("text recognised");
        println!("OCR: {text}");
        assert!(text.to_lowercase().contains("invoice"));
    }
}
