//! Annex-B H.264 access-unit splitter and FFmpeg subprocess fallback encoder.

use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use tokio::sync::{mpsc, Notify};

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
            // A VCL NAL starts a new picture only when `first_mb_in_slice == 0` (first ue(v) bit is `1`);
            // further slices of the same picture stay in the same access unit.
            let first_mb_zero = nalu.get(first_len + 1).map(|b| b & 0x80 != 0).unwrap_or(true);
            if is_vcl && self.pending_has_vcl && first_mb_zero {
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


/// Minimal MSB-first bit reader over an RBSP (emulation prevention bytes already removed).
struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BitReader<'a> {
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.pos / 8)?;
        let b = (byte >> (7 - (self.pos % 8))) & 1;
        self.pos += 1;
        Some(b as u32)
    }
    fn bits(&mut self, n: u32) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            v = (v << 1) | self.bit()?;
        }
        Some(v)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some(((1u64 << zeros) - 1 + self.bits(zeros)? as u64) as u32)
    }
    fn se(&mut self) -> Option<i32> {
        let k = self.ue()?;
        Some(if k % 2 == 1 { ((k + 1) / 2) as i32 } else { -((k / 2) as i32) })
    }
}

/// Parse the coded picture size (after cropping) from the first SPS found in an Annex-B access unit.
/// Returns `None` when there is no SPS or it uses features this minimal parser does not handle.
pub fn parse_sps_dimensions(annex_b: &[u8]) -> Option<(u32, u32)> {
    let mut pos = 0;
    while let Some((start, len)) = find_start_code(annex_b, pos) {
        let nal_start = start + len;
        let next = find_start_code(annex_b, nal_start).map(|(p, _)| p).unwrap_or(annex_b.len());
        if nal_start < next && annex_b[nal_start] & 0x1F == 7 {
            let mut rbsp = Vec::with_capacity(next - nal_start);
            let mut zeros = 0;
            for &b in &annex_b[nal_start + 1..next] {
                if zeros >= 2 && b == 3 {
                    zeros = 0;
                    continue;
                }
                zeros = if b == 0 { zeros + 1 } else { 0 };
                rbsp.push(b);
            }
            return parse_sps_rbsp(&rbsp);
        }
        pos = next.max(nal_start);
    }
    None
}

fn parse_sps_rbsp(rbsp: &[u8]) -> Option<(u32, u32)> {
    let mut r = BitReader { data: rbsp, pos: 0 };
    let profile = r.bits(8)?;
    r.bits(16)?; // constraint flags + level_idc
    r.ue()?; // sps id
    let mut chroma_format = 1;
    if matches!(profile, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135) {
        chroma_format = r.ue()?;
        if chroma_format == 3 {
            r.bit()?;
        }
        r.ue()?;
        r.ue()?;
        r.bit()?;
        if r.bit()? == 1 {
            return None; // scaling matrices not supported by this minimal parser
        }
    }
    r.ue()?; // log2_max_frame_num_minus4
    match r.ue()? {
        0 => {
            r.ue()?;
        }
        1 => {
            r.bit()?;
            r.se()?;
            r.se()?;
            let n = r.ue()?;
            if n > 255 {
                return None;
            }
            for _ in 0..n {
                r.se()?;
            }
        }
        _ => {}
    }
    r.ue()?; // max_num_ref_frames
    r.bit()?; // gaps allowed
    let mb_w = r.ue()? + 1;
    let map_h = r.ue()? + 1;
    let frame_mbs_only = r.bit()?;
    if frame_mbs_only == 0 {
        r.bit()?; // mb_adaptive_frame_field
    }
    r.bit()?; // direct_8x8_inference
    let (mut cl, mut cr, mut ct, mut cb) = (0, 0, 0, 0);
    if r.bit()? == 1 {
        cl = r.ue()?;
        cr = r.ue()?;
        ct = r.ue()?;
        cb = r.ue()?;
    }
    let (sub_w, sub_h) = match chroma_format {
        0 => (1, 1),
        1 => (2, 2),
        2 => (2, 1),
        _ => (1, 1),
    };
    let unit_x = sub_w;
    let unit_y = sub_h * (2 - frame_mbs_only);
    let w = (mb_w * 16).checked_sub((cl + cr) * unit_x)?;
    let h = (map_h * (2 - frame_mbs_only) * 16).checked_sub((ct + cb) * unit_y)?;
    Some((w, h))
}

