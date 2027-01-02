// Remote terminal, machine side (the Worker half is cloud/src/term.ts): lets the owner open a shell in this machine's
// Home folder from the web client or the app. Off by default. It is switched on for this machine by `[terminal] enabled = true`
// in config.local.toml, or by the owner in the app (Settings → Machines, behind a fresh 2FA code), which saves
// `terminal.hosts.<this machine> = true` in settings.json. `[terminal] enabled = false` in config.local.toml (not the shared config.toml) vetoes both: a
// machine that must never offer a shell says so itself. The daemon re-reads this every few seconds (superviseTerm).
//
//   1. one hibernating socket to /api/term/host (the Worker answers our "ping" without waking up, so idle costs nothing);
//   2. the owner opens a terminal → the Worker sends {"type":"open",id,cols,rows} on it;
//   3. we dial /api/term/pipe?id=<id> and start the shell on a pty in $HOME (or in the folder `open` asks for: see termCwd); binary frames are the pty's bytes both ways,
//      text frames are {"type":"resize",cols,rows} in, {"type":"ready"|"exit",…} out;
//   4. closing the pipe (or 30 min without input, or 12 hours) only detaches: the shell keeps running and the next open with the
//      same `term` id repaints it from its screen. It ends when it exits, on {"type":"kill"}, after 12 h unattended,
//      or when the terminal is switched off.
//
// The ptys and their screens are NOT held by the daemon but by the Term Holder (src/term-holder.ts), a detached background
// process this file talks to over a Unix socket (HOME_DIR/run/term-holder.sock). So a daemon restart or an upgrade of the
// binary only detaches: the new daemon connects to the same socket and the same `term` id gets its shell back.
// Switching the terminal off is different: that destroys every shell (destroyAll) and the holder exits.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { type Cfg, configuredWorkDirs } from "./core";
import { notify } from "./notify";
import { hubWsHeaders } from "./hub";
import { selfCommand } from "./self";
import { CTL, DETACH_MS, OSC_COOLDOWN_MS, HOLDER_PROTOCOL, FrameReader, IN, MAX_TERMS, OUT, Out, RING, TERM_ID, ctlFrame, dataFrame, holderSocketPath, parseCtl, pushRing, size, splitData, spawnPty, type SpawnPty, type Pty, type TermNotice } from "./term-holder";
import { localCheckout, workspaceName, workspaceRoot } from "./workspaces";

export { DETACH_MS, MAX_TERMS, RING, pushRing, spawnPty };
export type { SpawnPty, Pty, TermNotice };
export const MAX_SESSIONS = 4;
export const IDLE_MS = 30 * 60_000;
export const MAX_MS = 12 * 3600_000;
/** Output is batched this long before it is sent: a frame costs the Worker 1/20 of a request (AGENTS.md budget). */
export const BATCH_MS = 25;
export const FRAME = 48 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;


/** Is this machine to offer a terminal? `veto` (loadConfig: `enabled = false` in this machine's own config.local.toml) beats the app's switch. */
export const termEnabled = (cfg: Cfg, host?: string) =>
  cfg.terminal?.veto === true ? false : cfg.terminal?.enabled === true || (!!host && cfg.terminal?.hosts?.[host] === true);
export const termBase = (cfg: Cfg) => String(cfg.cloud?.url ?? "").replace(/\/$/, "");

/** The shell's environment: ours without Noop's own credentials (a pasted `env` should not show the machine key). */
export function shellEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v != null && !/^(NOOP_|HUB_|SECRETS_KEK)/.test(k)) out[k] = v;
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  return out;
}

