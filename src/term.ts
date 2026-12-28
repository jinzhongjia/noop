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
//   4. closing the pipe (or 30 min without input, or 12 hours) only detaches: the shell keeps running and the next open with the
//      same `term` id repaints it from the last 256 KiB of output. It ends when it exits, on {"type":"kill"}, after 12 h unattended,
//      or when the terminal is switched off.
//   5. while detached, OSC 7501/9/777 in the shell's output raise one notice (src/term-osc.ts, handleOsc below).
import { GhosttyScreen } from "./ghostty";
import { homedir } from "node:os";
import { type Cfg } from "./core";
import { OscParser, type OscEvent } from "./term-osc";
import { notify } from "./notify";

export const MAX_SESSIONS = 4;
export const IDLE_MS = 30 * 60_000;
export const MAX_MS = 12 * 3600_000;
/** Output is batched this long before it is sent: a frame costs the Worker 1/20 of a request (AGENTS.md budget). */
export const BATCH_MS = 8;
export const FRAME = 48 * 1024;
/** Shells that keep running with nobody attached: how long, how many in all, and how much output is kept to repaint the screen. */
export const DETACH_MS = 12 * 3600_000;
export const MAX_TERMS = 8;
export const RING = 256 * 1024;
/** Offline reminders from OSC 7501/9/777: at most one per shell per this long (free-plan budget, AGENTS.md). */
export const OSC_COOLDOWN_MS = 30_000;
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

/** A shell that outlives the page that opened it (like Paseo's terminals): it keeps running while nobody is attached, and
 *  its recent output is kept so the next attach can repaint the screen. */
interface Term {
  id: string;
  pty: Pty;
  ring: Uint8Array[]; ringBytes: number;
  /** libghostty screen model (experiment, optional): when present it, not `ring`, repaints the next attach. */
  screen: GhosttyScreen | null;
  /** The session currently looking at it, if any. */
  at: Attached | null;
  detachedAt: number | null;
  cols: number; rows: number;
  dead: boolean;
  /** OSC 7501/9/777 reader (independent of `screen`), the last 7501 state seen, and when we last sent a reminder. */
  osc: OscParser; oscState: string | null; lastNoteAt: number;
}
/** What a detached shell wants to tell the owner. */
export interface TermNotice { host: string; term: string; text: string; app?: string; state?: string }
interface Attached { send(b: Uint8Array): void; drain(): void; text(o: unknown): void; end(why: string): void }

type Env = { wsBase: string; token: string; host: string; spawn: SpawnPty; cwd: string; shell: string; idleMs: number; maxMs: number; detachMs: number; terms: Map<string, Term>; onNotice: (n: TermNotice) => void; oscCooldownMs: number };

/** Keep the last RING bytes of a shell's output for the next attach. */
export function pushRing(t: { ring: Uint8Array[]; ringBytes: number }, b: Uint8Array) {
  t.ring.push(b); t.ringBytes += b.length;
  while (t.ringBytes > RING && t.ring.length > 1) t.ringBytes -= t.ring.shift()!.length;
  if (t.ringBytes > RING) { const only = t.ring[0].subarray(t.ring[0].length - RING); t.ring = [only]; t.ringBytes = only.length; }
}

/** Turn OSC events from a shell's output into at most one reminder, and only while nobody is attached. */
export function handleOsc(t: Term, events: OscEvent[], o: Pick<Env, "host" | "onNotice" | "oscCooldownMs">, now = Date.now()) {
  for (const e of events) {
    let text: string, app: string | undefined, state: string | undefined;
    if (e.kind === "state") {
      const changed = t.oscState !== e.state;
      t.oscState = e.state;
      if (!changed || !["blocked", "done", "error"].includes(e.state)) continue;
      app = e.app; state = e.state;
      text = `${e.app ?? "terminal"} ${e.state}${e.message ? `: ${e.message}` : ""}`;
    } else text = e.title && e.title !== e.body ? `${e.title}: ${e.body}` : e.body;
    if (t.at != null) continue; // somebody is looking at it
    if (t.lastNoteAt && now - t.lastNoteAt < o.oscCooldownMs) continue;
    t.lastNoteAt = now;
    try { o.onNotice({ host: o.host, term: t.id, text, app, state }); } catch {}
  }
}

