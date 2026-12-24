// Remote terminal, machine side (the Worker half is cloud/src/term.ts): lets the owner open a shell in this machine's
// Home folder from the web client or the app. Off by default. It is switched on for this machine by `[terminal] enabled = true`
// in config.local.toml, or by the owner in the app (Settings → Machines, behind a fresh 2FA code), which saves
// `terminal.hosts.<this machine> = true` in settings.json. `[terminal] enabled = false` in config.local.toml (not the shared config.toml) vetoes both: a
// machine that must never offer a shell says so itself. The daemon re-reads this every few seconds (superviseTerm).
//
//   1. one hibernating socket to /api/term/host (the Worker answers our "ping" without waking up, so idle costs nothing);
//   2. the owner opens a terminal → the Worker sends {"type":"open",id,cols,rows} on it;
//   3. we dial /api/term/pipe?id=<id> and start the shell on a pty in $HOME; binary frames are the pty's bytes both ways,
//      text frames are {"type":"resize",cols,rows} in, {"type":"ready"|"exit",…} out;
//   4. either end closing ends the session; the shell is killed when its pipe closes, after 30 min without input, or
//      after 12 hours.
import { homedir } from "node:os";
import { type Cfg } from "./core";

export const MAX_SESSIONS = 4;
export const IDLE_MS = 30 * 60_000;
export const MAX_MS = 12 * 3600_000;
/** Output is batched this long before it is sent: a frame costs the Worker 1/20 of a request (AGENTS.md budget). */
export const BATCH_MS = 12;
export const FRAME = 48 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;

/** Is this machine to offer a terminal? `veto` (loadConfig: `enabled = false` in this machine's own config.local.toml) beats the app's switch. */
export const termEnabled = (cfg: Cfg, host?: string) =>
  cfg.terminal?.veto === true ? false : cfg.terminal?.enabled === true || (!!host && cfg.terminal?.hosts?.[host] === true);
export const termBase = (cfg: Cfg) => String(cfg.cloud?.url ?? "").replace(/\/$/, "");

/** The shell's environment: ours without Noop's own credentials (a pasted `env` should not show the machine key). */
export function shellEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v != null && !/^(NOOP_|HUB_)/.test(k)) out[k] = v;
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  return out;
}

