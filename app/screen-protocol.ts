// Shared WebRTC remote control protocol types and binary codecs.
// Pure TypeScript with zero "nsh" imports so root `tsc --noEmit` and Bun tests import it directly.

/** Fixed length of a binary `motion` DataChannel frame (little-endian):
 *  `[type:u8][x:u16][y:u16][dx:i16][dy:i16][ts_ms:u32]` */
export const MOTION_FRAME_BYTES = 13;
export const MOTION_TYPE_ABS = 1;
export const MOTION_TYPE_REL = 2;

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface MotionFrame {
  type: typeof MOTION_TYPE_ABS | typeof MOTION_TYPE_REL | number;
  /** Normalized X coordinate in `0..65535`. */
  x: number;
  /** Normalized Y coordinate in `0..65535`. */
  y: number;
  /** Relative X delta (`i16`). */
  dx: number;
  /** Relative Y delta (`i16`). */
  dy: number;
  /** Monotonic timestamp in milliseconds (`u32`). */
  ts_ms: number;
}

export type KeyAction = "down" | "up";
export type MouseButtonName = "left" | "middle" | "right" | "back" | "forward";

export interface KeyModifiers {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

export type InputMessage =
  | { type: "key"; action: KeyAction; code: string; key?: string; modifiers?: KeyModifiers }
  | { type: "mouse_button"; action: KeyAction; button: MouseButtonName; x?: number; y?: number }
  | { type: "wheel"; dx: number; dy: number; x?: number; y?: number }
  | { type: "clipboard"; text: string }
  | { type: "quality"; fps?: number; bitrate_kbps?: number; width?: number; height?: number }
  | { type: "keyframe" }
  | { type: "ping"; id?: string; ts_ms?: number };

export type SignalingMessage =
  | { type: "rtc.offer"; sdp: string }
  | { type: "rtc.answer"; sdp: string }
  | { type: "rtc.ice"; candidate: string; sdpMid?: string; sdpMLineIndex?: number }
  | { type: "rtc.close"; reason?: string };

export interface ScreenStats {
  fps: number;
  bitrateKbps: number;
  rttMs: number;
  width?: number;
  height?: number;
  iceType?: "p2p" | "turn" | "unknown";
}

const clampU16 = (v: number): number => Math.max(0, Math.min(65535, Math.round(Number.isFinite(v) ? v : 0)));
const clampI16 = (v: number): number => Math.max(-32768, Math.min(32767, Math.round(Number.isFinite(v) ? v : 0)));

/** Normalize a coordinate within `[0, size]` onto the `0..65535` integer range. */
export function normalizeCoord(pos: number, size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  return clampU16((pos / size) * 65535);
}

/** Encode a `MotionFrame` as a 13-byte little-endian `Uint8Array`. */
export function encodeMotionFrame(frame: MotionFrame): Uint8Array {
  const buf = new ArrayBuffer(MOTION_FRAME_BYTES);
  const view = new DataView(buf);
  view.setUint8(0, frame.type & 0xff);
  view.setUint16(1, clampU16(frame.x), true);
  view.setUint16(3, clampU16(frame.y), true);
  view.setInt16(5, clampI16(frame.dx), true);
  view.setInt16(7, clampI16(frame.dy), true);
  view.setUint32(9, (Math.floor(frame.ts_ms) >>> 0), true);
  return new Uint8Array(buf);
}

/** Decode a 13-byte little-endian `ArrayBuffer` or `Uint8Array` into a `MotionFrame`. */
export function decodeMotionFrame(input: ArrayBuffer | Uint8Array): MotionFrame | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength !== MOTION_FRAME_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    type: view.getUint8(0),
    x: view.getUint16(1, true),
    y: view.getUint16(3, true),
    dx: view.getInt16(5, true),
    dy: view.getInt16(7, true),
    ts_ms: view.getUint32(9, true),
  };
}
