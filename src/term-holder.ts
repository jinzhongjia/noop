// Term Holder: the small background process that owns the remote terminal's shells (src/term.ts is the daemon side).
// It keeps the ptys, each shell's last 256 KiB of output and its libghostty screen, so the daemon can restart (or the binary
// be replaced) without the shells dying: the new daemon connects to the same Unix socket and attaches by the same `term` id.
//
// Started by the daemon as the hidden subcommand `noop term-holder` (detached, own session). It exits when no shell is left and
// nobody is connected; it never listens on the network. The socket is 0600 inside a 0700 folder.
//
// Wire format, both directions: [u32 BE length of the rest][u8 kind][payload]
//   kind 0  control, payload = JSON
//   kind 1  shell output (holder → daemon) / kind 2 keystrokes (daemon → holder), payload = 32 ASCII chars of term id + bytes
// Daemon → holder control: {op:"hello"} {op:"attach",tid,cols,rows,shell,cwd,env} {op:"detach",tid} {op:"resize",tid,cols,rows}
//   {op:"kill",tid} {op:"destroyAll"}
// Holder → daemon control: {op:"hello",v} {op:"attached",tid,resumed,error?} {op:"exit",tid,code} {op:"notice",tid,text,app?,state?}
//   (notice: an OSC 7501/9/777 reminder from a shell nobody is attached to; see src/term-osc.ts. Old daemons ignore the unknown op.)
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { GhosttyScreen } from "./ghostty";
import { HOME_DIR } from "./core";
import { OscParser, cleanText, type OscEvent } from "./term-osc";

export const HOLDER_PROTOCOL = 1;
export const DETACH_MS = 12 * 3600_000;
export const MAX_TERMS = 8;
export const RING = 256 * 1024;
/** Offline reminders from OSC 7501/9/777: at most one per shell per this long (free-plan budget, AGENTS.md). */
export const OSC_COOLDOWN_MS = 30_000;
/** More than this queued for a connection that does not read: drop it (the shells keep running, a re-attach repaints). */
const MAX_PENDING = 8 * 1024 * 1024;
export const TERM_ID = /^[0-9a-f]{32}$/;
const K_CTL = 0, K_OUT = 1, K_IN = 2;

export const holderSocketPath = () => join(HOME_DIR, "run", "term-holder.sock");

export const size = (n: unknown, lo: number, hi: number, d: number) => Math.min(hi, Math.max(lo, Math.floor(Number(n)) || d));

// ---- framing -------------------------------------------------------------------------------------------------------

export type Frame = { kind: number; body: Uint8Array };

export function encodeFrame(kind: number, ...parts: Uint8Array[]): Uint8Array {
  let n = 1;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(4 + n);
  new DataView(out.buffer).setUint32(0, n);
  out[4] = kind;
  let at = 5;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const enc = new TextEncoder(), dec = new TextDecoder();
export const ctlFrame = (o: unknown) => encodeFrame(K_CTL, enc.encode(JSON.stringify(o)));
export const dataFrame = (kind: typeof K_OUT | typeof K_IN, tid: string, b: Uint8Array) => encodeFrame(kind, enc.encode(tid), b);
export const OUT = K_OUT, IN = K_IN, CTL = K_CTL;
export const splitData = (body: Uint8Array) => ({ tid: dec.decode(body.subarray(0, 32)), bytes: body.subarray(32) });
export const parseCtl = (body: Uint8Array): any => { try { return JSON.parse(dec.decode(body)); } catch { return null; } };

/** Reassembles frames from a byte stream. A frame over `max` bytes is a protocol error (null is returned and the caller drops the peer). */
export class FrameReader {
  private buf: Uint8Array = new Uint8Array(0);
  constructor(private max = 16 * 1024 * 1024) {}
  push(chunk: Uint8Array): Frame[] | null {
    if (this.buf.length) { const m = new Uint8Array(this.buf.length + chunk.length); m.set(this.buf); m.set(chunk, this.buf.length); this.buf = m; } else this.buf = chunk;
    const out: Frame[] = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const n = new DataView(this.buf.buffer, this.buf.byteOffset, 4).getUint32(0);
      if (n < 1 || n > this.max) return null;
      if (this.buf.length < 4 + n) break;
      out.push({ kind: this.buf[4], body: this.buf.slice(5, 4 + n) });
      this.buf = this.buf.subarray(4 + n);
    }
    if (this.buf.length) this.buf = this.buf.slice(); // do not pin the whole chunk
    return out;
  }
}