export const pickShell = (cfg: Cfg, env: Record<string, string | undefined> = process.env) =>
  String(cfg.terminal?.shell || env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"));

const size = (n: unknown, lo: number, hi: number, d: number) => Math.min(hi, Math.max(lo, Math.floor(Number(n)) || d));

/** The part of a Bun subprocess with a terminal that a session uses (a fake in tests). */
export interface Pty {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
export type SpawnPty = (o: { shell: string; cwd: string; env: Record<string, string>; cols: number; rows: number; onData: (b: Uint8Array) => void; onExit: (code: number) => void }) => Pty;

export const spawnPty: SpawnPty = ({ shell, cwd, env, cols, rows, onData, onExit }) => {
  const proc = Bun.spawn([shell, "-l"], { cwd, env, terminal: { cols, rows, data: (_t, d) => onData(d) } });
  void proc.exited.then((code) => { try { proc.terminal?.close(); } catch {} onExit(code ?? 0); });
  return {
    write: (d) => proc.terminal?.write(d),
    resize: (c, r) => { try { proc.terminal?.resize(c, r); } catch {} },
    // an interactive shell shrugs off SIGTERM: hang it up like a closed terminal window, and make sure after 2 s
    kill: () => {
      try { proc.terminal?.close(); } catch {}
      try { proc.kill("SIGHUP"); } catch {}
      setTimeout(() => { if (proc.exitCode == null) try { proc.kill("SIGKILL"); } catch {} }, 2000).unref?.();
    },
  };
};

type Env = { wsBase: string; token: string; host: string; spawn: SpawnPty; cwd: string; shell: string; idleMs: number; maxMs: number };

/** One terminal: dial the pipe the Worker is waiting on, then wire it to a shell. Returns a function that ends it. */
export function serveSession(o: Env, open: { id: unknown; cols?: unknown; rows?: unknown }, onDone: () => void): () => void {
  const id = String(open.id ?? "");
  if (!/^[0-9a-f]{32}$/.test(id)) { onDone(); return () => {}; }
  const ws = new WebSocket(`${o.wsBase}/api/term/pipe?id=${id}`, { headers: { Authorization: `Bearer ${o.token}`, "x-noop-host": o.host } } as any);
  ws.binaryType = "arraybuffer";
  let pty: Pty | null = null, ended = false, queue: Uint8Array[] = [], queued = 0, timer: ReturnType<typeof setTimeout> | null = null;
  let lastInput = Date.now();
  let ping: ReturnType<typeof setInterval> | undefined;
  const end = (why = "") => {
    if (ended) return;
    ended = true;
    clearInterval(ping); clearInterval(watch); if (timer) clearTimeout(timer);
    pty?.kill();
    try { ws.close(1000, why.slice(0, 100)); } catch {}
    onDone();
  };
  const flush = () => {
    timer = null;
    if (ended || !queued) return;
    const all = new Uint8Array(queued);
    let at = 0;
    for (const c of queue) { all.set(c, at); at += c.length; }
    queue = []; queued = 0;
    if (ws.bufferedAmount > MAX_BUFFERED) return end("client too slow");
    for (let i = 0; i < all.length; i += FRAME) try { ws.send(all.subarray(i, i + FRAME)); } catch { return end("send failed"); }
  };
  const watch = setInterval(() => {
    if (Date.now() - lastInput > o.idleMs) end("idle");
    else if (Date.now() - started > o.maxMs) end("time limit");
  }, Math.min(30_000, Math.max(50, o.idleMs)));
  const started = Date.now();
  ws.onopen = () => {
    ping = setInterval(() => { try { ws.send("ping"); } catch {} }, 60_000); // answered by the Worker without waking it
    try {
      pty = o.spawn({
        shell: o.shell, cwd: o.cwd, env: shellEnv(), cols: size(open.cols, 10, 500, 80), rows: size(open.rows, 3, 200, 24),
        onData: (b) => { queue.push(b.slice()); queued += b.length; if (queued >= FRAME) { if (timer) clearTimeout(timer); flush(); } else timer ??= setTimeout(flush, BATCH_MS); },
        onExit: (code) => { if (ended) return; flush(); try { ws.send(JSON.stringify({ type: "exit", code })); } catch {} end("exited"); },
      });
    } catch (err) {
      try { ws.send(JSON.stringify({ type: "exit", code: 127, error: String((err as Error).message ?? err).slice(0, 200) })); } catch {}
      end("spawn failed");
    }
  };
  ws.onmessage = (m) => {
    if (!pty) return;
    if (typeof m.data === "string") { // control: a resize; "pong" and anything else is ignored
      let d: any; try { d = JSON.parse(m.data); } catch { return; }
      if (d?.type === "resize") pty.resize(size(d.cols, 10, 500, 80), size(d.rows, 3, 200, 24));
      return;
    }
    lastInput = Date.now();
    pty.write(new Uint8Array(m.data as ArrayBuffer));
  };
  ws.onclose = () => end("closed");
  ws.onerror = () => end("error");
  return () => end("stopped");
}

/** Keep the control socket to the Worker open and answer its "open" requests. Returns a stop function (tests; the daemon never stops it). */
export function startTermHost(cfg: Cfg, host: string, opts: { spawn?: SpawnPty; idleMs?: number; maxMs?: number } = {}): (() => void) | null {
  if (!termEnabled(cfg, host)) return null;
  if (process.platform === "win32") { console.log("terminal: not supported on Windows yet"); return null; }
  if (!termBase(cfg) || !cfg.server?.token) return null;
  const base = termBase(cfg).replace(/^http/i, "ws");
  // the machine key goes over this socket and the relay is not authenticated any other way: no plaintext off this machine
  if (!/^wss:\/\//i.test(base) && !/^ws:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(base)) { console.log("terminal: refused, the Worker address must be https:// (plain http only for localhost)"); return null; }
  const env: Env = { wsBase: base, token: cfg.server.token, host, spawn: opts.spawn ?? spawnPty, cwd: homedir(), shell: pickShell(cfg), idleMs: opts.idleMs ?? IDLE_MS, maxMs: opts.maxMs ?? MAX_MS };
  const live = new Set<() => void>();
  let backoff = 5_000, stopped = false, current: WebSocket | null = null;
  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(`${base}/api/term/host`, { headers: { Authorization: `Bearer ${env.token}`, "x-noop-host": host } } as any);
    current = ws;
    let ping: ReturnType<typeof setInterval> | undefined, pong = Date.now();
    ws.onopen = () => {
      backoff = 5_000; pong = Date.now();
      ping = setInterval(() => { if (Date.now() - pong > 150_000) ws.close(); else try { ws.send("ping"); } catch {} }, 60_000);
    };
    ws.onmessage = (m) => {
      pong = Date.now();
      let d: any; try { d = JSON.parse(String(m.data)); } catch { return; }
      if (d?.type !== "open" || live.size >= MAX_SESSIONS) return;
      let stop: () => void = () => {};
      stop = serveSession(env, d, () => live.delete(stop));
      live.add(stop);
    };
    ws.onclose = () => { clearInterval(ping); if (!stopped) { setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 5 * 60_000); } };
    ws.onerror = () => {};
  };
  connect();
  console.log(`terminal: offered to the owner via ${termBase(cfg)} (shell ${env.shell}, cwd ${env.cwd})`);
  return () => { stopped = true; current?.close(); for (const s of [...live]) s(); };
}

/** Follow the setting while the daemon runs: switching the terminal on or off in the app starts or stops the offer (and any
 *  open shells) within `everyMs`, no restart. Returns a stop function. */
export function superviseTerm(host: string, o: { load: () => Cfg; start?: typeof startTermHost; everyMs?: number; log?: (s: string) => void }): () => void {
  const start = o.start ?? startTermHost, log = o.log ?? console.log;
  let stop: (() => void) | null = null, want = false;
  const tick = () => {
    let cfg: Cfg; try { cfg = o.load(); } catch { return; } // a half-written config: keep what we have
    const now = termEnabled(cfg, host);
    if (now === want) return;
    want = now;
    if (now) { stop = start(cfg, host); want = !!stop; } // a start that was refused (no Worker address yet) is tried again next time
    else { stop?.(); stop = null; log("terminal: switched off, open shells closed"); }
  };
  tick();
  const t = setInterval(tick, o.everyMs ?? 10_000);
  return () => { clearInterval(t); stop?.(); stop = null; };
}
