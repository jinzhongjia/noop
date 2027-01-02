//! macOS ScreenCaptureKit + VideoToolbox zero-copy H.264 VideoSource.

use std::ffi::c_void;
use std::slice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;

use super::{EncodedFrame, VideoSource};

type NoopFrameCallback = extern "C" fn(
    ctx: *mut c_void,
    data: *const u8,
    len: usize,
    timestamp_us: u64,
    is_keyframe: i32,
    width: u32,
    height: u32,
);

extern "C" {
    fn noop_macos_has_screen_permission() -> i32;
    fn noop_macos_capture_start(
        fps: u32,
        bitrate_kbps: u32,
        callback: NoopFrameCallback,
        user_ctx: *mut c_void,
        out_width: *mut u32,
        out_height: *mut u32,
    ) -> *mut c_void;
    fn noop_macos_capture_force_keyframe(handle: *mut c_void);
    fn noop_macos_capture_reconfigure(handle: *mut c_void, fps: u32, bitrate_kbps: u32);
    fn noop_macos_capture_stop(handle: *mut c_void);
}

struct SendHandle(*mut c_void);
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

struct CallbackCtx {
    tx: mpsc::Sender<EncodedFrame>,
    /// Set after a dropped frame: dependent (non-key) frames are useless, so hold them back until the
    /// next IDR (the encoder's max keyframe interval is 2 s; PLI/FIR requests shorten that).
    wait_key: AtomicBool,
}

extern "C" fn on_encoded_frame(
    ctx: *mut c_void,
    data: *const u8,
    len: usize,
    timestamp_us: u64,
    is_keyframe: i32,
    width: u32,
    height: u32,
) {
    if ctx.is_null() || data.is_null() || len == 0 {
        return;
    }
    let cb_ctx = unsafe { &*(ctx as *const CallbackCtx) };
    if cb_ctx.wait_key.load(Ordering::Relaxed) && is_keyframe == 0 {
        return;
    }
    let bytes = unsafe { slice::from_raw_parts(data, len) }.to_vec();
    let frame = EncodedFrame {
        data: bytes,
        timestamp_us,
        is_keyframe: is_keyframe != 0,
        width,
        height,
    };
    match cb_ctx.tx.try_send(frame) {
        Ok(()) => {
            if is_keyframe != 0 {
                cb_ctx.wait_key.store(false, Ordering::Relaxed);
            }
        }
        Err(_) => cb_ctx.wait_key.store(true, Ordering::Relaxed),
    }
}

pub struct MacOsVideoSource {
    handle: Arc<Mutex<Option<SendHandle>>>,
    ctx: Option<*mut CallbackCtx>,
    width: u32,
    height: u32,
}

unsafe impl Send for MacOsVideoSource {}
unsafe impl Sync for MacOsVideoSource {}

impl MacOsVideoSource {
    pub fn try_new() -> Option<Self> {
        let allowed = unsafe { noop_macos_has_screen_permission() != 0 };
        if !allowed {
            tracing::warn!("macOS Screen Recording permission not granted; ScreenCaptureKit unavailable");
            return None;
        }
        Some(Self {
            handle: Arc::new(Mutex::new(None)),
            ctx: None,
            width: 0,
            height: 0,
        })
    }
}

impl VideoSource for MacOsVideoSource {
    fn start(
        &mut self,
        fps: u32,
        bitrate_kbps: u32,
        tx: mpsc::Sender<EncodedFrame>,
    ) -> Result<(), String> {
        self.stop();
        let boxed = Box::new(CallbackCtx { tx, wait_key: AtomicBool::new(false) });
        let ctx_ptr = Box::into_raw(boxed);
        let mut w = 0u32;
        let mut h = 0u32;
        let handle = unsafe {
            noop_macos_capture_start(
                fps.clamp(5, 120),
                bitrate_kbps.clamp(250, 30_000),
                on_encoded_frame,
                ctx_ptr as *mut c_void,
                &mut w,
                &mut h,
            )
        };
        if handle.is_null() {
            unsafe { drop(Box::from_raw(ctx_ptr)) };
            return Err("failed to start ScreenCaptureKit + VideoToolbox session".into());
        }
        self.width = w;
        self.height = h;
        self.ctx = Some(ctx_ptr);
        if let Ok(mut g) = self.handle.lock() {
            *g = Some(SendHandle(handle));
        }
        Ok(())
    }

    fn force_keyframe(&self) {
        if let Ok(g) = self.handle.lock() {
            if let Some(ref h) = *g {
                unsafe { noop_macos_capture_force_keyframe(h.0) };
            }
        }
    }

    fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        if let Ok(g) = self.handle.lock() {
            if let Some(ref h) = *g {
                unsafe { noop_macos_capture_reconfigure(h.0, fps, bitrate_kbps) };
            }
        }
    }

    fn stop(&mut self) {
        let taken = self.handle.lock().ok().and_then(|mut g| g.take());
        if let Some(h) = taken {
            unsafe { noop_macos_capture_stop(h.0) };
        }
        if let Some(ctx_ptr) = self.ctx.take() {
            unsafe { drop(Box::from_raw(ctx_ptr)) };
        }
    }

    fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn name(&self) -> &'static str {
        "macos-screencapturekit-videotoolbox"
    }
}

impl Drop for MacOsVideoSource {
    fn drop(&mut self) {
        self.stop();
    }
}
