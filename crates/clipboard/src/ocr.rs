//! On-device text recognition for screenshots.
//!
//! Windows uses the language packs already installed (Windows.Media.Ocr).
//! macOS uses Vision. Other platforms have no engine: the image is still
//! stored, and it simply is not searchable until a platform can read it.
//! Recognition failure returns `None`. Callers keep the image either way.

/// Words in a PNG, or `None` when there is no engine, the image is too large,
/// or nothing readable was found. At most 2000 characters.
pub fn recognize_png(png: &[u8]) -> Option<String> {
    // A multi-megapixel screenshot can stall the capture thread. Skip it and
    // keep the picture rather than freeze history.
    if png.len() < 32 || png.len() > 6_000_000 {
        return None;
    }
    clean(&platform_recognize(png)?)
}

fn clean(raw: &str) -> Option<String> {
    let mut lines = Vec::new();
    for line in raw.split(['\n', '\r']) {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    let out: String = lines.join("\n").chars().take(2000).collect();
    if out.chars().count() < 2 {
        None
    } else {
        Some(out)
    }
}

#[cfg(windows)]
fn platform_recognize(png: &[u8]) -> Option<String> {
    use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    let engine = OcrEngine::TryCreateFromUserProfileLanguages().ok()?;
    let stream = InMemoryRandomAccessStream::new().ok()?;
    let writer = DataWriter::CreateDataWriter(&stream).ok()?;
    writer.WriteBytes(png).ok()?;
    writer.StoreAsync().ok()?.get().ok()?;
    writer.DetachStream().ok()?;
    stream.Seek(0).ok()?;
    let decoder = BitmapDecoder::CreateAsync(&stream).ok()?.get().ok()?;
    let bitmap = decoder.GetSoftwareBitmapAsync().ok()?.get().ok()?;
    // OCR rejects several decoder formats. Bgra8 is the one it accepts.
    let bitmap = SoftwareBitmap::Convert(&bitmap, BitmapPixelFormat::Bgra8).unwrap_or(bitmap);
    let result = engine.RecognizeAsync(&bitmap).ok()?.get().ok()?;
    let text = result.Text().ok()?.to_string();
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

#[cfg(target_os = "macos")]
fn platform_recognize(png: &[u8]) -> Option<String> {
    use objc2::rc::Retained;
    use objc2::ClassType;
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
    use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequest};

    // SAFETY: Vision request over in-memory PNG bytes. Errors return None.
    // The cast is sound: VNRecognizeTextRequest is a VNRequest subclass.
    unsafe {
        let data = NSData::with_bytes(png);
        let options = NSDictionary::new();
        let handler = VNImageRequestHandler::initWithData_options(
            VNImageRequestHandler::alloc(),
            &data,
            &options,
        );
        let request = VNRecognizeTextRequest::new();
        request.setAutomaticallyDetectsLanguage(true);
        request.setUsesLanguageCorrection(true);
        let langs = NSArray::from_vec(vec![
            NSString::from_str("zh-Hans"),
            NSString::from_str("en-US"),
        ]);
        request.setRecognitionLanguages(&langs);
        let as_request: Retained<VNRequest> = Retained::cast(request.clone());
        let requests = NSArray::from_vec(vec![as_request]);
        if handler.performRequests_error(&requests).is_err() {
            return None;
        }
        let observations = request.results()?;
        let mut lines: Vec<(f64, f64, String)> = Vec::new();
        let n = observations.count();
        let mut i = 0;
        while i < n {
            let obs = observations.objectAtIndex(i);
            i += 1;
            let best = obs.topCandidates(1);
            if best.count() == 0 {
                continue;
            }
            let s = best.objectAtIndex(0).string().to_string();
            if s.trim().is_empty() {
                continue;
            }
            let bounds = obs.boundingBox();
            lines.push((bounds.origin.y, bounds.origin.x, s));
        }
        if lines.is_empty() {
            return None;
        }
        // Vision's origin is the bottom-left. Higher y is higher on the page.
        lines.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.total_cmp(&b.1)));
        Some(
            lines
                .into_iter()
                .map(|(_, _, s)| s)
                .collect::<Vec<_>>()
                .join("\n"),
        )
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn platform_recognize(_png: &[u8]) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::clean;

    #[test]
    fn clean_keeps_lines_and_drops_a_single_character() {
        assert_eq!(clean("  发  票\r\n号码  "), Some("发 票\n号码".to_string()));
        assert_eq!(clean(" a "), None);
        assert_eq!(clean("   "), None);
    }
}