/// Builds ffmpeg args for encoder `variant` (0 = preferred, 1.. = fallbacks).
/// `Ok(None)` means there is no such variant; `Err` means capture is unsupported in this environment.
pub type BuildArgs = fn(variant: usize, fps: u32, bitrate_kbps: u32) -> Result<Option<Vec<String>>, String>;

/// Minimum spacing between supervised encoder restarts (also the keyframe-request coalescing window).
const MIN_RESTART: Duration = Duration::from_millis(1000);

struct Shared {
    base: Instant,
    /// Target quality (updated by `reconfigure`).
    fps: AtomicU32,
    bitrate_kbps: AtomicU32,
    /// Quality the running encoder was launched with.
    applied_fps: AtomicU32,
    applied_bitrate_kbps: AtomicU32,
    width: AtomicU32,
    height: AtomicU32,
    /// Milliseconds since `base` (+1) of the last keyframe delivered; 0 = none yet.
    last_kf_ms: AtomicU64,
    restart: Notify,
    failure: Mutex<Option<String>>,
    stderr_tail: Mutex<VecDeque<String>>,
}

impl Shared {
    fn new(fps: u32, bitrate: u32) -> Self {
        Self {
            base: Instant::now(),
            fps: AtomicU32::new(fps),
            bitrate_kbps: AtomicU32::new(bitrate),
            applied_fps: AtomicU32::new(fps),
            applied_bitrate_kbps: AtomicU32::new(bitrate),
            width: AtomicU32::new(1280),
            height: AtomicU32::new(720),
            last_kf_ms: AtomicU64::new(0),
            restart: Notify::new(),
            failure: Mutex::new(None),
            stderr_tail: Mutex::new(VecDeque::new()),
        }
    }

    fn fail(&self, msg: String) {
        tracing::error!(%msg, "ffmpeg capture ended");
        if let Ok(mut g) = self.failure.lock() {
            *g = Some(msg);
        }
    }

    fn stderr_summary(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|t| t.iter().cloned().collect::<Vec<_>>().join(" | "))
            .unwrap_or_default()
    }
}

fn spawn_ffmpeg(build: BuildArgs, variant: usize, shared: &Arc<Shared>) -> Result<Option<(Child, ChildStdout)>, String> {
    let fps = shared.fps.load(Ordering::Relaxed);
    let bitrate = shared.bitrate_kbps.load(Ordering::Relaxed);
    let Some(args) = build(variant, fps, bitrate)? else {
        return Ok(None);
    };
    shared.applied_fps.store(fps, Ordering::Relaxed);
    shared.applied_bitrate_kbps.store(bitrate, Ordering::Relaxed);
    // A reconfigure that landed between reading the target and publishing it saw the old applied values and sent
    // no restart: look at the target again now and ask for another restart if it moved meanwhile.
    let (now_fps, now_br) = (shared.fps.load(Ordering::Relaxed), shared.bitrate_kbps.load(Ordering::Relaxed));
    if now_fps != fps || now_br.abs_diff(bitrate) as u64 * 100 >= 15 * bitrate.max(1) as u64 {
        shared.restart.notify_one();
    }
    if let Ok(mut t) = shared.stderr_tail.lock() {
        t.clear();
    }
    let mut child = Command::new("ffmpeg")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("failed to spawn ffmpeg: {e}"))?;
    let stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;
    if let Some(stderr) = child.stderr.take() {
        let sh = shared.clone();
        // Drain stderr so ffmpeg can never block on a full pipe; keep a short tail for diagnostics.
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::warn!(target: "ffmpeg", "{line}");
                if let Ok(mut t) = sh.stderr_tail.lock() {
                    if t.len() >= 4 {
                        t.pop_front();
                    }
                    t.push_back(line);
                }
            }
        });
    }
    Ok(Some((child, stdout)))
}

