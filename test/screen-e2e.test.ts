// End-to-end WebRTC remote control loopback test:
//   cloud/src/screen.ts (strict signaling-only relay over Bun.serve)
//   <-> src/screen.ts (startScreenHost spawning real `noop-screen --source mock`)
//   <-> app/screen-client.ts (ScreenSession driving real `noop-screen --probe-client`)
//
// Proves: real WebRTC P2P ICE/DTLS/SCTP/SRTP handshake, real H.264 Annex-B video streaming,
// PLI keyframe recovery, 13-byte binary `motion` DC, JSON `input` DC + pong ack, and clean
// sidecar process teardown on close.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  ScreenTickets,
  closeScreenPeers,
  forwardScreen,
  screenHostSockets,
  screenSessionTag,
  type Sock,
  type Sockets,
} from "../cloud/src/screen";
import { startScreenHost, createNdjsonParser, type ScreenStop } from "../src/screen";
import { ScreenSession, type ScreenSocket } from "../app/screen-client";
import { MOTION_TYPE_ABS } from "../app/screen-protocol";

const SIDECAR_BIN = join(import.meta.dir, "..", "sidecar", "noop-screen", "target", "release", process.platform === "win32" ? "noop-screen.exe" : "noop-screen");

let server: ReturnType<typeof Bun.serve> | null = null;
let stopHost: ScreenStop | null = null;

afterEach(() => {
  stopHost?.();
  stopHost = null;
  server?.stop(true);
  server = null;
});

