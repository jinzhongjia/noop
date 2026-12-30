// Remote screen control, machine side (Worker half is cloud/src/screen.ts).
// Keeps one hibernating control WebSocket to /api/screen/host (0 DO wakeups while idle thanks to DO auto "ping"/"pong").
// When the owner opens a session, the daemon dials /api/screen/pipe?id=<id>, spawns the Rust sidecar `noop-screen`,
// and bridges WebRTC signaling (rtc.offer / rtc.answer / rtc.ice / rtc.close) over NDJSON stdin/stdout.
// Video (H.264) and input (motion/input DataChannels) NEVER transit the daemon or Worker: they flow P2P via WebRTC.
// When the client disconnects, times out, or errors, the sidecar process is cleanly stopped and reaped.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHmac } from "node:crypto";
import { CODE, type Cfg } from "./core";
import { hubWsHeaders } from "./hub";
import { DEFAULT_STUN_URLS, MAX_SCREEN_SESSIONS, type IceServer } from "../cloud/src/screen";

export { MAX_SCREEN_SESSIONS };
export const HANDSHAKE_TIMEOUT_MS = 30_000;
export const DISCONNECT_GRACE_MS = 10_000;
export const MAX_SCREEN_MS = 12 * 3600_000;
export const STOP_GRACE_MS = 1_500;

/** Is this machine allowed to offer remote screen control? Local `enabled = false` vetoes both config and UI switch. */
export const screenEnabled = (cfg: Cfg, host?: string): boolean =>
  cfg.screen?.veto === true
    ? false
    : cfg.screen?.enabled === true || (!!host && cfg.screen?.hosts?.[host] === true);

export const screenBase = (cfg: Cfg): string => String(cfg.cloud?.url ?? "").replace(/\/$/, "");

const PRESERVED_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP",
  "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS",
  "XAUTHORITY", "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "RUST_LOG",
]);

/** Environment for the `noop-screen` sidecar: preserves display/session vars and strips all NOOP_/HUB_ credentials. */
export function sidecarEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v == null) continue;
    if (/^(NOOP_|HUB_)/.test(k)) continue;
    if (PRESERVED_ENV.has(k) || !/TOKEN|SECRET|KEY|PASS/i.test(k)) out[k] = v;
  }
  return out;
}

/** Locate the compiled `noop-screen` sidecar binary. */
export function resolveSidecarPath(cfg: Cfg = {}, env: Record<string, string | undefined> = process.env): string | null {
  const bin = process.platform === "win32" ? "noop-screen.exe" : "noop-screen";
  const explicit = env.NOOP_SCREEN_BIN || (typeof cfg.screen?.binary === "string" ? cfg.screen.binary : "");
  if (explicit && existsSync(explicit)) return explicit;

  const candidates = [
    join(dirname(process.execPath), bin),
    join(CODE, "sidecar", "noop-screen", "target", "release", bin),
    join(CODE, "sidecar", "noop-screen", "target", "debug", bin),
    join(CODE, "dist", "sidecar", bin),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return Bun.which("noop-screen") ?? null;
}

const parseUrls = (raw?: string): string[] =>
  (raw ?? "")
    .split(/[\s,]+/)
    .map((u) => u.trim())
    .filter((u) => /^(stuns?|turns?):/i.test(u));

/** Optional daemon-side STUN/TURN fallback from env vars (NOOP_STUN_URLS, NOOP_TURN_URLS, NOOP_TURN_SECRET/USER/CRED). */
export function envIceServers(env: Record<string, string | undefined> = process.env, nowSec = Math.floor(Date.now() / 1000)): IceServer[] {
  const out: IceServer[] = [];
  const stun = parseUrls(env.NOOP_STUN_URLS);
  if (stun.length) out.push({ urls: stun });
  const turn = parseUrls(env.NOOP_TURN_URLS);
  const ttl = Math.max(60, Math.min(86_400, Number(env.NOOP_TURN_TTL) || 3600));
  if (turn.length && env.NOOP_TURN_SECRET) {
    const username = `${nowSec + ttl}:noop-host`;
    const credential = createHmac("sha1", env.NOOP_TURN_SECRET).update(username).digest("base64");
    out.push({ urls: turn, username, credential });
  } else if (turn.length && env.NOOP_TURN_USERNAME && env.NOOP_TURN_CREDENTIAL) {
    out.push({ urls: turn, username: env.NOOP_TURN_USERNAME, credential: env.NOOP_TURN_CREDENTIAL });
  }
  return out;
}

/** Merge Worker-provided ICE servers with daemon env fallback (avoiding duplicate TURN if Worker already supplied one). */
export function mergeIceServers(workerServers: unknown, env: Record<string, string | undefined> = process.env): IceServer[] {
  const list: IceServer[] = Array.isArray(workerServers)
    ? workerServers.filter((s): s is IceServer => !!s && typeof s === "object" && "urls" in s && !!(s as IceServer).urls)
    : [];
  const hasTurn = (items: IceServer[]) =>
    items.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/i.test(String(u))));
  const fallback = envIceServers(env);
  if (!list.length) {
    return fallback.length ? fallback : [{ urls: DEFAULT_STUN_URLS }];
  }
  const isStun = (s: IceServer) => (Array.isArray(s.urls) ? s.urls : [s.urls]).every((u) => /^stuns?:/i.test(String(u)));
  const stun = parseUrls(env.NOOP_STUN_URLS).filter((u) => /^stuns?:/i.test(u));
  if (!hasTurn(list)) {
    for (const s of fallback) {
      if (hasTurn([s])) list.push(s);
    }
  }
  // An explicit daemon-side STUN list overrides the Worker's default STUN entries (TURN entries are kept).
  return stun.length ? [{ urls: stun }, ...list.filter((s) => !isStun(s))] : list;
}

