//! Linux PipeWire/X11 capture + VA-API H.264 low-latency VideoSource.
//! Falls back to FFmpeg (`x11grab` + `libx264 -tune zerolatency -bf 0`) when `/dev/dri/renderD128` is unavailable.

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

use super::ffmpeg::{ffmpeg_available, AnnexBSplitter};
use super::{EncodedFrame, VideoSource};

pub struct LinuxVideoSource {
    fps: Arc<AtomicU32>,
    bitrate_kbps: Arc<AtomicU32>,
    force_kf: Arc<AtomicBool>,
    child: Option<Child>,
    reader_task: Option<tokio::task::JoinHandle<()>>,
    use_vaapi: bool,
    width: u32,
    height: u32,
}

impl LinuxVideoSource {
    pub fn try_new() -> Option<Self> {
        if !ffmpeg_available() {
            return None;
        }
        let has_display = std::env::var("DISPLAY").is_ok() || std::env::var("WAYLAND_DISPLAY").is_ok();
        if !has_display {
            return None;
        }
        let use_vaapi = std::path::Path::new("/dev/dri/renderD128").exists();
        Some(Self {
            fps: Arc::new(AtomicU32::new(30)),
            bitrate_kbps: Arc::new(AtomicU32::new(4000)),
            force_kf: Arc::new(AtomicBool::new(false)),
            child: None,
            reader_task: None,
            use_vaapi,
            width: 1280,
            height: 720,
        })
    }
}

impl VideoSource for LinuxVideoSource {
    fn start(
        &mut self,
        fps: u32,
        bitrate_kbps: u32,
        tx: mpsc::Sender<EncodedFrame>,
    ) -> Result<(), String> {
        self.stop();
        let fps = fps.clamp(5, 120);
        let bitrate = bitrate_kbps.clamp(250, 30_000);
        self.fps.store(fps, Ordering::Relaxed);
        self.bitrate_kbps.store(bitrate, Ordering::Relaxed);

        let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".into());
        let mut args: Vec<String> = vec![
            "-loglevel".into(), "error".into(),
            "-f".into(), "x11grab".into(),
            "-framerate".into(), fps.to_string(),
            "-i".into(), display,
            "-an".into(),
        ];
        if self.use_vaapi {
            args.extend([
                "-vaapi_device".into(), "/dev/dri/renderD128".into(),
                "-vf".into(), "scale=1280:-2,format=nv12,hwupload".into(),
                "-c:v".into(), "h264_vaapi".into(),
                "-bf".into(), "0".into(),
                "-g".into(), (fps * 2).to_string(),
                "-b:v".into(), format!("{bitrate}k"),
                "-f".into(), "h264".into(),
                "pipe:1".into(),
            ]);
        } else {
            args.extend([
                "-vf".into(), "scale=1280:-2,format=yuv420p".into(),
                "-c:v".into(), "libx264".into(),
                "-preset".into(), "ultrafast".into(),
                "-tune".into(), "zerolatency".into(),
                "-profile:v".into(), "baseline".into(),
                "-bf".into(), "0".into(),
                "-g".into(), (fps * 2).to_string(),
                "-b:v".into(), format!("{bitrate}k"),
                "-f".into(), "h264".into(),
                "pipe:1".into(),
            ]);
        }

        let mut child = Command::new("ffmpeg")
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("failed to spawn linux capture: {e}"))?;

        let mut stdout = child.stdout.take().ok_or("capture stdout missing")?;
        let w = self.width;
        let h = self.height;
        let force_ref = self.force_kf.clone();

        self.reader_task = Some(tokio::spawn(async move {
            let start = Instant::now();
            let mut splitter = AnnexBSplitter::new();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match stdout.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        for (data, is_kf) in splitter.push(&buf[..n]) {
                            let _ = force_ref.swap(false, Ordering::Relaxed);
                            let _ = tx.try_send(EncodedFrame {
                                data,
                                timestamp_us: start.elapsed().as_micros() as u64,
                                is_keyframe: is_kf,
                                width: w,
                                height: h,
                            });
                        }
                    }
                }
            }
        }));
        self.child = Some(child);
        Ok(())
    }

    fn force_keyframe(&self) {
        self.force_kf.store(true, Ordering::Relaxed);
    }

    fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        self.fps.store(fps.clamp(5, 120), Ordering::Relaxed);
        self.bitrate_kbps.store(bitrate_kbps.clamp(250, 30_000), Ordering::Relaxed);
    }

    fn stop(&mut self) {
        if let Some(t) = self.reader_task.take() {
            t.abort();
        }
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
    }

    fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn name(&self) -> &'static str {
        if self.use_vaapi { "linux-vaapi" } else { "linux-x11-ffmpeg" }
    }
}