test.skipIf(!existsSync(SIDECAR_BIN))("full E2E WebRTC remote control: signaling -> H.264 video -> motion/input DCs -> clean teardown", async () => {
  const tagsMap = new Map<Sock, string[]>();
  const hostMap = new Map<Sock, string>();
  const tickets = new ScreenTickets();
  const sockets: Sockets = {
    byTag: (tag) => [...tagsMap.entries()].filter(([, ts]) => ts.includes(tag)).map(([w]) => w),
    tagsOf: (w) => tagsMap.get(w) ?? [],
  };

  let binaryRelayRejected = 0;

  server = Bun.serve<{ role: "host" | "owner" | "pipe"; id?: string; host?: string; ticket?: string }>({
    port: 0,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/api/screen/ticket" && req.method === "POST") {
        const ticket = tickets.issue("sess-1", "box-1", "test", { fps: 30, bitrate_kbps: 2000 }, []);
        return Response.json({ ticket, ice_servers: [] });
      }
      if (u.pathname === "/api/screen/host") {
        const host = req.headers.get("x-noop-host") ?? "box-1";
        return srv.upgrade(req, { data: { role: "host", host } }) ? undefined : new Response("no", { status: 400 });
      }
      if (u.pathname === "/api/screen") {
        const ticket = u.searchParams.get("ticket") ?? "";
        const redeemed = tickets.redeem(ticket, "sess-1");
        if (!redeemed) return new Response("bad ticket", { status: 403 });
        const id = "ab".repeat(16);
        return srv.upgrade(req, { data: { role: "owner", id, host: redeemed.host } }) ? undefined : new Response("no", { status: 400 });
      }
      if (u.pathname === "/api/screen/pipe") {
        const id = u.searchParams.get("id") ?? "";
        const host = req.headers.get("x-noop-host") ?? "box-1";
        return srv.upgrade(req, { data: { role: "pipe", id, host } }) ? undefined : new Response("no", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws: any) {
        if (ws.data.role === "host") {
          tagsMap.set(ws, ["screenhost", `sh:${ws.data.host}`]);
          hostMap.set(ws, ws.data.host);
        } else if (ws.data.role === "owner") {
          tagsMap.set(ws, ["so", screenSessionTag(ws.data.id)]);
          hostMap.set(ws, ws.data.host);
          const hostWs = screenHostSockets(sockets, ws.data.host)[0];
          hostWs?.send(JSON.stringify({ type: "open", id: ws.data.id, ice_servers: [], fps: 30, bitrate_kbps: 2000 }));
        } else if (ws.data.role === "pipe") {
          const tag = screenSessionTag(ws.data.id);
          tagsMap.set(ws, ["sp", tag]);
          const owner = sockets.byTag(tag).find((w) => sockets.tagsOf(w).includes("so"));
          owner?.send(JSON.stringify({ type: "ready" }));
        }
      },
      message(ws: any, msg: any) {
        if (msg === "ping") { ws.send("pong"); return; }
        if (ws.data.role === "owner" || ws.data.role === "pipe") {
          const payload = typeof msg === "string" ? msg : new Uint8Array(msg).buffer;
          const ok = forwardScreen(sockets, ws, payload);
          if (!ok) {
            binaryRelayRejected++;
            ws.close(1009, "signaling only");
          }
        }
      },
      close(ws: any) {
        if (ws.data.role === "owner" || ws.data.role === "pipe") {
          closeScreenPeers(sockets, ws, "closed");
        }
        tagsMap.delete(ws);
        hostMap.delete(ws);
      },
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;

  // Track spawned server sidecar PID to verify clean exit (no orphan process).
  let serverSidecarPid = 0;
  let serverSidecarExited = false;
  const origSpawn = (await import("../src/screen")).spawnSidecar;

  stopHost = startScreenHost(
    { cloud: { url: baseUrl }, server: { token: "machine-key" }, screen: { enabled: true, source: "mock-ondemand" } },
    "box-1",
    {
      bin: SIDECAR_BIN,
      source: "mock-ondemand",
      spawn: (opts) => {
        const handle = origSpawn({
          ...opts,
          onExit: (code) => {
            serverSidecarExited = true;
            opts.onExit(code);
          },
        });
        serverSidecarPid = handle.pid;
        return handle;
      },
    },
  );
  expect(stopHost).not.toBeNull();

  // Wait for host control socket registration.
  const waitUntil = async (fn: () => boolean, ms = 12_000, label = "condition") => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${label}`);
      await Bun.sleep(25);
    }
  };
  await waitUntil(() => screenHostSockets(sockets, "box-1").length === 1, 5000, "host socket");

  // Spawn real str0m probe client process.
  const probeProc = Bun.spawn([SIDECAR_BIN, "--probe-client"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const sendProbe = (cmd: Record<string, unknown>) => {
    probeProc.stdin.write(JSON.stringify(cmd) + "\n");
    void probeProc.stdin.flush?.();
  };

  let videoFrames = 0;
  let keyframes = 0;
  let keyframesAtRequest = -1;
  let videoBytes = 0;
  let motionOpen = false;
  let inputOpen = false;
  let gotPong = false;
  let sentControls = false;
  let sentKeyframeReq = false;

  const session = new ScreenSession({
    api: async (_m, p, b) => {
      const r = await fetch(`${baseUrl}${p}`, { method: "POST", body: JSON.stringify(b) });
      return { ok: r.ok, status: r.status, data: (await r.json()) as Record<string, unknown> };
    },
    wsBase: baseUrl,
    token: "sess-1",
    open: (url) => new WebSocket(url) as unknown as ScreenSocket,
    changed: () => {},
  });

  session.attachPeer({
    setIceServers: () => {},
    handleOffer: (sdp) => sendProbe({ cmd: "offer", sdp }),
    handleIce: (candidate, sdpMid, sdpMLineIndex) =>
      sendProbe({ cmd: "ice", candidate, sdp_mid: sdpMid, sdp_mline_index: sdpMLineIndex }),
    setQuality: (fps, bitrate_kbps) => sendProbe({ cmd: "send_input", payload: { type: "quality", fps, bitrate_kbps } }),
    sendClipboard: (text) => sendProbe({ cmd: "send_input", payload: { type: "clipboard", text } }),
    requestKeyframe: () => sendProbe({ cmd: "request_keyframe" }),
    close: () => {
      try {
        probeProc.stdin.write('{"cmd":"stop"}\n');
        void probeProc.stdin.flush?.();
      } catch {}
    },
  });

  const parser = createNdjsonParser((obj) => {
    if (obj.evt === "answer" && typeof obj.sdp === "string") {
      session.sendSignal({ type: "rtc.answer", sdp: obj.sdp });
    } else if (obj.evt === "ice" && typeof obj.candidate === "string") {
      session.sendSignal({
        type: "rtc.ice",
        candidate: obj.candidate,
        sdpMid: typeof obj.sdp_mid === "string" ? obj.sdp_mid : undefined,
        sdpMLineIndex: typeof obj.sdp_mline_index === "number" ? obj.sdp_mline_index : undefined,
      });
    } else if (obj.evt === "state" && (obj.state === "connected" || obj.state === "connecting" || obj.state === "disconnected")) {
      session.onPeerState(obj.state);
    } else if (obj.evt === "probe") {
      videoFrames = Number(obj.video_frames) || 0;
      keyframes = Number(obj.keyframes) || 0;
      videoBytes = Number(obj.video_bytes) || 0;
      motionOpen = obj.motion_open === true;
      inputOpen = obj.input_open === true;
      if (obj.last_input_ack && (obj.last_input_ack as any).type === "pong") {
        gotPong = true;
      }
      if (motionOpen && inputOpen && !sentControls) {
        sentControls = true;
        sendProbe({ cmd: "send_motion", msg_type: MOTION_TYPE_ABS, x: 32768, y: 16384, dx: 5, dy: -2, ts_ms: 123 });
        sendProbe({ cmd: "send_input", payload: { type: "mouse_button", action: "down", button: "left", x: 32768, y: 16384 } });
        sendProbe({ cmd: "send_input", payload: { type: "key", action: "down", code: "Enter" } });
        sendProbe({ cmd: "send_input", payload: { type: "wheel", dx: 0, dy: -60 } });
        sendProbe({ cmd: "send_input", payload: { type: "clipboard", text: "e2e-clip" } });
        sendProbe({ cmd: "send_input", payload: { type: "ping", id: "e2e", ts_ms: 42 } });
      }
      if (videoFrames >= 2 && !sentKeyframeReq) {
        sentKeyframeReq = true;
        keyframesAtRequest = keyframes;
        session.requestKeyframe();
      }
    }
  });

  const readTask = (async () => {
    const reader = probeProc.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) parser.push(value);
    }
    parser.flush();
  })();

  expect(await session.start("box-1", "", { fps: 30, bitrateKbps: 2000 })).toBe(true);

  await waitUntil(
    () => videoFrames >= 4 && keyframesAtRequest >= 0 && keyframes > keyframesAtRequest && motionOpen && inputOpen && gotPong,
    15_000,
    `video+dc loopback (frames=${videoFrames}, kf=${keyframes}, kfAtReq=${keyframesAtRequest}, motion=${motionOpen}, input=${inputOpen}, pong=${gotPong})`,
  );

  expect(videoBytes).toBeGreaterThan(1000);
  expect(binaryRelayRejected).toBe(0);
  expect(serverSidecarPid).toBeGreaterThan(0);

  // Disconnect owner session and verify sidecar is cleanly terminated.
  session.close();
  await waitUntil(() => serverSidecarExited, 5000, "sidecar exit after disconnect");
  await probeProc.exited;
  await readTask;
}, 30_000);