export type SidecarEvent =
  | { evt: "offer"; sdp: string }
  | { evt: "ice"; candidate: string; sdp_mid?: string; sdp_mline_index?: number }
  | { evt: "state"; state: "connecting" | "connected" | "disconnected" }
  | { evt: "stats"; fps: number; bitrate_kbps: number; rtt_ms: number }
  | { evt: "error"; message: string };

export interface SidecarHandle {
  send(cmd: Record<string, unknown>): void;
  stop(): Promise<void>;
  readonly pid: number;
}

export interface SpawnSidecarOptions {
  bin: string;
  source?: string;
  extraArgs?: string[];
  onEvent: (evt: SidecarEvent) => void;
  onExit: (code: number) => void;
  onLog?: (line: string) => void;
}

/** Incremental NDJSON line parser: handles arbitrary chunk splits and skips malformed lines. */
export function createNdjsonParser(onLine: (obj: Record<string, unknown>) => void) {
  let buf = "";
  const dec = new TextDecoder();
  return {
    push(chunk: Uint8Array) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            onLine(parsed as Record<string, unknown>);
          }
        } catch {
          // ignore non-JSON stray line
        }
      }
    },
    flush() {
      buf += dec.decode();
      const line = buf.trim();
      buf = "";
      if (!line) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          onLine(parsed as Record<string, unknown>);
        }
      } catch {}
    },
  };
}

/** Spawn `noop-screen` sidecar and speak NDJSON over stdin/stdout. */
export function spawnSidecar(opts: SpawnSidecarOptions): SidecarHandle {
  const args: string[] = [];
  if (opts.source) args.push("--source", opts.source);
  if (opts.extraArgs?.length) args.push(...opts.extraArgs);
  const proc = Bun.spawn([opts.bin, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: sidecarEnv(),
    windowsHide: true,
  });

  const log = opts.onLog ?? ((l: string) => console.error(`[noop-screen] ${l}`));
  const parser = createNdjsonParser((obj) => {
    if (typeof obj.evt === "string") opts.onEvent(obj as unknown as SidecarEvent);
  });

  let stopping = false;
  let stopped = false;

  void (async () => {
    const reader = proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.push(value);
      }
      parser.flush();
    } catch {}
  })();

  void (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    let rem = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        rem += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = rem.indexOf("\n")) >= 0) {
          const line = rem.slice(0, nl).trim();
          rem = rem.slice(nl + 1);
          if (line) log(line);
        }
      }
      const tail = rem.trim();
      if (tail) log(tail);
    } catch {}
  })();

  void proc.exited.then((code) => {
    stopped = true;
    opts.onExit(code ?? 0);
  });

  const send = (cmd: Record<string, unknown>) => {
    if (stopped || stopping) return;
    try {
      proc.stdin.write(JSON.stringify(cmd) + "\n");
      void proc.stdin.flush?.();
    } catch {}
  };

  const stop = async () => {
    if (stopping || stopped) return;
    stopping = true;
    try {
      proc.stdin.write('{"cmd":"stop"}\n');
      void proc.stdin.flush?.();
      proc.stdin.end?.();
    } catch {}
    const timer = setTimeout(() => {
      if (!stopped) {
        try { proc.kill("SIGKILL"); } catch {}
      }
    }, STOP_GRACE_MS);
    try {
      await proc.exited;
    } finally {
      clearTimeout(timer);
    }
  };

  return { send, stop, pid: proc.pid };
}

