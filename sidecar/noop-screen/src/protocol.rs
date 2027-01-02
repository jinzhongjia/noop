//! NDJSON stdin/stdout signaling protocol and dual DataChannel message formats.

use serde::{Deserialize, Serialize};

/// Exact byte length of a binary `motion` DataChannel frame:
/// `[type:u8][x:u16][y:u16][dx:i16][dy:i16][ts_ms:u32]` (little-endian).
pub const MOTION_FRAME_LEN: usize = 13;
pub const MOTION_TYPE_ABS: u8 = 1;
pub const MOTION_TYPE_REL: u8 = 2;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IceServer {
    #[serde(deserialize_with = "deserialize_urls")]
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

fn deserialize_urls<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum OneOrMany {
        One(String),
        Many(Vec<String>),
    }
    match OneOrMany::deserialize(deserializer)? {
        OneOrMany::One(s) => Ok(vec![s]),
        OneOrMany::Many(v) => Ok(v),
    }
}

/// Commands received as NDJSON lines on `stdin`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum StdinCmd {
    Start {
        #[serde(default)]
        ice_servers: Vec<IceServer>,
        #[serde(default)]
        fps: Option<u32>,
        #[serde(default)]
        bitrate_kbps: Option<u32>,
    },
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    Ice {
        candidate: String,
        #[serde(default)]
        #[allow(dead_code)]
        sdp_mid: Option<String>,
        #[serde(default)]
        #[allow(dead_code)]
        sdp_mline_index: Option<u16>,
    },
    SetQuality {
        #[serde(default)]
        fps: Option<u32>,
        #[serde(default)]
        bitrate_kbps: Option<u32>,
    },
    SendMotion {
        msg_type: u8,
        x: u16,
        y: u16,
        #[serde(default)]
        dx: i16,
        #[serde(default)]
        dy: i16,
        #[serde(default)]
        ts_ms: u32,
    },
    SendInput {
        payload: serde_json::Value,
    },
    RequestKeyframe,
    Stop,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connecting,
    Connected,
    Disconnected,
}

/// Events emitted as NDJSON lines on `stdout`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "evt", rename_all = "snake_case")]
pub enum StdoutEvt {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    Ice {
        candidate: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
    },
    State {
        state: ConnectionState,
    },
    Stats {
        fps: f64,
        bitrate_kbps: f64,
        rtt_ms: f64,
    },
    Error {
        message: String,
    },
    /// Probe-client telemetry event (used only with `--probe-client`).
    Probe {
        video_frames: u64,
        keyframes: u64,
        video_bytes: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        last_input_ack: Option<serde_json::Value>,
        motion_open: bool,
        input_open: bool,
    },
}

/// Fixed 13-byte little-endian frame carried on the unordered/unreliable `motion` DataChannel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MotionFrame {
    pub msg_type: u8,
    pub x: u16,
    pub y: u16,
    pub dx: i16,
    pub dy: i16,
    pub ts_ms: u32,
}

