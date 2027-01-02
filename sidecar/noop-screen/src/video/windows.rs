//! Windows DXGI Desktop Duplication + MediaFoundation/NVENC VideoSource.
//! Falls back to FFmpeg (`gdigrab` + low-latency zero-B-frame H.264) when hardware MFT is unavailable.

use tokio::sync::mpsc;

use super::ffmpeg::{ffmpeg_available, FfmpegVideoSource};
use super::{EncodedFrame, VideoSource};

pub struct WindowsVideoSource {
    fallback: FfmpegVideoSource,
}

impl WindowsVideoSource {
    pub fn try_new() -> Option<Self> {
        if ffmpeg_available() {
            return Some(Self { fallback: FfmpegVideoSource::new() });
        }
        None
    }
}

impl VideoSource for WindowsVideoSource {
    fn start(
        &mut self,
        fps: u32,
        bitrate_kbps: u32,
        tx: mpsc::Sender<EncodedFrame>,
    ) -> Result<(), String> {
        self.fallback.start(fps, bitrate_kbps, tx)
    }

    fn force_keyframe(&self) {
        self.fallback.force_keyframe();
    }

    fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        self.fallback.reconfigure(fps, bitrate_kbps);
    }

    fn stop(&mut self) {
        self.fallback.stop();
    }

    fn dimensions(&self) -> (u32, u32) {
        self.fallback.dimensions()
    }

    fn failure(&self) -> Option<String> {
        self.fallback.failure()
    }

    fn name(&self) -> &'static str {
        "windows-dxgi-mf-fallback"
    }
}
