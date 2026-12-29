//! InputInjector abstraction and platform implementations.

pub mod keymap;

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

    /// Release every key and mouse button this injector currently holds down.
    /// Call at session teardown so a dropped connection cannot leave a stuck modifier/button.
    fn release_all(&self) {}
}

/// Wraps an injector and records pressed keys/buttons so `release_all` can emit matching Up events.
pub struct TrackingInjector<T: InputInjector> {
    inner: T,
    held: Mutex<HeldInputs>,
}

#[derive(Default)]
struct HeldInputs {
    /// (DOM code, `key` value) in press order.
    keys: Vec<(String, Option<String>)>,
    buttons: Vec<MouseButton>,
}

impl<T: InputInjector> TrackingInjector<T> {
    pub fn new(inner: T) -> Self {
        Self { inner, held: Mutex::new(HeldInputs::default()) }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, HeldInputs> {
        self.held.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl<T: InputInjector> InputInjector for TrackingInjector<T> {
    fn mouse_move_abs(&self, x: u16, y: u16) {
        self.inner.mouse_move_abs(x, y);
    }

    fn mouse_move_rel(&self, dx: i16, dy: i16) {
        self.inner.mouse_move_rel(dx, dy);
    }

    fn mouse_button(&self, action: KeyAction, button: MouseButton, x: Option<u16>, y: Option<u16>) {
        {
            let mut h = self.held();
            h.buttons.retain(|b| *b != button);
            if action == KeyAction::Down {
                h.buttons.push(button);
            }
        }
        self.inner.mouse_button(action, button, x, y);
    }

    fn mouse_wheel(&self, dx: f64, dy: f64, x: Option<u16>, y: Option<u16>) {
        self.inner.mouse_wheel(dx, dy, x, y);
    }

    fn key_event(
        &self,
        action: KeyAction,
        code: &str,
        key: Option<&str>,
        modifiers: Option<&KeyModifiers>,
    ) {
        {
            let mut h = self.held();
            h.keys.retain(|(c, _)| c != code);
            if action == KeyAction::Down {
                h.keys.push((code.to_string(), key.map(str::to_string)));
            }
        }
        self.inner.key_event(action, code, key, modifiers);
    }

    fn set_clipboard(&self, text: &str) {
        self.inner.set_clipboard(text);
    }

    fn release_all(&self) {
        let (keys, buttons) = {
            let mut h = self.held();
            (std::mem::take(&mut h.keys), std::mem::take(&mut h.buttons))
        };
        for button in buttons.into_iter().rev() {
            self.inner.mouse_button(KeyAction::Up, button, None, None);
        }
        for (code, key) in keys.into_iter().rev() {
            self.inner.key_event(KeyAction::Up, &code, key.as_deref(), None);
        }
        self.inner.release_all();
    }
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
        return Box::new(TrackingInjector::new(MockInputInjector::new()));
    }
    #[cfg(target_os = "macos")]
    {
        return Box::new(TrackingInjector::new(macos::MacOsInputInjector::new()));
    }
    #[cfg(target_os = "windows")]
    {
        return Box::new(TrackingInjector::new(windows::WindowsInputInjector::new()));
    }
    #[cfg(target_os = "linux")]
    {
        return Box::new(TrackingInjector::new(linux::LinuxInputInjector::new()));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Box::new(TrackingInjector::new(MockInputInjector::new()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_all_emits_up_for_held_inputs() {
        let mock = MockInputInjector::new();
        let t = TrackingInjector::new(mock.clone());
        t.key_event(KeyAction::Down, "ControlLeft", None, None);
        t.key_event(KeyAction::Down, "KeyA", Some("a"), None);
        t.key_event(KeyAction::Up, "KeyA", Some("a"), None);
        t.mouse_button(KeyAction::Down, MouseButton::Left, None, None);
        t.release_all();
        let ev = mock.snapshot();
        assert_eq!(
            &ev[4..],
            &[
                RecordedInput::Button { action: KeyAction::Up, button: MouseButton::Left, x: None, y: None },
                RecordedInput::Key { action: KeyAction::Up, code: "ControlLeft".into() },
            ]
        );
        // Idempotent.
        t.release_all();
        assert_eq!(mock.snapshot().len(), 6);
    }
}
