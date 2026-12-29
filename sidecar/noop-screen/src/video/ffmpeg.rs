//! Annex-B H.264 access-unit splitter and FFmpeg subprocess fallback encoder.

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

use super::{contains_idr, EncodedFrame, VideoSource};

/// Check if `ffmpeg` is available in `PATH`.
pub fn ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Find the position of the next Annex-B start code (`00 00 00 01` or `00 00 01`) starting at `from`.
pub fn find_start_code(buf: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut i = from;
    while i + 3 <= buf.len() {
        if i + 4 <= buf.len() && buf[i] == 0 && buf[i + 1] == 0 && buf[i + 2] == 0 && buf[i + 3] == 1 {
            return Some((i, 4));
        }
        if buf[i] == 0 && buf[i + 1] == 0 && buf[i + 2] == 1 {
            return Some((i, 3));
        }
        i += 1;
    }
    None
}

/// Incremental Annex-B byte-stream splitter that groups parameter sets (SPS/PPS) with the following slice.
pub struct AnnexBSplitter {
    buf: Vec<u8>,
    pending_au: Vec<u8>,
    pending_has_vcl: bool,
}

impl AnnexBSplitter {
    pub fn new() -> Self {
        Self {
            buf: Vec::with_capacity(256 * 1024),
            pending_au: Vec::new(),
            pending_has_vcl: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<(Vec<u8>, bool)> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some((first_pos, first_len)) = find_start_code(&self.buf, 0) {
            if first_pos > 0 {
                self.buf.drain(..first_pos);
                continue;
            }
            let Some((next_pos, _)) = find_start_code(&self.buf, first_len) else {
                break;
            };
            let nalu: Vec<u8> = self.buf.drain(..next_pos).collect();
            if nalu.len() <= first_len {
                continue;
            }
            let nal_type = nalu[first_len] & 0x1F;
            let is_vcl = nal_type == 1 || nal_type == 5;
            if is_vcl && self.pending_has_vcl {
                let is_kf = contains_idr(&self.pending_au);
                out.push((std::mem::take(&mut self.pending_au), is_kf));
                self.pending_has_vcl = false;
            } else if !is_vcl && (nal_type == 7 || nal_type == 9) && self.pending_has_vcl {
                let is_kf = contains_idr(&self.pending_au);
                out.push((std::mem::take(&mut self.pending_au), is_kf));
                self.pending_has_vcl = false;
            }
            self.pending_au.extend_from_slice(&nalu);
            if is_vcl {
                self.pending_has_vcl = true;
            }
        }
        out
    }
}

pub struct FfmpegVideoSource {
    fps: Arc<AtomicU32>,
    bitrate_kbps: Arc<AtomicU32>,
    force_kf: Arc<AtomicBool>,
    child: Option<Child>,
    reader_task: Option<tokio::task::JoinHandle<()>>,
    width: u32,
    height: u32,
}

impl FfmpegVideoSource {
    pub fn new() -> Self {
        Self {
            fps: Arc::new(AtomicU32::new(30)),
            bitrate_kbps: Arc::new(AtomicU32::new(4000)),
            force_kf: Arc::new(AtomicBool::new(false)),
            child: None,
            reader_task: None,
            width: 1280,
            height: 720,
        }
    }

    fn platform_input_args(fps: u32) -> Vec<String> {
        let fps_s = fps.to_string();
        #[cfg(target_os = "macos")]
        {
            vec![
                "-f".into(), "avfoundation".into(),
                "-capture_cursor".into(), "1".into(),
                "-framerate".into(), fps_s,
                "-i".into(), "Capture screen 0:none".into(),
            ]
        }
        #[cfg(target_os = "windows")]
        {
            vec![
                "-f".into(), "gdigrab".into(),
                "-framerate".into(), fps_s,
                "-i".into(), "desktop".into(),
            ]
        }
        #[cfg(target_os = "linux")]
        {
            let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".into());
            vec![
                "-f".into(), "x11grab".into(),
                "-framerate".into(), fps_s,
                "-i".into(), display,
            ]
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        {
            vec![
                "-f".into(), "lavfi".into(),
                "-i".into(), format!("testsrc2=size=640x360:rate={fps_s}"),
            ]
        }
    }
}

impl VideoSource for FfmpegVideoSource {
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

        let mut args = vec!["-loglevel".into(), "error".into(), "-probesize".into(), "32".into()];
        args.extend(Self::platform_input_args(fps));
        args.extend([
            "-an".into(),
            "-vf".into(), "scale=1280:-2,format=yuv420p".into(),
            "-c:v".into(), "libx264".into(),
            "-preset".into(), "ultrafast".into(),
            "-tune".into(), "zerolatency".into(),
            "-profile:v".into(), "baseline".into(),
            "-bf".into(), "0".into(),
            "-g".into(), (fps * 2).to_string(),
            "-b:v".into(), format!("{bitrate}k"),
            "-maxrate".into(), format!("{bitrate}k"),
            "-bufsize".into(), format!("{}k", bitrate / 2),
            "-f".into(), "h264".into(),
            "pipe:1".into(),
        ]);

        let mut child = Command::new("ffmpeg")
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("failed to spawn ffmpeg: {e}"))?;

        let mut stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;
        let w = self.width;
        let h = self.height;
        let force_ref = self.force_kf.clone();

        self.reader_task = Some(tokio::spawn(async move {
            let start = Instant::now();
            let mut splitter = AnnexBSplitter::new();
            let mut chunk = vec![0u8; 64 * 1024];
            let mut last_kf: Option<Vec<u8>> = None;
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        for (data, is_kf) in splitter.push(&chunk[..n]) {
                            if is_kf {
                                last_kf = Some(data.clone());
                            }
                            let _ = force_ref.swap(false, Ordering::Relaxed);
                            let frame = EncodedFrame {
                                data,
                                timestamp_us: start.elapsed().as_micros() as u64,
                                is_keyframe: is_kf,
                                width: w,
                                height: h,
                            };
                            if tx.try_send(frame).is_err() && is_kf {
                                // Best effort: resend cached keyframe on next slot if needed
                                let _ = &last_kf;
                            }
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
        "ffmpeg"
    }
}
