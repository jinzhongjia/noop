//! VideoSource abstraction and platform selection.

pub mod ffmpeg;
pub mod mock;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "linux")]
pub mod linux;

#[cfg(target_os = "windows")]
pub mod windows;

use tokio::sync::mpsc;

/// One encoded Annex-B H.264 access unit (NAL units delimited by `00 00 00 01`).
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub timestamp_us: u64,
    pub is_keyframe: bool,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceMode {
    Auto,
    Native,
    Ffmpeg,
    Mock,
}

impl SourceMode {
    pub fn parse(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "native" => Self::Native,
            "ffmpeg" => Self::Ffmpeg,
            "mock" => Self::Mock,
            _ => Self::Auto,
        }
    }
}

/// Abstract screen capture + low-latency zero-B-frame H.264 encoder.
pub trait VideoSource: Send + Sync {
    fn start(
        &mut self,
        fps: u32,
        bitrate_kbps: u32,
        tx: mpsc::Sender<EncodedFrame>,
    ) -> Result<(), String>;

    /// Request an immediate IDR keyframe (called on WebRTC PLI/FIR).
    fn force_keyframe(&self);

    /// Dynamically adjust target FPS and bitrate (kbps).
    fn reconfigure(&self, fps: u32, bitrate_kbps: u32);

    /// Stop capture and release encoder resources.
    fn stop(&mut self);

    #[allow(dead_code)]
    fn dimensions(&self) -> (u32, u32);

    fn name(&self) -> &'static str;
}

/// Instantiate the best available `VideoSource` for the current platform and mode.
pub fn create_video_source(mode: SourceMode) -> Box<dyn VideoSource> {
    match mode {
        SourceMode::Mock => Box::new(mock::MockVideoSource::new(160, 128)),
        SourceMode::Ffmpeg => Box::new(ffmpeg::FfmpegVideoSource::new()),
        SourceMode::Native | SourceMode::Auto => {
            #[cfg(target_os = "macos")]
            {
                if let Some(src) = macos::MacOsVideoSource::try_new() {
                    return Box::new(src);
                }
            }
            #[cfg(target_os = "windows")]
            {
                if let Some(src) = windows::WindowsVideoSource::try_new() {
                    return Box::new(src);
                }
            }
            #[cfg(target_os = "linux")]
            {
                if let Some(src) = linux::LinuxVideoSource::try_new() {
                    return Box::new(src);
                }
            }
            if mode == SourceMode::Native {
                tracing::warn!("native VideoSource unavailable; falling back to mock");
                Box::new(mock::MockVideoSource::new(160, 128))
            } else if ffmpeg::ffmpeg_available() {
                tracing::info!("native VideoSource unavailable; using ffmpeg fallback");
                Box::new(ffmpeg::FfmpegVideoSource::new())
            } else {
                tracing::warn!("neither native capture nor ffmpeg available; using mock source");
                Box::new(mock::MockVideoSource::new(160, 128))
            }
        }
    }
}

/// Check if an Annex-B H.264 access unit contains an IDR slice (NAL unit type 5).
pub fn contains_idr(annex_b: &[u8]) -> bool {
    let mut i = 0;
    while i + 4 < annex_b.len() {
        let sc_len = if annex_b[i..].starts_with(&[0, 0, 0, 1]) {
            4
        } else if annex_b[i..].starts_with(&[0, 0, 1]) {
            3
        } else {
            i += 1;
            continue;
        };
        if i + sc_len < annex_b.len() {
            let nal_type = annex_b[i + sc_len] & 0x1F;
            if nal_type == 5 {
                return true;
            }
        }
        i += sc_len + 1;
    }
    false
}
