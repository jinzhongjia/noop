//! InputInjector abstraction and platform implementations.

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "linux")]
pub mod linux;

#[cfg(target_os = "windows")]
pub mod windows;

use std::sync::{Arc, Mutex};

use crate::protocol::{KeyAction, KeyModifiers, MouseButton};

/// Injects normalized remote pointer, keyboard, scroll wheel, and clipboard events into the OS.
pub trait InputInjector: Send + Sync {
    /// Absolute pointer move where `x` and `y` are normalized to `0..=65535`.
    fn mouse_move_abs(&self, x: u16, y: u16);

    /// Relative pointer delta move.
    fn mouse_move_rel(&self, dx: i16, dy: i16);

    /// Mouse button press/release (optional normalized `0..=65535` position).
    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>);

    /// Scroll wheel delta (`dx`, `dy` in CSS pixel-like units).
    fn mouse_wheel(&self, dx: f64, dy: f64, x: Option<u16>, y: Option<u16>);

    /// Keyboard press/release identified by DOM `KeyboardEvent.code`.
    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        key: Option<&str>,
        modifiers: Option<&KeyModifiers>,
    );

    /// Write remote clipboard text to the host clipboard.
    fn set_clipboard(&self, text: &str);
}

#[derive(Debug, Clone, PartialEq)]
pub enum RecordedInput {
    MoveAbs { x: u16, y: u16 },
    MoveRel { dx: i16, dy: i16 },
    Button { action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16> },
    Wheel { dx: f64, dy: f64 },
    Key { action: KeyAction, code: String },
    Clipboard { text: String },
}

/// Recording injector used in `--source mock` mode and integration tests.
#[derive(Clone, Default)]
pub struct MockInputInjector {
    pub events: Arc<Mutex<Vec<RecordedInput>>>,
}

impl MockInputInjector {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(dead_code)]
    pub fn snapshot(&self) -> Vec<RecordedInput> {
        self.events.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl InputInjector for MockInputInjector {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::MoveAbs { x, y });
        }
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::MoveRel { dx, dy });
        }
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::Button { action, button, x, y });
        }
    }

    fn mouse_wheel(&self, dx: f64, dy: f64, _x: Option<u16>, _y: Option<u16>) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::Wheel { dx, dy });
        }
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        _key: Option<&str>,
        _modifiers: Option<&KeyModifiers>,
    ) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::Key { action, code: code.to_string() });
        }
    }

    fn set_clipboard(&self, text: &str) {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInput::Clipboard { text: text.to_string() });
        }
    }
}

pub fn create_input_injector(use_mock: bool) -> Box<dyn InputInjector> {
    if use_mock {
        return Box::new(MockInputInjector::new());
    }
    #[cfg(target_os = "macos")]
    {
        return Box::new(macos::MacOsInputInjector::new());
    }
    #[cfg(target_os = "windows")]
    {
        return Box::new(windows::WindowsInputInjector::new());
    }
    #[cfg(target_os = "linux")]
    {
        return Box::new(linux::LinuxInputInjector::new());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Box::new(MockInputInjector::new())
    }
}