export const pickShell = (cfg: Cfg, env: Record<string, string | undefined> = process.env) =>
  String(cfg.terminal?.shell || env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"));

interface Attached { send(b: Uint8Array): void; drain(): void; text(o: unknown): void; end(why: string): void }
interface AttachReq { tid: string; cols: number; rows: number; shell: string; cwd: string; env: Record<string, string> }

const BAD_HOLDER = /different version|did not answer/;
const expand = (p: string, home: string) => resolve(p.replace(/^~(?=$|\/)/, home));
const real = (p: string) => { try { return realpathSync(p); } catch { return ""; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const TASK = /^[A-Za-z0-9._-]{1,64}$/;

/** Where a new shell starts. `open.task` (+ `repo`): that task's workspace under the workspace root, else the repo's main checkout;
 *  `open.cwd`: a folder. Either way the real path (symlinks and `..` resolved) must be an existing directory inside Home, the
 *  workspace root or a `[resources].work_dirs` entry; anything else, or nothing asked, is Home. `fellBack` says a request was not honoured. */
export function termCwd(cfg: Cfg, open: { cwd?: unknown; task?: unknown; repo?: unknown }, home = homedir()): { dir: string; fellBack: boolean } {
  const roots = [home, workspaceRoot(cfg, home), ...configuredWorkDirs(cfg).map((d) => expand(String(d), home))].map(real).filter(Boolean);
  const allowed = (p: string) => { const r = real(p); return r && isDir(r) && roots.some((root) => r === root || r.startsWith(root.endsWith(sep) ? root : root + sep)) ? r : ""; };
  const text = (v: unknown) => (typeof v === "string" && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v) ? v : "");
  const task = text(open.task), repo = text(open.repo), cwd = text(open.cwd);
  const want = !!(open.task || open.cwd);
  const found = (() => {
    if (open.task) {
      if (!TASK.test(task)) return "";
      const root = workspaceRoot(cfg, home);
      const direct = repo ? allowed(join(root, workspaceName(repo, task))) : "";
      if (direct) return direct;
      if (!repo) { // no repo named: the one folder "<repo>-<task>" in the workspace root
        let names: string[] = []; try { names = readdirSync(root).filter((n) => n.endsWith(`-${task}`)); } catch {}
        const hits = names.map((n) => allowed(join(root, n))).filter(Boolean);
        if (hits.length === 1) return hits[0];
      }
      if (!repo) return "";
      const co = localCheckout(repo, cfg);
      return !/^[~/]/.test(repo) && co === resolve(repo) ? "" : allowed(co); // "no checkout found" comes back as a path relative to the daemon's own folder: not a place // the worktree is gone: the repo's own checkout
    }
    return cwd ? allowed(expand(cwd, home)) : "";
  })();
  return { dir: found || home, fellBack: want && !found };
}


/** The daemon's side of the Term Holder socket: one connection, shared by all sessions. */
export class HolderLink {
  private sock: { write(d: Uint8Array): number; end(): void } | null = null;
  private out: Out | null = null;
  private connecting: Promise<void> | null = null;
  /** The session currently looking at each shell. */
  readonly at = new Map<string, Attached>();
  private waiting = new Map<number, (m: any) => void>();
  private rid = 0;
  private hello: ((m: any) => void) | null = null;
  constructor(readonly path: string = holderSocketPath(), private spawnHolder: (path: string, detachMs?: number, oscCooldownMs?: number) => void = defaultSpawnHolder, private detachMs?: number, private oscCooldownMs?: number, private onNotice: (n: TermNotice) => void = () => {}) {}

  private async dial(check = true): Promise<void> {
    const reader = new FrameReader();
    const link = this;
    const sock = await Bun.connect({ unix: this.path, socket: {
      open() {},
      data(_s, chunk) {
        const frames = reader.push(new Uint8Array(chunk));
        if (!frames) { link.lost(sock); return; }
        for (const f of frames) link.onFrame(f);
      },
      drain() { link.out?.drain(); },
      close() { link.lost(sock); },
      error() { link.lost(sock); },
    } });
    this.sock = sock; this.out = new Out(sock, () => { try { sock.end(); } catch {} this.lost(sock); });
    if (!check) return; // destroyAll: that op is the same in every version
    // the holder must speak our protocol: an older one that is still holding shells cannot be replaced without losing them
    const v = await new Promise<any>((res) => { this.hello = res; this.out!.send(ctlFrame({ op: "hello" })); setTimeout(() => res(null), 5000).unref?.(); });
    this.hello = null;
    if (v?.lost) throw new Error("the connection to the terminal holder closed"); // a holder that was exiting: not a bad one, start a new one
    if (v?.v !== HOLDER_PROTOCOL) { try { sock.end(); } catch {} this.sock = null; this.out = null; throw new Error(v ? "the terminal holder is a different version; end its shells (switch the terminal off and on) to update it" : "the terminal holder did not answer"); }
  }

  /** Connect to the holder, starting one (detached) when none is listening. */
  connect(spawn = true, check = spawn): Promise<void> {
    if (this.sock) return Promise.resolve();
    return this.connecting ??= (async () => {
      try {
        if (Buffer.byteLength(this.path) > 100) throw new Error("the terminal holder socket path is too long for a Unix socket: " + this.path);
        try { await this.dial(check); return; } catch (e) { if (BAD_HOLDER.test(String((e as Error).message))) throw e; } // else nothing listens (yet)
        if (!spawn) throw new Error("no terminal holder is listening");
        this.spawnHolder(this.path, this.detachMs, this.oscCooldownMs);
        let last: unknown;
        for (let i = 0; i < 100; i++) {
          await Bun.sleep(i < 10 ? 30 : 100);
          try { await this.dial(); return; } catch (e) { last = e; if (BAD_HOLDER.test(String((e as Error).message))) throw e; }
        }
        throw new Error(`the terminal holder did not start (${String((last as Error)?.message ?? last)})`);
      } finally { this.connecting = null; }
    })();
  }

  private lost(sock: unknown) {
    if (this.sock !== sock) return;
    this.sock = null; this.out = null;
    const ended = [...this.at.values()];
    this.at.clear();
    this.hello?.({ lost: true });
    for (const [, r] of this.waiting) r({ error: "the terminal holder went away" });
    this.waiting.clear();
    for (const a of ended) a.end("holder lost");
  }

  private onFrame(f: { kind: number; body: Uint8Array }) {
    if (f.kind === OUT) {
      const { tid, bytes } = splitData(f.body);
      this.at.get(tid)?.send(bytes);
      return;
    }
    if (f.kind !== CTL) return;
    const d = parseCtl(f.body);
    if (!d) return;
    if (d.op === "hello") this.hello?.(d);
    else if (d.op === "attached") {
      const r = this.waiting.get(d.rid); this.waiting.delete(d.rid);
      if (d.resumed) this.at.get(d.tid)?.text({ type: "resumed" }); // before the repaint that follows in the stream
      r?.(d);
    }
    else if (d.op === "notice") { // a detached shell's OSC 7501/9/777 reminder (src/term-osc.ts)
      if (typeof d.tid === "string" && typeof d.text === "string") try { this.onNotice({ tid: d.tid, text: d.text, app: typeof d.app === "string" ? d.app : undefined, state: typeof d.state === "string" ? d.state : undefined }); } catch {}
    }
    else if (d.op === "exit") {
      const a = this.at.get(d.tid);
      this.at.delete(d.tid);
      if (a) { a.drain(); a.text({ type: "exit", code: d.code }); a.end("exited"); }
    }
  }

  /** Attach `me` to the shell `req.tid` (a new one when none runs under that id). Resolves with whether it was resumed. */
  async attach(req: AttachReq, me: Attached): Promise<{ resumed: boolean }> {
    // `me` is registered first, so a window closed while the holder is still being reached detaches properly
    const prev = this.at.get(req.tid);
    this.at.set(req.tid, me);
    prev?.end("taken over by another window");
    const rid = ++this.rid;
    try {
      await this.connect();
      const reply = new Promise<any>((res) => { this.waiting.set(rid, res); setTimeout(() => res({ error: "the terminal holder did not answer" }), 10_000).unref?.(); });
      this.out!.send(ctlFrame({ op: "attach", rid, ...req }));
      const r = await reply;
      this.waiting.delete(rid);
      if (r.error) throw new Error(r.error);
      if (this.at.get(req.tid) !== me && !this.at.has(req.tid)) this.ctl({ op: "detach", tid: req.tid }); // closed meanwhile: the holder bound the shell to us
      return { resumed: !!r.resumed };
    } catch (e) { if (this.at.get(req.tid) === me) this.at.delete(req.tid); throw e; }
  }
  private ctl(o: unknown) { try { this.out?.send(ctlFrame(o)); } catch {} }
  write(tid: string, b: Uint8Array) { try { this.out?.send(dataFrame(IN, tid, b)); } catch {} }
  resize(tid: string, cols: number, rows: number) { this.ctl({ op: "resize", tid, cols, rows }); }
  kill(tid: string) { this.ctl({ op: "kill", tid }); }
  /** `me` stops looking at the shell; the shell keeps running. */
  detach(tid: string, me: Attached) { if (this.at.get(tid) === me) { this.at.delete(tid); this.ctl({ op: "detach", tid }); } }
  /** Let go of the connection; the holder and its shells stay. */
  close() { const s = this.sock; this.sock = null; this.out = null; this.at.clear(); try { s?.end(); } catch {} }
  /** End every shell and let the holder exit (the terminal was switched off). Works without a connection too: a holder that
   *  outlived the daemon is found by its socket. */
  async destroyAll(): Promise<void> {
    if (!this.sock && !existsSync(this.path)) return;
    try { await this.connect(false); } catch { return; }
    this.ctl({ op: "destroyAll" });
    await Bun.sleep(30); // let the frame leave before the socket closes
    this.close();
  }
}

/** Start `noop term-holder` detached (its own session), so it survives this daemon's restart. */
function defaultSpawnHolder(path: string, detachMs?: number, oscCooldownMs?: number) {
  // the holder never needs Noop's credentials (its shells get an explicit environment), only where its data lives
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && (!/^(NOOP_|HUB_)/.test(k) || ["NOOP_HOME", "HUB_DATA", "HUB_SYNC"].includes(k))) env[k] = v;
  const proc = Bun.spawn(selfCommand("term-holder", "--sock", path, ...(detachMs ? ["--detach-ms", String(detachMs)] : []), ...(oscCooldownMs !== undefined ? ["--osc-cooldown-ms", String(oscCooldownMs)] : [])), { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env, windowsHide: true });
  proc.unref();
}

type Env = { wsBase: string; token: string; host: string; link: HolderLink; cfg: Cfg; cwd: string; shell: string; idleMs: number; maxMs: number };

/** One attach: dial the pipe the Worker is waiting on, then wire it to a shell held by the Term Holder (a new one, or the one
 *  `open.term` names if it is still running). Closing the pipe detaches; the shell itself ends when it exits, after `detachMs`
 *  unattended, or on {"type":"kill"}. Returns a function that detaches it. */
export function serveSession(o: Env, open: { id: unknown; cols?: unknown; rows?: unknown; term?: unknown; cwd?: unknown; task?: unknown; repo?: unknown }, onDone: () => void): () => void {
  const id = String(open.id ?? "");
  if (!/^[0-9a-f]{32}$/.test(id)) { onDone(); return () => {}; }
  const tid = TERM_ID.test(String(open.term ?? "")) ? String(open.term) : id;
  const pipeUrl = `${o.wsBase}/api/term/pipe?id=${id}`;
  const ws = new WebSocket(pipeUrl, { headers: hubWsHeaders(o.cfg, pipeUrl, { "x-noop-host": o.host }, { token: o.token }) } as any);
  ws.binaryType = "arraybuffer";
  let attached = false, ended = false, queue: Uint8Array[] = [], queued = 0, timer: ReturnType<typeof setTimeout> | null = null, lastFlush = 0;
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
    o.link.detach(tid, me); // the shell stays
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
    // only a NEW shell picks its folder (the holder ignores cwd for one that is still running)
    const where = open.task || open.cwd ? termCwd(o.cfg, open, o.cwd) : { dir: o.cwd, fellBack: false };
    o.link.attach({ tid, cols, rows, shell: o.shell, cwd: where.dir, env: shellEnv() }, me).then(() => {
      if (ended) return;
      attached = true;
      if (open.task || open.cwd) me.text({ type: "cwd", dir: where.dir, fellBack: where.fellBack });
      for (const d of early.splice(0)) handle(d);
    }, (err) => {
      me.text({ type: "exit", code: 127, error: String((err as Error).message ?? err).slice(0, 200) });
      end("spawn failed");
    });
  };
  // what the owner types before the holder has answered the attach waits here (the Worker pairs the sockets first)
  const early: unknown[] = [];
  ws.onmessage = (m) => {
    if (ended) return;
    if (!attached) { if (early.length < 1000) early.push(m.data); return; }
    handle(m.data);
  };
  function handle(data: unknown) {
    if (ended || o.link.at.get(tid) !== me) return;
    const m = { data };
    if (typeof m.data === "string") { // control: a resize or kill; "pong" and anything else is ignored
      let d: any; try { d = JSON.parse(m.data); } catch { return; }
      if (d?.type === "resize") o.link.resize(tid, size(d.cols, 10, 500, 80), size(d.rows, 3, 200, 24));
      else if (d?.type === "kill") o.link.kill(tid); // the holder's exit report then ends this attach
      return;
    }
    lastInput = Date.now();
    o.link.write(tid, new Uint8Array(m.data as ArrayBuffer));
  }
  ws.onclose = () => end("closed");
  ws.onerror = () => end("error");
  return () => end("stopped");
}