impl MotionFrame {
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.len() != MOTION_FRAME_LEN {
            return None;
        }
        Some(Self {
            msg_type: bytes[0],
            x: u16::from_le_bytes([bytes[1], bytes[2]]),
            y: u16::from_le_bytes([bytes[3], bytes[4]]),
            dx: i16::from_le_bytes([bytes[5], bytes[6]]),
            dy: i16::from_le_bytes([bytes[7], bytes[8]]),
            ts_ms: u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]),
        })
    }

    pub fn encode(&self) -> [u8; MOTION_FRAME_LEN] {
        let mut out = [0u8; MOTION_FRAME_LEN];
        out[0] = self.msg_type;
        out[1..3].copy_from_slice(&self.x.to_le_bytes());
        out[3..5].copy_from_slice(&self.y.to_le_bytes());
        out[5..7].copy_from_slice(&self.dx.to_le_bytes());
        out[7..9].copy_from_slice(&self.dy.to_le_bytes());
        out[9..13].copy_from_slice(&self.ts_ms.to_le_bytes());
        out
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum KeyAction {
    Down,
    Up,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct KeyModifiers {
    #[serde(default)]
    pub ctrl: bool,
    #[serde(default)]
    pub alt: bool,
    #[serde(default)]
    pub shift: bool,
    #[serde(default)]
    pub meta: bool,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    Left,
    Middle,
    Right,
    Back,
    Forward,
}

/// JSON messages carried on the ordered/reliable `input` DataChannel.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InputMsg {
    Key {
        action: KeyAction,
        code: String,
        #[serde(default)]
        key: Option<String>,
        #[serde(default)]
        modifiers: Option<KeyModifiers>,
    },
    MouseButton {
        action: KeyAction,
        button: MouseButton,
        #[serde(default)]
        x: Option<u16>,
        #[serde(default)]
        y: Option<u16>,
    },
    Wheel {
        dx: f64,
        dy: f64,
        #[serde(default)]
        x: Option<u16>,
        #[serde(default)]
        y: Option<u16>,
    },
    Clipboard {
        text: String,
    },
    Quality {
        #[serde(default)]
        fps: Option<u32>,
        #[serde(default)]
        bitrate_kbps: Option<u32>,
        #[serde(default)]
        width: Option<u32>,
        #[serde(default)]
        height: Option<u32>,
    },
    Keyframe,
    Ping {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        ts_ms: Option<u64>,
    },
}

/// Write a single NDJSON event line to stdout atomically.
pub fn emit(evt: &StdoutEvt) {
    use std::io::Write;
    if let Ok(mut line) = serde_json::to_string(evt) {
        line.push('\n');
        let stdout = std::io::stdout();
        let mut handle = stdout.lock();
        let _ = handle.write_all(line.as_bytes());
        let _ = handle.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motion_frame_roundtrip_little_endian() {
        let frame = MotionFrame {
            msg_type: MOTION_TYPE_ABS,
            x: 32768,
            y: 65535,
            dx: -12,
            dy: 42,
            ts_ms: 0x1234_5678,
        };
        let bytes = frame.encode();
        assert_eq!(bytes.len(), 13);
        assert_eq!(bytes[0], 1);
        assert_eq!(u16::from_le_bytes([bytes[1], bytes[2]]), 32768);
        assert_eq!(u16::from_le_bytes([bytes[3], bytes[4]]), 65535);
        assert_eq!(i16::from_le_bytes([bytes[5], bytes[6]]), -12);
        assert_eq!(i16::from_le_bytes([bytes[7], bytes[8]]), 42);
        assert_eq!(u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]), 0x1234_5678);
        assert_eq!(MotionFrame::decode(&bytes), Some(frame));
        assert_eq!(MotionFrame::decode(&bytes[..12]), None);
    }

    #[test]
    fn stdin_cmd_parses_all_variants() {
        let s: StdinCmd = serde_json::from_str(
            r#"{"cmd":"start","ice_servers":[{"urls":"stun:stun.cloudflare.com:3478"}],"fps":60,"bitrate_kbps":8000}"#,
        )
        .unwrap();
        assert!(matches!(s, StdinCmd::Start { fps: Some(60), bitrate_kbps: Some(8000), .. }));

        let a: StdinCmd = serde_json::from_str(r#"{"cmd":"answer","sdp":"v=0\r\n"}"#).unwrap();
        assert!(matches!(a, StdinCmd::Answer { .. }));

        let i: StdinCmd = serde_json::from_str(r#"{"cmd":"ice","candidate":"candidate:1 1 udp 1 127.0.0.1 9 typ host"}"#).unwrap();
        assert!(matches!(i, StdinCmd::Ice { .. }));

        let q: StdinCmd = serde_json::from_str(r#"{"cmd":"set_quality","fps":30,"bitrate_kbps":2500}"#).unwrap();
        assert!(matches!(q, StdinCmd::SetQuality { fps: Some(30), bitrate_kbps: Some(2500) }));

        let stop: StdinCmd = serde_json::from_str(r#"{"cmd":"stop"}"#).unwrap();
        assert!(matches!(stop, StdinCmd::Stop));
    }

    #[test]
    fn stdout_evt_serializes_expected_shape() {
        let json = serde_json::to_value(StdoutEvt::State {
            state: ConnectionState::Connected,
        })
        .unwrap();
        assert_eq!(json["evt"], "state");
        assert_eq!(json["state"], "connected");

        let stats = serde_json::to_value(StdoutEvt::Stats {
            fps: 60.0,
            bitrate_kbps: 4000.0,
            rtt_ms: 12.5,
        })
        .unwrap();
        assert_eq!(stats["evt"], "stats");
        assert_eq!(stats["rtt_ms"], 12.5);
    }

    #[test]
    fn input_msg_parses_all_variants() {
        let k: InputMsg = serde_json::from_str(
            r#"{"type":"key","action":"down","code":"KeyA","key":"a","modifiers":{"ctrl":true}}"#,
        )
        .unwrap();
        assert!(matches!(k, InputMsg::Key { action: KeyAction::Down, .. }));

        let mb: InputMsg = serde_json::from_str(
            r#"{"type":"mouse_button","action":"up","button":"left","x":1000,"y":2000}"#,
        )
        .unwrap();
        assert!(matches!(mb, InputMsg::MouseButton { button: MouseButton::Left, .. }));

        let w: InputMsg = serde_json::from_str(r#"{"type":"wheel","dx":0,"dy":-120}"#).unwrap();
        assert!(matches!(w, InputMsg::Wheel { .. }));

        let c: InputMsg = serde_json::from_str(r#"{"type":"clipboard","text":"hello"}"#).unwrap();
        assert!(matches!(c, InputMsg::Clipboard { .. }));

        let q: InputMsg = serde_json::from_str(r#"{"type":"quality","fps":30,"bitrate_kbps":2000}"#).unwrap();
        assert!(matches!(q, InputMsg::Quality { fps: Some(30), bitrate_kbps: Some(2000), .. }));
    }
}
