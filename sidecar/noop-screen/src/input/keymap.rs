//! Pure, host-independent key/coordinate mapping tables shared by platform injectors.
#![allow(dead_code)]

/// Convert a normalized `0..=65535` coordinate to a pixel in `0..extent`.
pub fn normalized_to_pixel(v: u16, extent: u32) -> i32 {
    let max = extent.saturating_sub(1) as u64;
    ((v as u64 * max + 32767) / 65535) as i32
}

/// Parse `xdotool getdisplaygeometry` output (`"2560 1440"`).
pub fn parse_geometry(s: &str) -> Option<(u32, u32)> {
    let mut it = s.split_whitespace();
    let w: u32 = it.next()?.parse().ok()?;
    let h: u32 = it.next()?.parse().ok()?;
    (w > 0 && h > 0).then_some((w, h))
}

/// Parse `xrandr --current` output (`"Screen 0: ... current 2560 x 1440, ..."`).
pub fn parse_xrandr_current(s: &str) -> Option<(u32, u32)> {
    let idx = s.find("current ")?;
    let rest = &s[idx + "current ".len()..];
    let rest = rest.split(',').next()?;
    let mut it = rest.split('x');
    let w: u32 = it.next()?.trim().parse().ok()?;
    let h: u32 = it.next()?.trim().parse().ok()?;
    (w > 0 && h > 0).then_some((w, h))
}

/// Number of wheel clicks for a pixel-like delta (0 when no scroll).
pub fn wheel_steps(delta: f64) -> u32 {
    if !delta.is_finite() || delta == 0.0 {
        return 0;
    }
    ((delta.abs() / 40.0).round() as u32).clamp(1, 10)
}

/// (X11 keysym, Linux evdev keycode) for a DOM `KeyboardEvent.code`.
fn key_entry(code: &str) -> Option<(String, u16)> {
    const LETTER_EV: [u16; 26] = [
        30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
    ];
    if let Some(c) = code.strip_prefix("Key") {
        if let [b @ b'A'..=b'Z'] = c.as_bytes() {
            return Some((((*b) as char).to_ascii_lowercase().to_string(), LETTER_EV[(b - b'A') as usize]));
        }
    }
    if let Some(d) = code.strip_prefix("Digit") {
        if let [b @ b'0'..=b'9'] = d.as_bytes() {
            let ev = if *b == b'0' { 11 } else { (b - b'1') as u16 + 2 };
            return Some(((*b as char).to_string(), ev));
        }
    }
    if let Some(n) = code.strip_prefix('F') {
        if let Ok(n) = n.parse::<u16>() {
            let ev = match n {
                1..=10 => 58 + n,
                11 => 87,
                12 => 88,
                13..=24 => 183 + (n - 13),
                _ => return None,
            };
            return Some((format!("F{n}"), ev));
        }
    }
    if let Some(n) = code.strip_prefix("Numpad") {
        if let [b @ b'0'..=b'9'] = n.as_bytes() {
            const NUM_EV: [u16; 10] = [82, 79, 80, 81, 75, 76, 77, 71, 72, 73];
            return Some((format!("KP_{}", *b as char), NUM_EV[(b - b'0') as usize]));
        }
    }
    let (sym, ev) = match code {
        "Escape" => ("Escape", 1),
        "Minus" => ("minus", 12),
        "Equal" => ("equal", 13),
        "Backspace" => ("BackSpace", 14),
        "Tab" => ("Tab", 15),
        "BracketLeft" => ("bracketleft", 26),
        "BracketRight" => ("bracketright", 27),
        "Enter" => ("Return", 28),
        "ControlLeft" => ("Control_L", 29),
        "Semicolon" => ("semicolon", 39),
        "Quote" => ("apostrophe", 40),
        "Backquote" => ("grave", 41),
        "ShiftLeft" => ("Shift_L", 42),
        "Backslash" => ("backslash", 43),
        "Comma" => ("comma", 51),
        "Period" => ("period", 52),
        "Slash" => ("slash", 53),
        "ShiftRight" => ("Shift_R", 54),
        "NumpadMultiply" => ("KP_Multiply", 55),
        "AltLeft" => ("Alt_L", 56),
        "Space" => ("space", 57),
        "CapsLock" => ("Caps_Lock", 58),
        "NumLock" => ("Num_Lock", 69),
        "ScrollLock" => ("Scroll_Lock", 70),
        "NumpadSubtract" => ("KP_Subtract", 74),
        "NumpadAdd" => ("KP_Add", 78),
        "NumpadDecimal" => ("KP_Decimal", 83),
        "IntlBackslash" => ("less", 86),
        "NumpadEnter" => ("KP_Enter", 96),
        "ControlRight" => ("Control_R", 97),
        "NumpadDivide" => ("KP_Divide", 98),
        "PrintScreen" => ("Print", 99),
        "AltRight" => ("Alt_R", 100),
        "Pause" => ("Pause", 119),
        "Home" => ("Home", 102),
        "ArrowUp" => ("Up", 103),
        "PageUp" => ("Prior", 104),
        "ArrowLeft" => ("Left", 105),
        "ArrowRight" => ("Right", 106),
        "End" => ("End", 107),
        "ArrowDown" => ("Down", 108),
        "PageDown" => ("Next", 109),
        "Insert" => ("Insert", 110),
        "Delete" => ("Delete", 111),
        "MetaLeft" => ("Super_L", 125),
        "MetaRight" => ("Super_R", 126),
        "ContextMenu" => ("Menu", 127),
        _ => return None,
    };
    Some((sym.to_string(), ev))
}