/** What startTermHost returns. Calling it ends every shell (the terminal is switched off); `detach()` only lets go, for a daemon
 *  that is stopping or restarting: the Term Holder keeps the shells and the next daemon picks them up by their `term` id. */
export type TermStop = (() => void) & { detach(): void; destroy(): Promise<void> };

/** Keep the control socket to the Worker open and answer its "open" requests. Returns a stop function (tests; the daemon never stops it). */
export function startTermHost(cfg: Cfg, host: string, opts: { sock?: string; spawnHolder?: (path: string, detachMs?: number, oscCooldownMs?: number) => void; detachMs?: number; idleMs?: number; maxMs?: number; onNotice?: (n: TermNotice & { host: string }) => void; oscCooldownMs?: number } = {}): TermStop | null {
  if (!termEnabled(cfg, host)) return null;
  if (process.platform === "win32") { console.log("terminal: not supported on Windows yet"); return null; }
  if (!termBase(cfg) || !cfg.server?.token) return null;
  const base = termBase(cfg).replace(/^http/i, "ws");
  // the machine key goes over this socket and the relay is not authenticated any other way: no plaintext off this machine
  if (!/^wss:\/\//i.test(base) && !/^ws:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(base)) { console.log("terminal: refused, the Worker address must be https:// (plain http only for localhost)"); return null; }
  // reminders go through the ordinary notice path (chat timeline + phone push); event-driven, no change to the Worker protocol
  const onNotice = opts.onNotice ?? ((n: TermNotice & { host: string }) => { void notify(`Terminal on ${n.host}: ${n.text.replace(/[<>@]/g, "")}`, cfg, { kind: "notice" }).catch(() => {}); });
  const link = new HolderLink(opts.sock, opts.spawnHolder, opts.detachMs, opts.oscCooldownMs, (n) => onNotice({ ...n, host }));
  const env: Env = { wsBase: base, token: cfg.server.token, host, link, cfg, cwd: homedir(), shell: pickShell(cfg), idleMs: opts.idleMs ?? IDLE_MS, maxMs: opts.maxMs ?? MAX_MS };
  const live = new Set<() => void>();
  let backoff = 5_000, stopped = false, current: WebSocket | null = null;
  const connect = () => {
    if (stopped) return;
    const hostUrl = `${base}/api/term/host`;
    const ws = new WebSocket(hostUrl, { headers: hubWsHeaders(cfg, hostUrl, { "x-noop-host": host }, { token: env.token }) } as any);
    current = ws;
    let ping: ReturnType<typeof setInterval> | undefined, pong = Date.now();
    ws.onopen = () => {
      backoff = 5_000; pong = Date.now();
      ping = setInterval(() => { if (Date.now() - pong > 150_000) ws.close(); else try { ws.send("ping"); } catch {} }, 60_000);
    };
    ws.onmessage = (m) => {
      pong = Date.now();
      let d: any; try { d = JSON.parse(String(m.data)); } catch { return; }
      if (d?.type === "probe") { try { ws.send(JSON.stringify({ type: "probe-ack", n: d.n })); } catch {} return; } // the Worker asks whether this socket is alive before it lets another take our name
      if (d?.type !== "open" || live.size >= MAX_SESSIONS) return;
      let stop: () => void = () => {};
      stop = serveSession(env, d, () => live.delete(stop));
      live.add(stop);
    };
    ws.onclose = () => { clearInterval(ping); if (!stopped) { setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 5 * 60_000); } };
    ws.onerror = () => {};
  };
  // a holder that outlived the previous daemon keeps its shells: reconnect now so their reminders reach us before any terminal opens
  if (existsSync(link.path)) void link.connect(false, true).catch(() => {});
  connect();
  console.log(`terminal: offered to the owner via ${termBase(cfg)} (shell ${env.shell}, cwd ${env.cwd})`);
  const halt = () => { stopped = true; current?.close(); for (const s of [...live]) s(); };
  const detach = () => { halt(); link.close(); };
  const destroy = async () => { halt(); await link.destroyAll(); };
  return Object.assign(() => void destroy(), { detach, destroy });
}

