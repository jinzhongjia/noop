//! Linux `/dev/uinput` virtual input injection with `xdotool`/`ydotool` + `wl-copy`/`xclip` fallback.

use std::io::Write;
use std::process::{Command, Stdio};

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

use super::InputInjector;

pub struct LinuxInputInjector {
    has_xdotool: bool,
    has_ydotool: bool,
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
        let has_uinput = std::path::Path::new("/dev/uinput").exists();
        if !has_uinput {
            tracing::warn!("/dev/uinput not present; using xdotool/ydotool fallback when available");
        }
        Self {
            has_xdotool: which("xdotool"),
            has_ydotool: which("ydotool"),
        }
    }
}

impl InputInjector for LinuxInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        if self.has_xdotool {
            let sx = (x as u32 * 1920) / 65535;
            let sy = (y as u32 * 1080) / 65535;
            let _ = Command::new("xdotool").args(["mousemove", &sx.to_string(), &sy.to_string()]).status();
        } else if self.has_ydotool {
            let _ = Command::new("ydotool").args(["mousemove", "-a", "-x", &x.to_string(), "-y", &y.to_string()]).status();
        }
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        if self.has_xdotool {
            let _ = Command::new("xdotool").args(["mousemove_relative", "--", &dx.to_string(), &dy.to_string()]).status();
        } else if self.has_ydotool {
            let _ = Command::new("ydotool").args(["mousemove", "-x", &dx.to_string(), "-y", &dy.to_string()]).status();
        }
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        if let (Some(px), Some(py)) = (x, y) {
            self.mouse_move_abs(px, py);
        }
        let b = match button {
            MouseButton::Left => "1",
            MouseButton::Middle => "2",
            MouseButton::Right => "3",
            MouseButton::Back => "8",
            MouseButton::Forward => "9",
        };
        if self.has_xdotool {
            let op = if action == KeyAction::Down { "mousedown" } else { "mouseup" };
            let _ = Command::new("xdotool").args([op, b]).status();
        }
    }

    fn mouse_wheel(&self, _dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        if self.has_xdotool && dy != 0.0 {
            let btn = if dy > 0.0 { "5" } else { "4" };
            let _ = Command::new("xdotool").args(["click", btn]).status();
        }
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        key: Option<&str>,
        _modifiers: Option<&KeyModifiers>,
    ) {
        if self.has_xdotool {
            let op = if action == KeyAction::Down { "keydown" } else { "keyup" };
            let sym = key.unwrap_or(code);
            let _ = Command::new("xdotool").args([op, sym]).status();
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
