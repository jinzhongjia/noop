//! Windows `SendInput` keyboard/mouse injection and clipboard sync.

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE};

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

use super::keymap::{dom_to_windows_vk, single_char_utf16};
use super::InputInjector;

const CF_UNICODETEXT: u32 = 13;
const XBUTTON1: u32 = 1;
const XBUTTON2: u32 = 2;

pub struct WindowsInputInjector;

impl WindowsInputInjector {
    pub fn new() -> Self {
        Self
    }
}

fn send(inputs: &[INPUT]) {
    if !inputs.is_empty() {
        unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    }
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT { dx, dy, mouseData: mouse_data, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    }
}

fn key_input(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    }
}

/// Write UTF-16 text to the clipboard. Cleans up the allocation on every failure path.
fn write_clipboard(text: &str) -> Result<(), String> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    let bytes = wide.len() * 2;
    unsafe {
        // A real owner window is required: EmptyClipboard with a NULL owner makes SetClipboardData fail.
        let owner = CreateWindowExW(
            WINDOW_EX_STYLE(0), w!("STATIC"), PCWSTR::null(), WINDOW_STYLE(0),
            0, 0, 0, 0, HWND_MESSAGE, None, None, None,
        )
        .map_err(|e| format!("CreateWindowExW: {e}"))?;
        let result = (|| {
            let mut opened = false;
            for _ in 0..10 {
                if OpenClipboard(owner).is_ok() {
                    opened = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            if !opened {
                return Err("OpenClipboard failed".to_string());
            }
            let r = (|| {
                EmptyClipboard().map_err(|e| format!("EmptyClipboard: {e}"))?;
                let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|e| format!("GlobalAlloc: {e}"))?;
                let ptr = GlobalLock(hmem) as *mut u16;
                if ptr.is_null() {
                    let _ = GlobalFree(hmem);
                    return Err("GlobalLock failed".to_string());
                }
                std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
                let _ = GlobalUnlock(hmem);
                // On success the system owns the memory; on failure we must free it.
                if let Err(e) = SetClipboardData(CF_UNICODETEXT, HANDLE(hmem.0)) {
                    let _ = GlobalFree(hmem);
                    return Err(format!("SetClipboardData: {e}"));
                }
                Ok(())
            })();
            let _ = CloseClipboard();
            r
        })();
        let _ = DestroyWindow(owner);
        result
    }
}

impl InputInjector for WindowsInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        send(&[mouse_input(x as i32, y as i32, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE)]);
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        send(&[mouse_input(dx as i32, dy as i32, 0, MOUSEEVENTF_MOVE)]);
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        if let (Some(px), Some(py)) = (x, y) {
            self.mouse_move_abs(px, py);
        }
        let down = action == KeyAction::Down;
        let (flags, data) = match button {
            MouseButton::Left => (if down { MOUSEEVENTF_LEFTDOWN } else { MOUSEEVENTF_LEFTUP }, 0),
            MouseButton::Right => (if down { MOUSEEVENTF_RIGHTDOWN } else { MOUSEEVENTF_RIGHTUP }, 0),
            MouseButton::Middle => (if down { MOUSEEVENTF_MIDDLEDOWN } else { MOUSEEVENTF_MIDDLEUP }, 0),
            MouseButton::Back => (if down { MOUSEEVENTF_XDOWN } else { MOUSEEVENTF_XUP }, XBUTTON1),
            MouseButton::Forward => (if down { MOUSEEVENTF_XDOWN } else { MOUSEEVENTF_XUP }, XBUTTON2),
        };
        send(&[mouse_input(0, 0, data, flags)]);
    }

    fn mouse_wheel(&self, dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        let mut inputs = Vec::new();
        let clamp = |v: f64| v.clamp(i32::MIN as f64, i32::MAX as f64) as i32 as u32;
        if dy.is_finite() && dy != 0.0 {
            inputs.push(mouse_input(0, 0, clamp(-dy), MOUSEEVENTF_WHEEL));
        }
        if dx.is_finite() && dx != 0.0 {
            inputs.push(mouse_input(0, 0, clamp(dx), MOUSEEVENTF_HWHEEL));
        }
        send(&inputs);
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        key: Option<&str>,
        _modifiers: Option<&KeyModifiers>,
    ) {
        let up = if action == KeyAction::Up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
        if let Some((vk, ext)) = dom_to_windows_vk(code) {
            let flags = if ext { up | KEYEVENTF_EXTENDEDKEY } else { up };
            send(&[key_input(vk, 0, flags)]);
        } else if let Some(units) = single_char_utf16(key) {
            let inputs: Vec<INPUT> =
                units.iter().map(|u| key_input(0, *u, up | KEYEVENTF_UNICODE)).collect();
            send(&inputs);
        }
    }

    fn set_clipboard(&self, text: &str) {
        if let Err(e) = write_clipboard(text) {
            tracing::warn!("clipboard write failed: {e}");
        }
    }
}