/** Follow the setting while the daemon runs: switching the terminal on or off in the app starts or stops the offer (and any
 *  open shells) within `everyMs`, no restart. Returns a stop function that only lets go (the shells stay for the next daemon). */
export function superviseTerm(host: string, o: { load: () => Cfg; start?: typeof startTermHost; everyMs?: number; log?: (s: string) => void; sock?: string }): () => void {
  const start = o.start ?? ((c: Cfg, h: string) => startTermHost(c, h, { sock: o.sock })), log = o.log ?? console.log;
  let stop: ReturnType<typeof startTermHost> | (() => void) = null as any, want = false, first = true;
  const tick = () => {
    let cfg: Cfg; try { cfg = o.load(); } catch { return; } // a half-written config: keep what we have
    const now = termEnabled(cfg, host);
    const wasFirst = first; first = false;
    if (now === want) {
      // a holder left over from before this daemon started (terminal switched off meanwhile) must not keep shells alive
      if (!now && wasFirst && !o.start) void new HolderLink(o.sock).destroyAll().catch(() => {});
      return;
    }
    want = now;
    if (now) { stop = start(cfg, host) as any; want = !!stop; } // a start that was refused (no Worker address yet) is tried again next time
    else { (stop as any)?.(); stop = null as any; log("terminal: switched off, open shells closed"); }
  };
  tick();
  const t = setInterval(tick, o.everyMs ?? 10_000);
  return () => { clearInterval(t); const s: any = stop; if (s) (s.detach ?? s)(); stop = null as any; };
}
