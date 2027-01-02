//! Linux input injection via `xdotool` / `ydotool` + `wl-copy`/`xclip` clipboard.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Mutex;

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

use super::keymap::{dom_to_evdev, dom_to_keysym, normalized_to_pixel, parse_geometry, parse_xrandr_current, wheel_steps};
use super::InputInjector;

const FALLBACK_GEOMETRY: (u32, u32) = (1920, 1080);

fn run_stdout(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

fn query_geometry(has_xdotool: bool) -> Option<(u32, u32)> {
    if has_xdotool {
        if let Some(g) = run_stdout("xdotool", &["getdisplaygeometry"]).and_then(|s| parse_geometry(&s)) {
            return Some(g);
        }
    }
    run_stdout("xrandr", &["--current"]).and_then(|s| parse_xrandr_current(&s))
}

/// `ydotool click` button id (without the 0x40 down / 0x80 up flag).
fn ydotool_button(b: MouseButton) -> u16 {
    match b {
        MouseButton::Left => 0x00,
        MouseButton::Right => 0x01,
        MouseButton::Middle => 0x02,
        MouseButton::Forward => 0x05,
        MouseButton::Back => 0x06,
    }
}

fn xdotool_button(b: MouseButton) -> &'static str {
    match b {
        MouseButton::Left => "1",
        MouseButton::Middle => "2",
        MouseButton::Right => "3",
        MouseButton::Back => "8",
        MouseButton::Forward => "9",
    }
}

const GEOMETRY_TTL: std::time::Duration = std::time::Duration::from_secs(5);

pub struct LinuxInputInjector {
    has_xdotool: bool,
    has_ydotool: bool,
    /// Last successful query and when it was made; refreshed after `GEOMETRY_TTL` so a resolution change is picked up.
    geometry: Mutex<Option<((u32, u32), std::time::Instant)>>,
    /// When the last failed geometry query happened (retry no more often than every 5 s).
    geometry_failed_at: Mutex<Option<std::time::Instant>>,
}

impl LinuxInputInjector {
    pub fn new() -> Self {
        let which = |cmd: &str| {
            Command::new("which")
                .arg(cmd)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        let has_xdotool = which("xdotool");
        let has_ydotool = which("ydotool");
        if !has_xdotool && !has_ydotool {
            tracing::warn!("neither xdotool nor ydotool found; remote input will be ignored");
        }
        Self { has_xdotool, has_ydotool, geometry: Mutex::new(None), geometry_failed_at: Mutex::new(None) }
    }

    /// Desktop size in pixels, cached for `GEOMETRY_TTL` after a successful query.
    fn geometry(&self) -> (u32, u32) {
        let mut g = self.geometry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((v, at)) = *g {
            if at.elapsed() < GEOMETRY_TTL {
                return v;
            }
        }
        {
            let failed = self.geometry_failed_at.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(t) = *failed {
                if t.elapsed() < std::time::Duration::from_secs(5) {
                    return FALLBACK_GEOMETRY;
                }
            }
        }
        match query_geometry(self.has_xdotool) {
            Some(v) => {
                *g = Some((v, std::time::Instant::now()));
                v
            }
            None => {
                tracing::warn!("could not query desktop geometry; assuming 1920x1080");
                *self.geometry_failed_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
                FALLBACK_GEOMETRY
            }
        }
    }

    fn run(cmd: &str, args: &[&str]) {
        let _ = Command::new(cmd).args(args).status();
    }
}

impl InputInjector for LinuxInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        if !self.has_xdotool && !self.has_ydotool {
            return;
        }
        let (w, h) = self.geometry();
        let sx = normalized_to_pixel(x, w).to_string();
        let sy = normalized_to_pixel(y, h).to_string();
        if self.has_xdotool {
            Self::run("xdotool", &["mousemove", &sx, &sy]);
        } else {
            Self::run("ydotool", &["mousemove", "-a", "-x", &sx, "-y", &sy]);
        }
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        let (sx, sy) = (dx.to_string(), dy.to_string());
        if self.has_xdotool {
            Self::run("xdotool", &["mousemove_relative", "--", &sx, &sy]);
        } else if self.has_ydotool {
            Self::run("ydotool", &["mousemove", "-x", &sx, "-y", &sy]);
        }
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        if let (Some(px), Some(py)) = (x, y) {
            self.mouse_move_abs(px, py);
        }
        if self.has_xdotool {
            let op = if action == KeyAction::Down { "mousedown" } else { "mouseup" };
            Self::run("xdotool", &[op, xdotool_button(button)]);
        } else if self.has_ydotool {
            let flag = if action == KeyAction::Down { 0x40 } else { 0x80 };
            let arg = format!("0x{:02X}", flag | ydotool_button(button));
            Self::run("ydotool", &["click", &arg]);
        }
    }

    fn mouse_wheel(&self, dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        let (nx, ny) = (wheel_steps(dx), wheel_steps(dy));
        if self.has_xdotool {
            // X11 buttons: 4 up, 5 down, 6 left, 7 right.
            if ny > 0 {
                let b = if dy > 0.0 { "5" } else { "4" };
                Self::run("xdotool", &["click", "--delay", "0", "--repeat", &ny.to_string(), b]);
            }
            if nx > 0 {
                let b = if dx > 0.0 { "7" } else { "6" };
                Self::run("xdotool", &["click", "--delay", "0", "--repeat", &nx.to_string(), b]);
            }
        } else if self.has_ydotool && (nx > 0 || ny > 0) {
            // ydotool wheel: positive y scrolls up, positive x scrolls right.
            let wy = if dy > 0.0 { -(ny as i32) } else { ny as i32 };
            let wx = if dx > 0.0 { nx as i32 } else { -(nx as i32) };
            Self::run("ydotool", &["mousemove", "--wheel", "-x", &wx.to_string(), "-y", &wy.to_string()]);
        }
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        key: Option<&str>,
        _modifiers: Option<&KeyModifiers>,
    ) {
        let down = action == KeyAction::Down;
        if self.has_xdotool {
            let Some(sym) = dom_to_keysym(code, key) else { return };
            Self::run("xdotool", &[if down { "keydown" } else { "keyup" }, &sym]);
        } else if self.has_ydotool {
            let Some(ev) = dom_to_evdev(code) else { return };
            Self::run("ydotool", &["key", &format!("{ev}:{}", if down { 1 } else { 0 })]);
        }
    }

    fn set_clipboard(&self, text: &str) {
        let cmd = if std::env::var("WAYLAND_DISPLAY").is_ok() {
            ("wl-copy", vec![])
        } else {
            ("xclip", vec!["-selection", "clipboard"])
        };
        if let Ok(mut child) = Command::new(cmd.0).args(cmd.1).stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
}