/// X11 keysym name for a single printable character.
fn char_keysym(c: char) -> Option<String> {
    if c.is_ascii_alphanumeric() {
        return Some(c.to_string());
    }
    let name = match c {
        ' ' => "space", '!' => "exclam", '"' => "quotedbl", '#' => "numbersign",
        '$' => "dollar", '%' => "percent", '&' => "ampersand", '\'' => "apostrophe",
        '(' => "parenleft", ')' => "parenright", '*' => "asterisk", '+' => "plus",
        ',' => "comma", '-' => "minus", '.' => "period", '/' => "slash",
        ':' => "colon", ';' => "semicolon", '<' => "less", '=' => "equal",
        '>' => "greater", '?' => "question", '@' => "at", '[' => "bracketleft",
        '\\' => "backslash", ']' => "bracketright", '^' => "asciicircum",
        '_' => "underscore", '`' => "grave", '{' => "braceleft", '|' => "bar",
        '}' => "braceright", '~' => "asciitilde",
        _ => return None,
    };
    Some(name.to_string())
}

/// Resolve the X11 keysym to send for a DOM `code` / `key` pair.
pub fn dom_to_keysym(code: &str, key: Option<&str>) -> Option<String> {
    if let Some((sym, _)) = key_entry(code) {
        return Some(sym);
    }
    let key = key?;
    let mut chars = key.chars();
    let c = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    char_keysym(c).or_else(|| (!c.is_control()).then(|| format!("U{:04X}", c as u32)))
}

/// Linux evdev keycode for a DOM `code` (used by `ydotool key`).
pub fn dom_to_evdev(code: &str) -> Option<u16> {
    key_entry(code).map(|(_, ev)| ev)
}


/// Windows virtual-key code and whether it needs `KEYEVENTF_EXTENDEDKEY`.
pub fn dom_to_windows_vk(code: &str) -> Option<(u16, bool)> {
    if let Some(c) = code.strip_prefix("Key") {
        if let [b @ b'A'..=b'Z'] = c.as_bytes() {
            return Some((*b as u16, false));
        }
    }
    if let Some(d) = code.strip_prefix("Digit") {
        if let [b @ b'0'..=b'9'] = d.as_bytes() {
            return Some((*b as u16, false));
        }
    }
    if let Some(n) = code.strip_prefix('F') {
        if let Ok(n @ 1..=24) = n.parse::<u16>() {
            return Some((0x70 + n - 1, false));
        }
    }
    if let Some(n) = code.strip_prefix("Numpad") {
        if let [b @ b'0'..=b'9'] = n.as_bytes() {
            return Some((0x60 + (b - b'0') as u16, false));
        }
    }
    Some(match code {
        "Enter" => (0x0D, false),
        "NumpadEnter" => (0x0D, true),
        "Escape" => (0x1B, false),
        "Backspace" => (0x08, false),
        "Tab" => (0x09, false),
        "Space" => (0x20, false),
        "ArrowLeft" => (0x25, true),
        "ArrowUp" => (0x26, true),
        "ArrowRight" => (0x27, true),
        "ArrowDown" => (0x28, true),
        "Insert" => (0x2D, true),
        "Delete" => (0x2E, true),
        "Home" => (0x24, true),
        "End" => (0x23, true),
        "PageUp" => (0x21, true),
        "PageDown" => (0x22, true),
        "ShiftLeft" => (0xA0, false),
        "ShiftRight" => (0xA1, false),
        "ControlLeft" => (0xA2, false),
        "ControlRight" => (0xA3, true),
        "AltLeft" => (0xA4, false),
        "AltRight" => (0xA5, true),
        "MetaLeft" => (0x5B, true),
        "MetaRight" => (0x5C, true),
        "ContextMenu" => (0x5D, true),
        "CapsLock" => (0x14, false),
        "NumLock" => (0x90, true),
        "ScrollLock" => (0x91, false),
        "PrintScreen" => (0x2C, true),
        "Pause" => (0x13, false),
        "Semicolon" => (0xBA, false),
        "Equal" => (0xBB, false),
        "Comma" => (0xBC, false),
        "Minus" => (0xBD, false),
        "Period" => (0xBE, false),
        "Slash" => (0xBF, false),
        "Backquote" => (0xC0, false),
        "BracketLeft" => (0xDB, false),
        "Backslash" => (0xDC, false),
        "BracketRight" => (0xDD, false),
        "Quote" => (0xDE, false),
        "IntlBackslash" => (0xE2, false),
        "NumpadMultiply" => (0x6A, false),
        "NumpadAdd" => (0x6B, false),
        "NumpadSubtract" => (0x6D, false),
        "NumpadDecimal" => (0x6E, false),
        "NumpadDivide" => (0x6F, true),
        _ => return None,
    })
}