/** A Bun socket with a write queue (socket.write may take only part of the bytes). */
export class Out {
  private q: Uint8Array[] = []; pending = 0;
  constructor(private sock: { write(d: Uint8Array): number; end(): void }, private onOverflow: () => void) {}
  send(f: Uint8Array) {
    if (this.q.length) { this.q.push(f); this.pending += f.length; } else { const w = this.sock.write(f); if (w < 0) return; if (w < f.length) { this.q.push(f.subarray(w)); this.pending += f.length - w; } }
    if (this.pending > MAX_PENDING) this.onOverflow();
  }
  drain() {
    while (this.q.length) {
      const f = this.q[0], w = this.sock.write(f);
      if (w < 0) { this.q = []; this.pending = 0; return; }
      this.pending -= w;
      if (w < f.length) { this.q[0] = f.subarray(w); return; }
      this.q.shift();
    }
  }
}

// ---- shells --------------------------------------------------------------------------------------------------------

/** The part of a Bun subprocess with a terminal that a shell uses (a fake in tests). */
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

interface Conn { out: Out; id: number; closed: boolean; close(): void }
export interface Term {
  id: string; pty: Pty;
  ring: Uint8Array[]; ringBytes: number;
  /** libghostty screen model: when present it, not `ring`, repaints the next attach. */
  screen: GhosttyScreen | null;
  conn: Conn | null;
  detachedAt: number | null;
  cols: number; rows: number;
  dead: boolean;
  /** OSC 7501/9/777 reader (independent of `screen`), the last 7501 state seen, and when a reminder was last sent. */
  osc: OscParser; oscState: string | null; lastNoteAt: number;
}

/** What a detached shell wants to tell the owner. */
export interface TermNotice { tid: string; text: string; app?: string; state?: string }

/** Turn OSC events from a shell's output into at most one reminder per cooldown, and only while nobody is attached. */
export function handleOsc(t: Pick<Term, "id" | "conn" | "oscState" | "lastNoteAt">, events: OscEvent[], o: { cooldownMs: number; notice: (n: TermNotice) => boolean | void }, now = Date.now()) {
  for (const e of events) {
    let text: string, app: string | undefined, state: string | undefined;
    if (e.kind === "state") {
      const changed = t.oscState !== e.state;
      if (!["blocked", "done", "error"].includes(e.state)) { t.oscState = e.state; continue; }
      if (!changed) continue; // (an alert state is remembered only once it was sent, so a reminder dropped below is not lost for good)
      app = e.app; state = e.state;
      text = `${e.app ?? "terminal"} ${e.state}${e.message ? `: ${e.message}` : ""}`;
    } else text = e.title && e.title !== e.body ? `${e.title}: ${e.body}` : e.body;
    if (t.conn != null) continue; // somebody is looking at it
    if (t.lastNoteAt && now - t.lastNoteAt < o.cooldownMs) continue;
    let sent = false;
    try { sent = o.notice({ tid: t.id, text: cleanText(text), app, state }) !== false; } catch {}
    if (!sent) continue; // nobody to tell (the daemon is restarting): keep the cooldown and the state for the next sequence
    t.lastNoteAt = now;
    if (e.kind === "state") t.oscState = e.state;
  }
}

/** Keep the last RING bytes of a shell's output for the next attach. */
export function pushRing(t: { ring: Uint8Array[]; ringBytes: number }, b: Uint8Array) {
  t.ring.push(b); t.ringBytes += b.length;
  while (t.ringBytes > RING && t.ring.length > 1) t.ringBytes -= t.ring.shift()!.length;
  if (t.ringBytes > RING) { const only = t.ring[0].subarray(t.ring[0].length - RING); t.ring = [only]; t.ringBytes = only.length; }
}

export interface HolderOpts {
  sock?: string;
  spawn?: SpawnPty;
  detachMs?: number;
  /** Minimum time between two reminders from one shell (OSC 7501/9/777). */
  oscCooldownMs?: number;
  /** How long a holder that nobody ever connected to waits before it exits. */
  idleExitMs?: number;
  /** Called when the holder is done (process: exit). */
  onExit?: () => void;
  log?: (s: string) => void;
}
export interface Holder { stop(): void; sock: string; terms: Map<string, Term> }