enum Pump {
    Restart,
    Eof { produced: bool },
    ChannelClosed,
}

/// Read one ffmpeg process until it exits, a restart is requested, or the consumer goes away.
async fn pump(shared: &Shared, tx: &mpsc::Sender<EncodedFrame>, stdout: &mut ChildStdout, t0: Instant) -> Pump {
    let mut splitter = AnnexBSplitter::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut produced = false;
    // After a dropped frame every dependent frame is useless to the decoder: hold back
    // non-key frames until a fresh IDR (obtained via encoder restart) arrives.
    let mut wait_key = false;
    loop {
        tokio::select! {
            _ = shared.restart.notified() => return Pump::Restart,
            r = stdout.read(&mut buf) => match r {
                Ok(0) | Err(_) => return Pump::Eof { produced },
                Ok(n) => {
                    for (data, is_kf) in splitter.push(&buf[..n]) {
                        if wait_key && !is_kf {
                            continue;
                        }
                        if is_kf {
                            if let Some((w, h)) = parse_sps_dimensions(&data) {
                                shared.width.store(w, Ordering::Relaxed);
                                shared.height.store(h, Ordering::Relaxed);
                            }
                        }
                        let frame = EncodedFrame {
                            data,
                            timestamp_us: t0.elapsed().as_micros() as u64,
                            is_keyframe: is_kf,
                            width: shared.width.load(Ordering::Relaxed),
                            height: shared.height.load(Ordering::Relaxed),
                        };
                        match tx.try_send(frame) {
                            Ok(()) => {
                                produced = true;
                                if is_kf {
                                    wait_key = false;
                                    shared.last_kf_ms.store(shared.base.elapsed().as_millis() as u64 + 1, Ordering::Relaxed);
                                }
                            }
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                if !wait_key {
                                    tracing::warn!("video queue full; dropping until next keyframe");
                                }
                                wait_key = true;
                                shared.restart.notify_one();
                            }
                            Err(mpsc::error::TrySendError::Closed(_)) => return Pump::ChannelClosed,
                        }
                    }
                }
            }
        }
    }
}

async fn supervise(
    build: BuildArgs,
    shared: Arc<Shared>,
    tx: mpsc::Sender<EncodedFrame>,
    mut child: Child,
    mut stdout: ChildStdout,
) {
    let t0 = Instant::now();
    let mut variant = 0usize;
    let mut last_spawn = Instant::now();
    loop {
        match pump(&shared, &tx, &mut stdout, t0).await {
            Pump::ChannelClosed => {
                let _ = child.start_kill();
                return;
            }
            Pump::Restart => {
                let wait = MIN_RESTART.saturating_sub(last_spawn.elapsed());
                if !wait.is_zero() {
                    tokio::time::sleep(wait).await;
                }
                let _ = child.kill().await;
                match spawn_ffmpeg(build, variant, &shared) {
                    Ok(Some((c, s))) => {
                        child = c;
                        stdout = s;
                        last_spawn = Instant::now();
                    }
                    Ok(None) => return shared.fail("ffmpeg encoder variant unavailable".into()),
                    Err(e) => return shared.fail(e),
                }
            }
            Pump::Eof { produced } => {
                let status = child.wait().await.map(|s| s.to_string()).unwrap_or_default();
                // Let the stderr drainer flush its last lines.
                tokio::time::sleep(Duration::from_millis(50)).await;
                let tail = shared.stderr_summary();
                if produced {
                    return shared.fail(format!("ffmpeg exited unexpectedly ({status}): {tail}"));
                }
                // Never produced a frame: try the next encoder variant (e.g. VA-API -> libx264).
                variant += 1;
                tracing::warn!(%status, %tail, variant, "ffmpeg exited before producing video; trying next encoder variant");
                match spawn_ffmpeg(build, variant, &shared) {
                    Ok(Some((c, s))) => {
                        child = c;
                        stdout = s;
                        last_spawn = Instant::now();
                    }
                    Ok(None) => return shared.fail(format!("ffmpeg exited before producing video ({status}): {tail}")),
                    Err(e) => return shared.fail(e),
                }
            }
        }
    }
}

