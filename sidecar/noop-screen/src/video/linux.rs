//! Linux X11 capture (ffmpeg `x11grab`) with VA-API H.264 when usable, `libx264` otherwise.
//!
//! Only X11 / XWayland (`DISPLAY`) capture is implemented; Wayland-only sessions are reported as unsupported.
//! If the VA-API encoder cannot initialise (missing driver, no permission on the render node, ...) the
//! pipeline automatically retries with `libx264`.

use tokio::sync::mpsc;

use super::ffmpeg::{ffmpeg_available, platform_input_args, x264_args, FfmpegPipeline};
use super::{EncodedFrame, VideoSource};

const RENDER_NODE: &str = "/dev/dri/renderD128";

/// Why capture cannot work in this session (no X11 display), if so.
pub fn unsupported_reason() -> Option<String> {
    platform_input_args(30).err()
}

fn vaapi_node_present() -> bool {
    std::path::Path::new(RENDER_NODE).exists()
}

fn build_args(variant: usize, fps: u32, bitrate: u32) -> Result<Option<Vec<String>>, String> {
    let vaapi = vaapi_node_present();
    // variant 0 = VA-API (if a render node exists) else libx264; variant 1 = libx264 after VA-API failure.
    let use_vaapi = match (vaapi, variant) {
        (true, 0) => true,
        (true, 1) | (false, 0) => false,
        _ => return Ok(None),
    };
    let mut args: Vec<String> = vec!["-loglevel".into(), "error".into()];
    args.extend(platform_input_args(fps)?);
    args.push("-an".into());
    if use_vaapi {
        args.extend([
            "-vaapi_device".into(), RENDER_NODE.into(),
            "-vf".into(), "scale=1280:-2,format=nv12,hwupload".into(),
            "-c:v".into(), "h264_vaapi".into(),
            "-bf".into(), "0".into(),
            "-g".into(), (fps * 2).to_string(),
            "-b:v".into(), format!("{bitrate}k"),
            "-f".into(), "h264".into(),
            "pipe:1".into(),
        ]);
    } else {
        args.extend(x264_args(fps, bitrate));
    }
    Ok(Some(args))
}

pub struct LinuxVideoSource {
    pipe: FfmpegPipeline,
    prefers_vaapi: bool,
}

impl LinuxVideoSource {
    pub fn try_new() -> Option<Self> {
        if !ffmpeg_available() {
            return None;
        }
        if let Some(reason) = unsupported_reason() {
            tracing::warn!(%reason, "linux capture unavailable");
            return None;
        }
        Some(Self { pipe: FfmpegPipeline::new(build_args), prefers_vaapi: vaapi_node_present() })
    }
}

impl VideoSource for LinuxVideoSource {
    fn start(&mut self, fps: u32, bitrate_kbps: u32, tx: mpsc::Sender<EncodedFrame>) -> Result<(), String> {
        self.pipe.start(fps, bitrate_kbps, tx)
    }

    fn force_keyframe(&self) {
        self.pipe.force_keyframe();
    }

    fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        self.pipe.reconfigure(fps, bitrate_kbps);
    }

    fn stop(&mut self) {
        self.pipe.stop();
    }

    fn dimensions(&self) -> (u32, u32) {
        self.pipe.dimensions()
    }

    fn failure(&self) -> Option<String> {
        self.pipe.failure()
    }

    fn name(&self) -> &'static str {
        if self.prefers_vaapi { "linux-vaapi" } else { "linux-x11-ffmpeg" }
    }
}