const TERM_ID = /^[0-9a-f]{32}$/;

/** One attach: dial the pipe the Worker is waiting on, then wire it to a shell (a new one, or the one `open.term` names if
 *  it is still running). Closing the pipe detaches; the shell itself ends when it exits, after `detachMs` unattended, or on {"type":"kill"}.
 *  Returns a function that detaches it. */
export function serveSession(o: Env, open: { id: unknown; cols?: unknown; rows?: unknown; term?: unknown }, onDone: () => void): () => void {
  const id = String(open.id ?? "");
  if (!/^[0-9a-f]{32}$/.test(id)) { onDone(); return () => {}; }
  const tid = TERM_ID.test(String(open.term ?? "")) ? String(open.term) : id;
  const ws = new WebSocket(`${o.wsBase}/api/term/pipe?id=${id}`, { headers: { Authorization: `Bearer ${o.token}`, "x-noop-host": o.host } } as any);
  ws.binaryType = "arraybuffer";
  let term: Term | null = null, ended = false, queue: Uint8Array[] = [], queued = 0, timer: ReturnType<typeof setTimeout> | null = null, lastFlush = 0;
  let lastInput = Date.now();
  let ping: ReturnType<typeof setInterval> | undefined;
  const started = Date.now();
  const me: Attached = {
    send: (b) => {
      queue.push(b); queued += b.length;
      if (queued >= FRAME) { if (timer) clearTimeout(timer); flush(); return; }
      if (timer) return;
      // Leading edge: the first bytes after a quiet moment (an echoed keystroke) go out at once; a burst is batched.
      const since = Date.now() - lastFlush;
      if (since >= BATCH_MS) flush(); else timer = setTimeout(flush, BATCH_MS - since);
    },
    drain: () => { if (timer) clearTimeout(timer); flush(); },
    text: (x) => { try { ws.send(JSON.stringify(x)); } catch {} },
    end: (why) => end(why),
  };
  const end = (why = "") => {
    if (ended) return;
    ended = true;
    clearInterval(ping); clearInterval(watch); if (timer) clearTimeout(timer);
    if (term && term.at === me) { term.at = null; term.detachedAt = Date.now(); } // the shell stays
    try { ws.close(1000, why.slice(0, 100)); } catch {}
    onDone();
  };
  function flush() {
    timer = null; lastFlush = Date.now();
    if (ended || !queued) return;
    const all = new Uint8Array(queued);
    let at = 0;
    for (const c of queue) { all.set(c, at); at += c.length; }
    queue = []; queued = 0;
    if (ws.bufferedAmount > MAX_BUFFERED) return end("client too slow");
    for (let i = 0; i < all.length; i += FRAME) try { ws.send(all.subarray(i, i + FRAME)); } catch { return end("send failed"); }
  }
  const watch = setInterval(() => {
    if (Date.now() - lastInput > o.idleMs) end("idle");
    else if (Date.now() - started > o.maxMs) end("time limit");
  }, Math.min(30_000, Math.max(50, o.idleMs)));
  const cols = size(open.cols, 10, 500, 80), rows = size(open.rows, 3, 200, 24);
  ws.onopen = () => {
    ping = setInterval(() => { try { ws.send("ping"); } catch {} }, 60_000); // answered by the Worker without waking it
    try {
      const old = o.terms.get(tid);
      if (old && !old.dead) { // coming back to a shell that kept running: take it over and repaint what it showed
        term = old;
        const prev = old.at; old.at = me; old.detachedAt = null;
        prev?.end("taken over by another window");
        me.text({ type: "resumed" });
        const snap = old.screen?.snapshot();
        if (snap) { const reset = new TextEncoder().encode("\x1bc"); queue.push(reset, snap); queued += reset.length + snap.length; } // exact screen from libghostty
        else for (const c of old.ring) { queue.push(c); queued += c.length; }
        flush();
        if (cols !== old.cols || rows !== old.rows) { old.cols = cols; old.rows = rows; old.pty.resize(cols, rows); old.screen?.resize(cols, rows); }
        return;
      }
      if (o.terms.size >= MAX_TERMS) throw new Error("too many shells are running on this machine");
      const t: Term = { id: tid, pty: null as unknown as Pty, ring: [], ringBytes: 0, screen: GhosttyScreen.open(cols, rows), at: me, detachedAt: null, cols, rows, dead: false, osc: new OscParser(), oscState: null, lastNoteAt: 0 };
      try { t.pty = o.spawn({
        shell: o.shell, cwd: o.cwd, env: shellEnv(), cols, rows,
        onData: (b) => { const c = b.slice(); pushRing(t, c); t.screen?.write(c); try { handleOsc(t, t.osc.feed(c), o); } catch {} t.at?.send(c); },
        onExit: (code) => { t.dead = true; t.screen?.free(); if (o.terms.get(tid) === t) o.terms.delete(tid); const a = t.at; if (a) { a.drain(); a.text({ type: "exit", code }); a.end("exited"); } }, // (a late exit of a shell already let go must not drop a newer one)
      }); } catch (e) { t.screen?.free(); throw e; } // a failed spawn never enters o.terms, so nothing else would free the screen
      o.terms.set(tid, t); term = t;
    } catch (err) {
      me.text({ type: "exit", code: 127, error: String((err as Error).message ?? err).slice(0, 200) });
      end("spawn failed");
    }
  };
  ws.onmessage = (m) => {
    const t = term;
    if (!t || t.at !== me) return;
    if (typeof m.data === "string") { // control: a resize or kill; "pong" and anything else is ignored
      let d: any; try { d = JSON.parse(m.data); } catch { return; }
      if (d?.type === "resize") { t.cols = size(d.cols, 10, 500, 80); t.rows = size(d.rows, 3, 200, 24); t.pty.resize(t.cols, t.rows); t.screen?.resize(t.cols, t.rows); }
      else if (d?.type === "kill") { t.pty.kill(); } // onExit then reports it and ends this attach
      return;
    }
    lastInput = Date.now();
    t.pty.write(new Uint8Array(m.data as ArrayBuffer));
  };
  ws.onclose = () => end("closed");
  ws.onerror = () => end("error");
  return () => end("stopped");
}