/** Is something listening on this Unix socket? */
export async function probe(path: string): Promise<boolean> {
  try {
    const s = await Bun.connect({ unix: path, socket: { data() {}, open() {}, close() {}, error() {} } });
    s.end();
    return true;
  } catch { return false; }
}

/** Start the holder's socket server. Returns null when another live holder already owns the socket. */
export async function startHolder(o: HolderOpts = {}): Promise<Holder | null> {
  const path = o.sock ?? holderSocketPath();
  const spawn = o.spawn ?? spawnPty, oscCooldownMs = o.oscCooldownMs ?? OSC_COOLDOWN_MS, detachMs = o.detachMs ?? DETACH_MS, log = o.log ?? (() => {});
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(path), 0o700); } catch {}
  if (existsSync(path)) {
    if (await probe(path)) return null; // a live holder is already there
    try { unlinkSync(path); } catch {} // leftover of a holder that died
  }
  const terms = new Map<string, Term>();
  let ino = 0;
  const conns = new Set<Conn>();
  let nextConn = 1, stopped = false, everConnected = false;
  const free = (t: Term) => { t.dead = true; t.screen?.free(); t.screen = null; if (terms.get(t.id) === t) terms.delete(t.id); };
  const killTerm = (t: Term) => { free(t); try { t.pty.kill(); } catch {} };

  function maybeExit() {
    if (stopped || terms.size || conns.size) return;
    stop();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(sweep); clearTimeout(boot);
    for (const t of [...terms.values()]) killTerm(t);
    for (const c of [...conns]) c.close();
    try { server.stop(true); } catch {}
    try { if (statSync(path).ino === ino) unlinkSync(path); } catch {} // not a newer holder's socket
    o.onExit?.();
  }
  // shells nobody has come back to for detachMs are let go
  const sweep = setInterval(() => {
    for (const t of [...terms.values()]) if (t.conn == null && t.detachedAt != null && Date.now() - t.detachedAt > detachMs) killTerm(t);
    if (!existsSync(path)) return stop(); // nobody can reach this holder any more (its socket file was removed): do not keep shells nobody can attach to
    maybeExit();
  }, Math.min(60_000, Math.max(50, detachMs)));
  const boot = setTimeout(() => { if (!everConnected) maybeExit(); }, o.idleExitMs ?? 30_000);

  function onFrame(c: Conn, f: Frame) {
    if (f.kind === K_IN) {
      const { tid, bytes } = splitData(f.body);
      const t = terms.get(tid);
      if (t && !t.dead && t.conn === c) t.pty.write(bytes);
      return;
    }
    if (f.kind !== K_CTL) return;
    const d = parseCtl(f.body);
    if (!d) return;
    const t = typeof d.tid === "string" ? terms.get(d.tid) : undefined;
    switch (d.op) {
      case "hello": c.out.send(ctlFrame({ op: "hello", v: HOLDER_PROTOCOL, pid: process.pid })); return;
      case "destroyAll": for (const x of [...terms.values()]) killTerm(x); maybeExit(); return;
      case "detach": if (t && t.conn === c) { t.conn = null; t.detachedAt = Date.now(); } return;
      case "resize": if (t && !t.dead) { t.cols = size(d.cols, 10, 500, 80); t.rows = size(d.rows, 3, 200, 24); t.pty.resize(t.cols, t.rows); t.screen?.resize(t.cols, t.rows); } return;
      case "kill": if (t && !t.dead) t.pty.kill(); return; // onExit reports it
      case "attach": attach(c, d); return;
    }
  }

  function attach(c: Conn, d: any) {
    const tid = String(d.tid ?? "");
    if (!TERM_ID.test(tid)) { c.out.send(ctlFrame({ op: "attached", rid: d.rid, tid, error: "bad term id" })); return; }
    const cols = size(d.cols, 10, 500, 80), rows = size(d.rows, 3, 200, 24);
    const old = terms.get(tid);
    if (old && !old.dead) { // coming back to a shell that kept running: take it over and repaint what it showed
      old.conn = c; old.detachedAt = null;
      c.out.send(ctlFrame({ op: "attached", rid: d.rid, tid, resumed: true }));
      const snap = old.screen?.snapshot();
      if (snap) c.out.send(dataFrame(OUT, tid, concat([enc.encode("\x1bc"), snap]))); // exact screen from libghostty
      else if (old.ringBytes) c.out.send(dataFrame(OUT, tid, concat(old.ring)));
      if (cols !== old.cols || rows !== old.rows) { old.cols = cols; old.rows = rows; old.pty.resize(cols, rows); old.screen?.resize(cols, rows); }
      return;
    }
    if (terms.size >= MAX_TERMS) { c.out.send(ctlFrame({ op: "attached", rid: d.rid, tid, error: "too many shells are running on this machine" })); return; }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.env ?? {})) if (typeof v === "string") env[k] = v;
    const t: Term = { id: tid, pty: null as unknown as Pty, ring: [], ringBytes: 0, screen: GhosttyScreen.open(cols, rows), conn: c, detachedAt: null, cols, rows, dead: false, osc: new OscParser(), oscState: null, lastNoteAt: 0 };
    try {
      t.pty = spawn({
        shell: String(d.shell || "/bin/sh"), cwd: String(d.cwd || "/"), env, cols, rows,
        onData: (b) => {
          const x = b.slice(); pushRing(t, x); t.screen?.write(x); if (t.conn && !t.conn.closed) t.conn.out.send(dataFrame(OUT, tid, x));
          try { handleOsc(t, t.osc.feed(x), { cooldownMs: oscCooldownMs, notice: (n) => { for (const cn of conns) if (!cn.closed) { cn.out.send(ctlFrame({ op: "notice", ...n })); return true; } return false; } }); } catch {}
        },
        // (a late exit of a shell already let go must not drop a newer one)
        onExit: (code) => { const cn = t.conn; free(t); if (cn && !cn.closed) cn.out.send(ctlFrame({ op: "exit", tid, code })); maybeExit(); },
      });
    } catch (e) { t.screen?.free(); c.out.send(ctlFrame({ op: "attached", rid: d.rid, tid, error: String((e as Error).message ?? e).slice(0, 200) })); return; }
    terms.set(tid, t);
    c.out.send(ctlFrame({ op: "attached", rid: d.rid, tid, resumed: false }));
  }

  const server = Bun.listen({
    unix: path,
    socket: {
      open(sock) {
        everConnected = true;
        const c: Conn = { id: nextConn++, closed: false, out: null as unknown as Out, close: () => { try { sock.end(); } catch {} } };
        c.out = new Out(sock, () => { log("term-holder: a connection stopped reading, dropped"); c.close(); onClose(); });
        (sock as any).data = { c, reader: new FrameReader() };
        conns.add(c);
        const onClose = () => {
          if (c.closed) return;
          c.closed = true; conns.delete(c);
          for (const t of terms.values()) if (t.conn === c) { t.conn = null; t.detachedAt = Date.now(); } // the shell stays
          maybeExit();
        };
        (sock as any).data.onClose = onClose;
      },
      data(sock, chunk) {
        const { c, reader } = (sock as any).data;
        const frames = reader.push(new Uint8Array(chunk));
        if (!frames) { c.close(); (sock as any).data.onClose(); return; }
        for (const f of frames) onFrame(c, f);
      },
      drain(sock) { (sock as any).data.c.out.drain(); },
      close(sock) { (sock as any).data?.onClose(); },
      error(sock) { (sock as any).data?.onClose(); },
    },
  });
  try { chmodSync(path, 0o600); ino = statSync(path).ino; } catch {}
  return { stop, sock: path, terms };
}

export const concat = (parts: Uint8Array[]) => {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** `noop term-holder [--sock <path>]`: hidden subcommand, runs until its shells and clients are gone. */
export async function termHolderMain(args: string[]): Promise<void> {
  const i = args.indexOf("--sock");
  const sock = i >= 0 ? args[i + 1] : undefined;
  const j = args.indexOf("--detach-ms"), k = args.indexOf("--osc-cooldown-ms");
  const h = await startHolder({ sock, detachMs: j >= 0 ? Number(args[j + 1]) || undefined : undefined, oscCooldownMs: k >= 0 ? (Number.isFinite(Number(args[k + 1])) && Number(args[k + 1]) >= 0 ? Number(args[k + 1]) : undefined) : undefined, onExit: () => setTimeout(() => process.exit(0), 50) });
  if (!h) process.exit(0); // another holder owns the socket
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => h!.stop());
  process.on("SIGHUP", () => {}); // our own session: a hang-up of whatever started us is not a reason to end the shells
}
