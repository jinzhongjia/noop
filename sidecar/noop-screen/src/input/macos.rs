//! macOS CGEvent keyboard/mouse injection and pbcopy clipboard sync.

use std::io::Write;
use std::process::{Command, Stdio};

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

use super::InputInjector;

extern "C" {
    fn noop_macos_mouse_move_abs(x: u16, y: u16);
    fn noop_macos_mouse_move_rel(dx: i16, dy: i16);
    fn noop_macos_mouse_button(is_down: i32, button: i32, has_pos: i32, x: u16, y: u16);
    fn noop_macos_mouse_wheel(dx: f64, dy: f64);
    fn noop_macos_key_event(is_down: i32, keycode: u16, flags: u64);
}

const FLAG_SHIFT: u64 = 0x0002_0000;
const FLAG_CTRL: u64 = 0x0004_0000;
const FLAG_ALT: u64 = 0x0008_0000;
const FLAG_CMD: u64 = 0x0010_0000;

/// Map DOM `KeyboardEvent.code` to macOS virtual key code (`Carbon/HIToolbox kVK_*`).
fn dom_code_to_vk(code: &str) -> Option<u16> {
    Some(match code {
        "KeyA" => 0x00, "KeyS" => 0x01, "KeyD" => 0x02, "KeyF" => 0x03,
        "KeyH" => 0x04, "KeyG" => 0x05, "KeyZ" => 0x06, "KeyX" => 0x07,
        "KeyC" => 0x08, "KeyV" => 0x09, "KeyB" => 0x0B, "KeyQ" => 0x0C,
        "KeyW" => 0x0D, "KeyE" => 0x0E, "KeyR" => 0x0F, "KeyY" => 0x10,
        "KeyT" => 0x11, "Digit1" => 0x12, "Digit2" => 0x13, "Digit3" => 0x14,
        "Digit4" => 0x15, "Digit6" => 0x16, "Digit5" => 0x17, "Equal" => 0x18,
        "Digit9" => 0x19, "Digit7" => 0x1A, "Minus" => 0x1B, "Digit8" => 0x1C,
        "Digit0" => 0x1D, "BracketRight" => 0x1E, "KeyO" => 0x1F, "KeyU" => 0x20,
        "BracketLeft" => 0x21, "KeyI" => 0x22, "KeyP" => 0x23, "Enter" => 0x24,
        "KeyL" => 0x25, "KeyJ" => 0x26, "Quote" => 0x27, "KeyK" => 0x28,
        "Semicolon" => 0x29, "Backslash" => 0x2A, "Comma" => 0x2B, "Slash" => 0x2C,
        "KeyN" => 0x2D, "KeyM" => 0x2E, "Period" => 0x2F, "Tab" => 0x30,
        "Space" => 0x31, "Backquote" => 0x32, "Backspace" => 0x33, "Escape" => 0x35,
        "MetaRight" => 0x36, "MetaLeft" => 0x37, "ShiftLeft" => 0x38, "CapsLock" => 0x39,
        "AltLeft" => 0x3A, "ControlLeft" => 0x3B, "ShiftRight" => 0x3C,
        "AltRight" => 0x3D, "ControlRight" => 0x3E,
        "F1" => 0x7A, "F2" => 0x78, "F3" => 0x63, "F4" => 0x76, "F5" => 0x60,
        "F6" => 0x61, "F7" => 0x62, "F8" => 0x64, "F9" => 0x65, "F10" => 0x6D,
        "F11" => 0x67, "F12" => 0x6F,
        "Home" => 0x73, "PageUp" => 0x74, "Delete" => 0x75, "End" => 0x77,
        "PageDown" => 0x79, "ArrowLeft" => 0x7B, "ArrowRight" => 0x7C,
        "ArrowDown" => 0x7D, "ArrowUp" => 0x7E,
        _ => return None,
    })
}

pub struct MacOsInputInjector;

impl MacOsInputInjector {
    pub fn new() -> Self {
        Self
    }
}

impl InputInjector for MacOsInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        unsafe { noop_macos_mouse_move_abs(x, y) };
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        unsafe { noop_macos_mouse_move_rel(dx, dy) };
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        let btn = match button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            MouseButton::Back => 3,
            MouseButton::Forward => 4,
        };
        let (has_pos, px, py) = match (x, y) {
            (Some(px), Some(py)) => (1, px, py),
            _ => (0, 0, 0),
        };
        unsafe { noop_macos_mouse_button(if action == KeyAction::Down { 1 } else { 0 }, btn, has_pos, px, py) };
    }

    fn mouse_wheel(&self, dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        unsafe { noop_macos_mouse_wheel(dx, dy) };
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        _key: Option<&str>,
        modifiers: Option<&KeyModifiers>,
    ) {
        let Some(vk) = dom_code_to_vk(code) else {
            return;
        };
        let mut flags = 0u64;
        if let Some(m) = modifiers {
            if m.shift { flags |= FLAG_SHIFT; }
            if m.ctrl { flags |= FLAG_CTRL; }
            if m.alt { flags |= FLAG_ALT; }
            if m.meta { flags |= FLAG_CMD; }
        }
        unsafe { noop_macos_key_event(if action == KeyAction::Down { 1 } else { 0 }, vk, flags) };
    }

    fn set_clipboard(&self, text: &str) {
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
}
