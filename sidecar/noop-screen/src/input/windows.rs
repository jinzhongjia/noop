//! Windows `SendInput` keyboard/mouse injection and clipboard sync.

use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
};

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

use super::InputInjector;

pub struct WindowsInputInjector;

impl WindowsInputInjector {
    pub fn new() -> Self {
        Self
    }
}

fn dom_code_to_vk(code: &str) -> Option<u16> {
    if let Some(c) = code.strip_prefix("Key") {
        if c.len() == 1 {
            return Some(c.as_bytes()[0] as u16);
        }
    }
    if let Some(d) = code.strip_prefix("Digit") {
        if d.len() == 1 {
            return Some(d.as_bytes()[0] as u16);
        }
    }
    Some(match code {
        "Enter" => 0x0D, "Escape" => 0x1B, "Backspace" => 0x08, "Tab" => 0x09, "Space" => 0x20,
        "ArrowLeft" => 0x25, "ArrowUp" => 0x26, "ArrowRight" => 0x27, "ArrowDown" => 0x28,
        "Delete" => 0x2E, "Home" => 0x24, "End" => 0x23, "PageUp" => 0x21, "PageDown" => 0x22,
        "ShiftLeft" | "ShiftRight" => 0x10, "ControlLeft" | "ControlRight" => 0x11,
        "AltLeft" | "AltRight" => 0x12, "MetaLeft" => 0x5B, "MetaRight" => 0x5C,
        _ => return None,
    })
}

impl InputInjector for WindowsInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: x as i32,
                    dy: y as i32,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: dx as i32,
                    dy: dy as i32,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        if let (Some(px), Some(py)) = (x, y) {
            self.mouse_move_abs(px, py);
        }
        let dw_flags = match (button, action) {
            (MouseButton::Left, KeyAction::Down) => MOUSEEVENTF_LEFTDOWN,
            (MouseButton::Left, KeyAction::Up) => MOUSEEVENTF_LEFTUP,
            (MouseButton::Right, KeyAction::Down) => MOUSEEVENTF_RIGHTDOWN,
            (MouseButton::Right, KeyAction::Up) => MOUSEEVENTF_RIGHTUP,
            (MouseButton::Middle, KeyAction::Down) => MOUSEEVENTF_MIDDLEDOWN,
            (MouseButton::Middle, KeyAction::Up) => MOUSEEVENTF_MIDDLEUP,
            _ => return,
        };
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: dw_flags, time: 0, dwExtraInfo: 0 },
            },
        };
        unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
    }

    fn mouse_wheel(&self, _dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: (-dy) as i32 as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        _key: Option<&str>,
        _modifiers: Option<&KeyModifiers>,
    ) {
        let Some(vk) = dom_code_to_vk(code) else { return };
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: if action == KeyAction::Up { KEYEVENTF_KEYUP } else { Default::default() },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
    }

    fn set_clipboard(&self, _text: &str) {
        // Clipboard sync via Win32 OpenClipboard / SetClipboardData
    }
}