export interface ScreenEnvConfig {
  wsBase: string;
  token: string;
  host: string;
  cfg: Cfg;
  bin: string;
  source?: string;
  handshakeTimeoutMs?: number;
  disconnectGraceMs?: number;
  maxMs?: number;
  spawn?: (opts: SpawnSidecarOptions) => SidecarHandle;
}

/** One remote screen signaling session: dials /api/screen/pipe, spawns `noop-screen`, relays signaling only. */
export function serveScreenSession(
  o: ScreenEnvConfig,
  open: { id: unknown; ice_servers?: unknown; fps?: unknown; bitrate_kbps?: unknown },
  onDone: () => void,
): () => void {
  const id = String(open.id ?? "");
  if (!/^[0-9a-f]{32}$/.test(id)) {
    onDone();
    return () => {};
  }

  const pipeUrl = `${o.wsBase}/api/screen/pipe?id=${id}`;
  const ws = new WebSocket(pipeUrl, { headers: hubWsHeaders(o.cfg, pipeUrl, { "x-noop-host": o.host }) } as any);

  let ended = false;
  let sidecar: SidecarHandle | null = null;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;

  const end = (reason = "", notifyPeer = false) => {
    if (ended) return;
    ended = true;
    clearInterval(pingTimer);
    clearTimeout(handshakeTimer);
    clearTimeout(disconnectTimer);
    clearTimeout(maxTimer);
    if (notifyPeer && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "rtc.close", ...(reason ? { reason: reason.slice(0, 200) } : {}) })); } catch {}
    }
    const sc = sidecar;
    sidecar = null;
    if (sc) void sc.stop();
    try { ws.close(1000, reason.slice(0, 100) || "screen closed"); } catch {}
    onDone();
  };

  const clearDisconnectTimer = () => {
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
    }
  };

  const sendSignal = (payload: Record<string, unknown>) => {
    if (ended || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch {}
  };

  const source =
    o.source ??
    process.env.NOOP_SCREEN_SOURCE ??
    (typeof o.cfg.screen?.source === "string" ? o.cfg.screen.source : undefined);

  ws.onopen = () => {
    if (ended) return;
    pingTimer = setInterval(() => { try { ws.send("ping"); } catch {} }, 60_000);
    handshakeTimer = setTimeout(() => end("webrtc handshake timeout", true), o.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    maxTimer = setTimeout(() => end("session time limit", true), o.maxMs ?? MAX_SCREEN_MS);

    const doSpawn = o.spawn ?? spawnSidecar;
    try {
      sidecar = doSpawn({
        bin: o.bin,
        source,
        onEvent: (evt) => {
          if (ended) return;
          if (evt.evt === "offer") {
            sendSignal({ type: "rtc.offer", sdp: evt.sdp });
          } else if (evt.evt === "ice") {
            const msg: Record<string, unknown> = { type: "rtc.ice", candidate: evt.candidate };
            if (typeof evt.sdp_mid === "string") msg.sdpMid = evt.sdp_mid;
            if (typeof evt.sdp_mline_index === "number") msg.sdpMLineIndex = evt.sdp_mline_index;
            sendSignal(msg);
          } else if (evt.evt === "state") {
            if (evt.state === "connected") {
              clearTimeout(handshakeTimer);
              clearDisconnectTimer();
            } else if (evt.state === "disconnected") {
              if (!disconnectTimer) {
                disconnectTimer = setTimeout(() => end("peer disconnected", true), o.disconnectGraceMs ?? DISCONNECT_GRACE_MS);
              }
            }
          } else if (evt.evt === "error") {
            end(evt.message || "sidecar error", true);
          }
        },
        onExit: (code) => {
          if (!ended) end(`sidecar exited (${code})`, true);
        },
      });
    } catch (err) {
      end(`sidecar spawn failed: ${String((err as Error).message ?? err)}`, true);
      return;
    }

    const iceServers = mergeIceServers(open.ice_servers);
    const fps = Math.max(5, Math.min(120, Math.floor(Number(open.fps) || Number(o.cfg.screen?.fps) || 60)));
    const bitrate_kbps = Math.max(250, Math.min(30_000, Math.floor(Number(open.bitrate_kbps) || Number(o.cfg.screen?.bitrate_kbps) || 8_000)));
    sidecar.send({ cmd: "start", ice_servers: iceServers, fps, bitrate_kbps });
  };

  ws.onmessage = (m) => {
    if (ended || typeof m.data !== "string") return;
    let d: any;
    try { d = JSON.parse(m.data); } catch { return; }
    if (d?.type === "rtc.answer" && typeof d.sdp === "string") {
      sidecar?.send({ cmd: "answer", sdp: d.sdp });
    } else if (d?.type === "rtc.ice" && typeof d.candidate === "string") {
      sidecar?.send({
        cmd: "ice",
        candidate: d.candidate,
        ...(typeof d.sdpMid === "string" ? { sdp_mid: d.sdpMid } : {}),
        ...(typeof d.sdpMLineIndex === "number" ? { sdp_mline_index: d.sdpMLineIndex } : {}),
      });
    } else if (d?.type === "rtc.close") {
      end(typeof d.reason === "string" ? d.reason : "remote closed", false);
    }
  };

  ws.onclose = () => end("signaling closed", false);
  ws.onerror = () => end("signaling error", false);

  return () => end("stopped", true);
}

export type ScreenStop = () => void;

/** Keep the hibernating signaling control socket to the Worker open and spawn `noop-screen` on demand. */
export function startScreenHost(
  cfg: Cfg,
  host: string,
  opts: {
    bin?: string;
    source?: string;
    handshakeTimeoutMs?: number;
    disconnectGraceMs?: number;
    maxMs?: number;
    spawn?: (opts: SpawnSidecarOptions) => SidecarHandle;
  } = {},
): ScreenStop | null {
  if (!screenEnabled(cfg, host)) return null;
  if (!screenBase(cfg) || !cfg.server?.token) return null;
  const base = screenBase(cfg).replace(/^http/i, "ws");
  if (!/^wss:\/\//i.test(base) && !/^ws:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(base)) {
    console.log("screen: refused, the Worker address must be https:// (plain http only for localhost)");
    return null;
  }
  const bin = opts.bin ?? resolveSidecarPath(cfg);
  if (!bin) {
    console.log("screen: noop-screen sidecar binary not found (run `mise run build:sidecar` or set NOOP_SCREEN_BIN)");
    return null;
  }

  const envCfg: ScreenEnvConfig = {
    wsBase: base,
    token: cfg.server.token,
    host,
    cfg,
    bin,
    source: opts.source,
    handshakeTimeoutMs: opts.handshakeTimeoutMs,
    disconnectGraceMs: opts.disconnectGraceMs,
    maxMs: opts.maxMs,
    spawn: opts.spawn,
  };

  const live = new Set<() => void>();
  let backoff = 5_000;
  let stopped = false;
  let current: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    if (stopped) return;
    const hostUrl = `${base}/api/screen/host`;
    const ws = new WebSocket(hostUrl, { headers: hubWsHeaders(cfg, hostUrl, { "x-noop-host": host }) } as any);
    current = ws;
    let ping: ReturnType<typeof setInterval> | undefined;
    let pong = Date.now();
    ws.onopen = () => {
      backoff = 5_000;
      pong = Date.now();
      ping = setInterval(() => {
        if (Date.now() - pong > 150_000) ws.close();
        else try { ws.send("ping"); } catch {}
      }, 60_000);
    };
    ws.onmessage = (m) => {
      pong = Date.now();
      let d: any;
      try { d = JSON.parse(String(m.data)); } catch { return; }
      if (d?.type === "probe") {
        try { ws.send(JSON.stringify({ type: "probe-ack", n: d.n })); } catch {}
        return;
      }
      if (d?.type !== "open" || live.size >= MAX_SCREEN_SESSIONS) return;
      let stop: () => void = () => {};
      stop = serveScreenSession(envCfg, d, () => live.delete(stop));
      live.add(stop);
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (!stopped) {
        reconnectTimer = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 5 * 60_000);
      }
    };
    ws.onerror = () => {};
  };

  connect();
  console.log(`screen: remote control offered via ${screenBase(cfg)} (sidecar ${bin})`);
  return () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    try { current?.close(); } catch {}
    for (const s of [...live]) s();
  };
}

/** Follow settings while the daemon runs: switching remote screen on/off starts/stops the control socket within `everyMs`. */
export function superviseScreen(
  host: string,
  o: { load: () => Cfg; start?: typeof startScreenHost; everyMs?: number; log?: (s: string) => void },
): () => void {
  const start = o.start ?? ((c: Cfg, h: string) => startScreenHost(c, h));
  const log = o.log ?? console.log;
  let stop: ScreenStop | null = null;
  let want = false;
  const tick = () => {
    let cfg: Cfg;
    try { cfg = o.load(); } catch { return; }
    const now = screenEnabled(cfg, host);
    if (now === want) return;
    want = now;
    if (now) {
      stop = start(cfg, host);
      want = !!stop;
    } else {
      stop?.();
      stop = null;
      log("screen: switched off, active sessions closed");
    }
  };
  tick();
  const t = setInterval(tick, o.everyMs ?? 10_000);
  return () => {
    clearInterval(t);
    stop?.();
    stop = null;
  };
}
