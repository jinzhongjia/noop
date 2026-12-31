// Warm `opencode serve` shared by the chat brain's OpenCode turns: the server starts ahead of the first message and
// stays up, so a turn only pays for the model call instead of spawning the CLI each time.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Cfg, HOME_DIR, loadConfig, unshim, which } from "./core";
import { prioritized } from "./priority";

export type OpenCodeEndpoint = { url: string; password: string };

export interface WarmOpenCodeHandle {
  warm(): void;
  endpoint(waitMs?: number): Promise<OpenCodeEndpoint | null>;
  shutdown(): void;
}

type ServerState = {
  gen: number;
  proc: ReturnType<typeof Bun.spawn>;
  password: string;
  readyUrl?: string;
  exited: boolean;
  settled: boolean;
  readyPromise: Promise<string | null>;
  resolveReady: (url: string | null) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const DEFAULT_COMMAND = ["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"];

export class OpenCodeWarmServer implements WarmOpenCodeHandle {
  private opts: { command?: string[]; startupTimeoutMs?: number; cfg?: () => Cfg; cwd?: string };
  private current: ServerState | null = null;
  private gen = 0;
  private closing = false;

  constructor(opts?: { command?: string[]; startupTimeoutMs?: number; cfg?: () => Cfg; cwd?: string }) {
    this.opts = opts ?? {};
  }

  warm(): void {
    if (this.closing) return;
    const cur = this.current;
    if (cur && !cur.exited && cur.proc.exitCode === null) return;
    const custom = this.opts.command?.length ? this.opts.command : undefined;
    if (!custom && !which("opencode")) return;
    const cfg = this.opts.cfg ?? loadConfig;
    const cmd = custom ?? prioritized(unshim(DEFAULT_COMMAND), cfg());
    const cwd = this.opts.cwd ?? join(HOME_DIR, "brain");
    mkdirSync(cwd, { recursive: true });
    const password = crypto.randomUUID();
    const detached = process.platform !== "win32";
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(cmd, {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached,
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
      });
    } catch { return; }
    const gen = ++this.gen;
    let resolvePromise!: (url: string | null) => void;
    const readyPromise = new Promise<string | null>((resolve) => { resolvePromise = resolve; });
    let state!: ServerState;
    const settle = (url: string | null) => {
      if (state.settled) return;
      state.settled = true;
      if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
      resolvePromise(url);
    };
    state = { gen, proc, password, exited: false, settled: false, readyPromise, resolveReady: settle };
    this.current = state;
    const signal = (sig: NodeJS.Signals) => {
      try { if (detached && proc.pid) process.kill(-proc.pid, sig); else proc.kill(sig); }
      catch { try { proc.kill(sig); } catch {} }
    };
    const announce = (url: string) => {
      state.readyUrl = url;
      settle(url);
      void fetch(`${url}/provider`, {
        headers: { Authorization: "Basic " + btoa(`opencode:${password}`) },
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
    };
    const drain = async (stream: ReadableStream<Uint8Array> | null | undefined) => {
      if (!stream) return;
      const dec = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of stream as ReadableStream<Uint8Array>) {
          if (state.readyUrl) continue;
          buf = (buf + dec.decode(chunk, { stream: true })).slice(-4096);
          const match = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (match) announce(match[0]);
        }
      } catch {}
    };
    void drain(proc.stdout as ReadableStream<Uint8Array> | null);
    void drain(proc.stderr as ReadableStream<Uint8Array> | null);
    const startupTimeoutMs = this.opts.startupTimeoutMs ?? 10_000;
    state.timer = setTimeout(() => {
      if (state.readyUrl) return;
      settle(null);
      signal("SIGTERM");
      const kill = setTimeout(() => signal("SIGKILL"), 2000);
      kill.unref();
    }, startupTimeoutMs);
    state.timer.unref?.();
    void proc.exited.then(() => {
      state.exited = true;
      if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
      settle(null);
      if (this.current === state) this.current = null;
    });
  }

  async endpoint(waitMs = 2500): Promise<OpenCodeEndpoint | null> {
    try {
      if (!this.current) this.warm();
      const cur = this.current;
      if (!cur) return null;
      if (cur.readyUrl && !cur.exited && cur.proc.exitCode === null) return { url: cur.readyUrl, password: cur.password };
      const url = await Promise.race([
        cur.readyPromise.catch(() => null),
        Bun.sleep(waitMs).then(() => null),
      ]);
      if (!url || this.current !== cur || cur.exited || cur.proc.exitCode !== null) return null;
      return { url, password: cur.password };
    } catch { return null; }
  }

  shutdown(): void {
    this.closing = true;
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    if (cur.timer) { clearTimeout(cur.timer); cur.timer = undefined; }
    cur.resolveReady(null);
    const detached = process.platform !== "win32";
    const signal = (sig: NodeJS.Signals) => {
      try { if (detached && cur.proc.pid) process.kill(-cur.proc.pid, sig); else cur.proc.kill(sig); }
      catch { try { cur.proc.kill(sig); } catch {} }
    };
    signal("SIGTERM");
    const kill = setTimeout(() => signal("SIGKILL"), 2000);
    kill.unref();
  }
}