/// Supervised ffmpeg capture+encode pipeline shared by the generic, Linux and Windows sources.
///
/// * One access unit per picture (multi-slice pictures are re-joined by the splitter; x264 slice threading is off).
/// * `force_keyframe` / meaningful `reconfigure` restart the encoder process (a new GOP starts with an IDR);
///   restarts are rate limited to one per second and keyframe requests are ignored when a keyframe was just sent.
/// * When ffmpeg dies or fails to start any encoder variant the frame channel is closed and
///   `failure()` reports why, so the session owner can stop with an error.
pub struct FfmpegPipeline {
    build: BuildArgs,
    shared: Arc<Shared>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl FfmpegPipeline {
    pub fn new(build: BuildArgs) -> Self {
        Self { build, shared: Arc::new(Shared::new(30, 4000)), task: None }
    }

    pub fn start(&mut self, fps: u32, bitrate_kbps: u32, tx: mpsc::Sender<EncodedFrame>) -> Result<(), String> {
        self.stop();
        let shared = Arc::new(Shared::new(fps.clamp(5, 120), bitrate_kbps.clamp(250, 30_000)));
        let (child, stdout) = spawn_ffmpeg(self.build, 0, &shared)?.ok_or("no ffmpeg encoder available")?;
        self.shared = shared.clone();
        self.task = Some(tokio::spawn(supervise(self.build, shared, tx, child, stdout)));
        Ok(())
    }

    pub fn force_keyframe(&self) {
        let last = self.shared.last_kf_ms.load(Ordering::Relaxed);
        let now = self.shared.base.elapsed().as_millis() as u64 + 1;
        if last == 0 || now.saturating_sub(last) < MIN_RESTART.as_millis() as u64 {
            return; // no picture yet (the first IDR is coming anyway) or one went out moments ago
        }
        self.shared.restart.notify_one();
    }

    pub fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        let fps = fps.clamp(5, 120);
        let bitrate = bitrate_kbps.clamp(250, 30_000);
        self.shared.fps.store(fps, Ordering::Relaxed);
        self.shared.bitrate_kbps.store(bitrate, Ordering::Relaxed);
        let cur_fps = self.shared.applied_fps.load(Ordering::Relaxed);
        let cur_br = self.shared.applied_bitrate_kbps.load(Ordering::Relaxed);
        // Avoid restart churn for small adjustments (>= 15% bitrate change or any fps change).
        let br_delta = bitrate.abs_diff(cur_br) as u64 * 100;
        if fps != cur_fps || br_delta >= 15 * cur_br.max(1) as u64 {
            self.shared.restart.notify_one();
        }
    }

    pub fn stop(&mut self) {
        // Aborting drops the owned `Child`, which is spawned with `kill_on_drop`.
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.shared.width.load(Ordering::Relaxed), self.shared.height.load(Ordering::Relaxed))
    }

    pub fn failure(&self) -> Option<String> {
        self.shared.failure.lock().ok().and_then(|g| g.clone())
    }
}

