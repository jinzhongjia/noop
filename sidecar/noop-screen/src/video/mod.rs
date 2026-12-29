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
    /// Mock whose keyframes only appear at start or when requested (for keyframe-request tests).
    MockOnDemand,
}

impl SourceMode {
    pub fn parse(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "native" => Self::Native,
            "ffmpeg" => Self::Ffmpeg,
            "mock" => Self::Mock,
            "mock-ondemand" => Self::MockOnDemand,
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

    /// Why capture ended on its own (encoder crash, ...). The frame channel closing is the signal;
    /// this supplies the reason. `None` while healthy.
    fn failure(&self) -> Option<String> {
        None
    }

    fn name(&self) -> &'static str;
}

/// Instantiate the best available `VideoSource` for the current platform and mode.
///
/// Mock video is only ever returned for the explicit mock modes; when no real capture backend
/// works the caller gets an error instead of synthetic video.
pub fn create_video_source(mode: SourceMode) -> Result<Box<dyn VideoSource>, String> {
    match mode {
        SourceMode::Mock => Ok(Box::new(mock::MockVideoSource::new(160, 128))),
        SourceMode::MockOnDemand => Ok(Box::new(mock::MockVideoSource::new_on_demand(160, 128))),
        SourceMode::Ffmpeg => {
            #[cfg(target_os = "linux")]
            if let Some(reason) = linux::unsupported_reason() {
                return Err(reason);
            }
            if !ffmpeg::ffmpeg_available() {
                return Err("ffmpeg not found in PATH".into());
            }
            Ok(Box::new(ffmpeg::FfmpegVideoSource::new()))
        }
        SourceMode::Native | SourceMode::Auto => {
            #[cfg(target_os = "linux")]
            if let Some(reason) = linux::unsupported_reason() {
                return Err(reason);
            }
            #[cfg(target_os = "macos")]
            {
                if let Some(src) = macos::MacOsVideoSource::try_new() {
                    return Ok(Box::new(src));
                }
            }
            #[cfg(target_os = "windows")]
            {
                if let Some(src) = windows::WindowsVideoSource::try_new() {
                    return Ok(Box::new(src));
                }
            }
            #[cfg(target_os = "linux")]
            {
                if let Some(src) = linux::LinuxVideoSource::try_new() {
                    return Ok(Box::new(src));
                }
            }
            if mode == SourceMode::Native {
                Err("native screen capture is unavailable (check platform support, Screen Recording permission, ffmpeg)".into())
            } else if ffmpeg::ffmpeg_available() {
                tracing::info!("native VideoSource unavailable; using ffmpeg fallback");
                Ok(Box::new(ffmpeg::FfmpegVideoSource::new()))
            } else {
                Err("no screen capture backend available: native capture unavailable and ffmpeg not found in PATH (use --source mock for synthetic video)".into())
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
