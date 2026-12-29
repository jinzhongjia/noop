// Remote control client protocol and signaling session tests.
import { expect, test } from "bun:test";
import {
  MOTION_FRAME_BYTES,
  MOTION_TYPE_ABS,
  MOTION_TYPE_REL,
  decodeMotionFrame,
  encodeMotionFrame,
  normalizeCoord,
} from "../app/screen-protocol";
import { ScreenSession, type ScreenPeerBridge, type ScreenSocket } from "../app/screen-client";
import { createNdjsonParser, envIceServers, mergeIceServers } from "../src/screen";

test("motion binary frame encodes/decodes exact 13-byte little-endian layout", () => {
  const bytes = encodeMotionFrame({
    type: MOTION_TYPE_ABS,
    x: 32768,
    y: 65535,
    dx: -15,
    dy: 42,
    ts_ms: 0x12345678,
  });
  expect(bytes.byteLength).toBe(MOTION_FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  expect(view.getUint8(0)).toBe(MOTION_TYPE_ABS);
  expect(view.getUint16(1, true)).toBe(32768);
  expect(view.getUint16(3, true)).toBe(65535);
  expect(view.getInt16(5, true)).toBe(-15);
  expect(view.getInt16(7, true)).toBe(42);
  expect(view.getUint32(9, true)).toBe(0x12345678);

  const decoded = decodeMotionFrame(bytes);
  expect(decoded).toEqual({
    type: MOTION_TYPE_ABS,
    x: 32768,
    y: 65535,
    dx: -15,
    dy: 42,
    ts_ms: 0x12345678,
  });
  expect(decodeMotionFrame(new Uint8Array(12))).toBeNull();
  expect(normalizeCoord(50, 100)).toBe(32768);
  expect(normalizeCoord(-10, 100)).toBe(0);
  expect(normalizeCoord(200, 100)).toBe(65535);
  expect(encodeMotionFrame({ type: MOTION_TYPE_REL, x: 0, y: 0, dx: 5, dy: -5, ts_ms: 1 }).byteLength).toBe(13);
});

test("ScreenSession drives ticket -> signaling -> peer bridge -> close", async () => {
  const sent: string[] = [];
  const ws: ScreenSocket = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    send: (d) => sent.push(d),
    close: () => { ws.readyState = 3; },
  };
  const peerEvents: unknown[] = [];
  const peer: ScreenPeerBridge = {
    setIceServers: (s) => peerEvents.push(["ice_servers", s]),
    handleOffer: (sdp) => peerEvents.push(["offer", sdp]),
    handleIce: (c, m, i) => peerEvents.push(["ice", c, m, i]),
    setQuality: (f, b) => peerEvents.push(["quality", f, b]),
    sendClipboard: (t) => peerEvents.push(["clipboard", t]),
    requestKeyframe: () => peerEvents.push(["keyframe"]),
    close: () => peerEvents.push(["close"]),
  };

  let openedUrl = "";
  const session = new ScreenSession({
    api: async () => ({
      ok: true,
      status: 200,
      data: {
        ticket: "T123",
        ice_servers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
      },
    }),
    wsBase: "https://hub.example",
    token: "sess",
    open: (url) => { openedUrl = url; return ws; },
    changed: () => {},
  });

  session.attachPeer(peer);
  expect(await session.start("box-1", "123456", { fps: 60, bitrateKbps: 6000 })).toBe(true);
  expect(openedUrl).toBe("wss://hub.example/api/screen?ticket=T123&token=sess");
  expect(session.state).toBe("connecting");

  ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  ws.onmessage!({ data: JSON.stringify({ type: "rtc.offer", sdp: "v=0\r\noffer" }) });
  ws.onmessage!({ data: JSON.stringify({ type: "rtc.ice", candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 }) });
  session.sendSignal({ type: "rtc.answer", sdp: "v=0\r\nanswer" });
  session.onPeerState("connected");
  expect(session.state).toBe("connected");

  session.setQuality(30, 2000);
  session.sendClipboard("hello");
  session.requestKeyframe();
  session.close();

  expect(session.state).toBe("closed");
  expect(JSON.parse(sent[0])).toEqual({ type: "rtc.answer", sdp: "v=0\r\nanswer" });
  expect(JSON.parse(sent[1])).toMatchObject({ type: "rtc.close" });
  expect(peerEvents).toContainEqual(["offer", "v=0\r\noffer"]);
  expect(peerEvents).toContainEqual(["quality", 30, 2000]);
  expect(peerEvents).toContainEqual(["clipboard", "hello"]);
  expect(peerEvents).toContainEqual(["keyframe"]);
  expect(peerEvents).toContainEqual(["close"]);
});

test("daemon NDJSON parser handles chunk boundaries and envIceServers builds TURN REST creds", () => {
  const out: Record<string, unknown>[] = [];
  const parser = createNdjsonParser((obj) => out.push(obj));
  const enc = new TextEncoder();
  parser.push(enc.encode('{"evt":"of'));
  parser.push(enc.encode('fer","sdp":"v=0"}\nnot-json\n{"evt":"state","state":"connected"}\n'));
  parser.flush();
  expect(out).toEqual([
    { evt: "offer", sdp: "v=0" },
    { evt: "state", state: "connected" },
  ]);

  const turn = envIceServers(
    { NOOP_TURN_URLS: "turn:t.example:3478", NOOP_TURN_SECRET: "sec", NOOP_TURN_TTL: "600" },
    1700000000,
  );
  expect(turn.length).toBe(1);
  expect(turn[0].username).toBe("1700000600:noop-host");
  expect(typeof turn[0].credential).toBe("string");

  const merged = mergeIceServers([{ urls: ["stun:stun.cloudflare.com:3478"] }], {
    NOOP_TURN_URLS: "turn:t.example:3478",
    NOOP_TURN_SECRET: "sec",
  });
  expect(merged.length).toBe(2);
});