impl Drop for FfmpegPipeline {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Platform screen-capture input arguments for ffmpeg.
pub fn platform_input_args(fps: u32) -> Result<Vec<String>, String> {
    let fps_s = fps.to_string();
    #[cfg(target_os = "macos")]
    {
        Ok(vec![
            "-f".into(), "avfoundation".into(),
            "-capture_cursor".into(), "1".into(),
            "-framerate".into(), fps_s,
            "-i".into(), "Capture screen 0:none".into(),
        ])
    }
    #[cfg(target_os = "windows")]
    {
        Ok(vec![
            "-f".into(), "gdigrab".into(),
            "-framerate".into(), fps_s,
            "-i".into(), "desktop".into(),
        ])
    }
    #[cfg(target_os = "linux")]
    {
        let display = std::env::var("DISPLAY").ok().filter(|d| !d.is_empty()).ok_or_else(|| {
            if std::env::var("WAYLAND_DISPLAY").is_ok() {
                "Wayland-only session (no X11 DISPLAY): screen capture is not supported; run an X11/XWayland session".to_string()
            } else {
                "no X11 DISPLAY set: cannot capture the screen".to_string()
            }
        })?;
        Ok(vec![
            "-f".into(), "x11grab".into(),
            "-framerate".into(), fps_s,
            "-i".into(), display,
        ])
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(vec![
            "-f".into(), "lavfi".into(),
            "-i".into(), format!("testsrc2=size=640x360:rate={fps_s}"),
        ])
    }
}

/// libx264 low-latency arguments: one slice and one access unit per picture, no B-frames, no lookahead.
pub fn x264_args(fps: u32, bitrate: u32) -> Vec<String> {
    vec![
        "-vf".into(), "scale=1280:-2,format=yuv420p".into(),
        "-c:v".into(), "libx264".into(),
        "-preset".into(), "ultrafast".into(),
        "-tune".into(), "zerolatency".into(),
        "-x264-params".into(), "sliced-threads=0:threads=1".into(),
        "-profile:v".into(), "baseline".into(),
        "-bf".into(), "0".into(),
        "-g".into(), (fps * 2).to_string(),
        "-b:v".into(), format!("{bitrate}k"),
        "-maxrate".into(), format!("{bitrate}k"),
        "-bufsize".into(), format!("{}k", bitrate / 2),
        "-f".into(), "h264".into(),
        "pipe:1".into(),
    ]
}

fn build_generic_args(variant: usize, fps: u32, bitrate: u32) -> Result<Option<Vec<String>>, String> {
    if variant > 0 {
        return Ok(None);
    }
    let mut args: Vec<String> = vec!["-loglevel".into(), "error".into(), "-probesize".into(), "32".into()];
    args.extend(platform_input_args(fps)?);
    args.push("-an".into());
    args.extend(x264_args(fps, bitrate));
    Ok(Some(args))
}

pub struct FfmpegVideoSource {
    pipe: FfmpegPipeline,
}

impl FfmpegVideoSource {
    pub fn new() -> Self {
        Self { pipe: FfmpegPipeline::new(build_generic_args) }
    }
}

impl VideoSource for FfmpegVideoSource {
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
        "ffmpeg"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::mock::{build_idr_frame, build_sps};

    #[test]
    fn sps_dimensions_roundtrip() {
        assert_eq!(parse_sps_dimensions(&build_sps(160, 128)), Some((160, 128)));
        assert_eq!(parse_sps_dimensions(&build_idr_frame(320, 192, 0, 0)), Some((320, 192)));
        assert_eq!(parse_sps_dimensions(&[0, 0, 0, 1, 0x65, 0x88]), None);
    }

    #[test]
    fn multi_slice_picture_is_one_access_unit() {
        let sc = [0u8, 0, 0, 1];
        let mut stream = Vec::new();
        // Picture 1: IDR with two slices (first_mb 0, then first_mb 1 => bits 010...).
        stream.extend_from_slice(&sc);
        stream.extend_from_slice(&[0x65, 0x88, 0x11]);
        stream.extend_from_slice(&sc);
        stream.extend_from_slice(&[0x65, 0x40, 0x22]);
        // Picture 2: non-IDR with a single slice.
        stream.extend_from_slice(&sc);
        stream.extend_from_slice(&[0x41, 0x9a, 0x33]);
        // Picture 3 start (flushes picture 2).
        stream.extend_from_slice(&sc);
        stream.extend_from_slice(&[0x41, 0x9a, 0x44]);
        stream.extend_from_slice(&sc);
        let mut sp = AnnexBSplitter::new();
        let out = sp.push(&stream);
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(out[0].1, "first AU is a keyframe");
        assert_eq!(out[0].0.windows(2).filter(|w| *w == [0x65, 0x88] || *w == [0x65, 0x40]).count(), 2);
        assert!(!out[1].1);
    }
}