/** Keep the control socket to the Worker open and answer its "open" requests. Returns a stop function (tests; the daemon never stops it). */
export function startTermHost(cfg: Cfg, host: string, opts: { spawn?: SpawnPty; idleMs?: number; maxMs?: number; detachMs?: number; onNotice?: (n: TermNotice) => void; oscCooldownMs?: number } = {}): (() => void) | null {
  if (!termEnabled(cfg, host)) return null;
  if (process.platform === "win32") { console.log("terminal: not supported on Windows yet"); return null; }
  if (!termBase(cfg) || !cfg.server?.token) return null;
  const base = termBase(cfg).replace(/^http/i, "ws");
  // the machine key goes over this socket and the relay is not authenticated any other way: no plaintext off this machine
  if (!/^wss:\/\//i.test(base) && !/^ws:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(base)) { console.log("terminal: refused, the Worker address must be https:// (plain http only for localhost)"); return null; }
  const env: Env = { wsBase: base, token: cfg.server.token, host, spawn: opts.spawn ?? spawnPty, cwd: homedir(), shell: pickShell(cfg), idleMs: opts.idleMs ?? IDLE_MS, maxMs: opts.maxMs ?? MAX_MS, detachMs: opts.detachMs ?? DETACH_MS, terms: new Map(),
    // the existing notice path (chat timeline + phone push); event-driven, no polling, no change to the Worker protocol
    onNotice: opts.onNotice ?? ((n) => { void notify(`Terminal on ${n.host}: ${n.text}`, cfg, { kind: "notice" }).catch(() => {}); }), oscCooldownMs: opts.oscCooldownMs ?? OSC_COOLDOWN_MS };
  // shells nobody has come back to for detachMs are let go
  const sweep = setInterval(() => { for (const t of [...env.terms.values()]) if (t.at == null && t.detachedAt != null && Date.now() - t.detachedAt > env.detachMs) { t.dead = true; t.screen?.free(); if (env.terms.get(t.id) === t) env.terms.delete(t.id); t.pty.kill(); } }, Math.min(60_000, Math.max(50, env.detachMs)));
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
  return () => { stopped = true; clearInterval(sweep); current?.close(); for (const s of [...live]) s(); for (const t of [...env.terms.values()]) { t.dead = true; t.screen?.free(); t.pty.kill(); } env.terms.clear(); };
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