/// UTF-16 code units for a `key` value that is exactly one printable character
/// (used as a `KEYEVENTF_UNICODE` fallback when the DOM code has no virtual key).
pub fn single_char_utf16(key: Option<&str>) -> Option<Vec<u16>> {
    let mut it = key?.chars();
    let c = it.next()?;
    if it.next().is_some() || c.is_control() {
        return None;
    }
    let mut buf = [0u16; 2];
    Some(c.encode_utf16(&mut buf).to_vec())
}

#[cfg(test)]
mod linux_tests {
    use super::*;

    #[test]
    fn coords_scale_to_geometry() {
        assert_eq!(normalized_to_pixel(0, 2560), 0);
        assert_eq!(normalized_to_pixel(65535, 2560), 2559);
        assert_eq!(normalized_to_pixel(32768, 2560), 1280);
        assert_eq!(normalized_to_pixel(32768, 1440), 720);
    }

    #[test]
    fn parses_geometry() {
        assert_eq!(parse_geometry("2560 1440\n"), Some((2560, 1440)));
        assert_eq!(parse_geometry("x"), None);
        let x = "Screen 0: minimum 320 x 200, current 3840 x 2160, maximum 16384 x 16384\n";
        assert_eq!(parse_xrandr_current(x), Some((3840, 2160)));
    }

    #[test]
    fn keysyms() {
        assert_eq!(dom_to_keysym("ArrowLeft", Some("ArrowLeft")).as_deref(), Some("Left"));
        assert_eq!(dom_to_keysym("KeyA", Some("A")).as_deref(), Some("a"));
        assert_eq!(dom_to_keysym("Digit1", None).as_deref(), Some("1"));
        assert_eq!(dom_to_keysym("Enter", None).as_deref(), Some("Return"));
        assert_eq!(dom_to_keysym("MetaLeft", None).as_deref(), Some("Super_L"));
        assert_eq!(dom_to_keysym("F12", None).as_deref(), Some("F12"));
        assert_eq!(dom_to_keysym("Period", Some(".")).as_deref(), Some("period"));
        assert_eq!(dom_to_keysym("Unknown", Some("!")).as_deref(), Some("exclam"));
        assert_eq!(dom_to_keysym("Unknown", Some("Dead")), None);
    }

    #[test]
    fn evdev_codes() {
        assert_eq!(dom_to_evdev("KeyA"), Some(30));
        assert_eq!(dom_to_evdev("KeyZ"), Some(44));
        assert_eq!(dom_to_evdev("Digit0"), Some(11));
        assert_eq!(dom_to_evdev("F1"), Some(59));
        assert_eq!(dom_to_evdev("F11"), Some(87));
        assert_eq!(dom_to_evdev("ArrowLeft"), Some(105));
        assert_eq!(dom_to_evdev("Numpad0"), Some(82));
        assert_eq!(dom_to_evdev("Nope"), None);
    }

    #[test]
    fn wheel_step_counts() {
        assert_eq!(wheel_steps(0.0), 0);
        assert_eq!(wheel_steps(f64::NAN), 0);
        assert_eq!(wheel_steps(1.0), 1);
        assert_eq!(wheel_steps(-120.0), 3);
        assert_eq!(wheel_steps(10_000.0), 10);
    }
}

#[cfg(test)]
mod windows_tests {
    use super::*;

    #[test]
    fn windows_vk() {
        assert_eq!(dom_to_windows_vk("KeyA"), Some((0x41, false)));
        assert_eq!(dom_to_windows_vk("Digit5"), Some((0x35, false)));
        assert_eq!(dom_to_windows_vk("Period"), Some((0xBE, false)));
        assert_eq!(dom_to_windows_vk("Slash"), Some((0xBF, false)));
        assert_eq!(dom_to_windows_vk("F1"), Some((0x70, false)));
        assert_eq!(dom_to_windows_vk("F24"), Some((0x87, false)));
        assert_eq!(dom_to_windows_vk("F25"), None);
        assert_eq!(dom_to_windows_vk("CapsLock"), Some((0x14, false)));
        assert_eq!(dom_to_windows_vk("Numpad7"), Some((0x67, false)));
        assert_eq!(dom_to_windows_vk("ArrowLeft"), Some((0x25, true)));
        assert_eq!(dom_to_windows_vk("Bogus"), None);
    }

    #[test]
    fn unicode_fallback() {
        assert_eq!(single_char_utf16(Some("a")), Some(vec![0x61]));
        assert_eq!(single_char_utf16(Some("\u{1F600}")).map(|v| v.len()), Some(2));
        assert_eq!(single_char_utf16(Some("Enter")), None);
        assert_eq!(single_char_utf16(Some("\n")), None);
        assert_eq!(single_char_utf16(None), None);
    }
}
