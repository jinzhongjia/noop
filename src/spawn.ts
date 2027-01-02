// Bounded subprocess execution: every daemon spawn runs in its own process group on POSIX so a timeout kills the whole
// tree (SIGTERM, grace, SIGKILL), and a deadline always settles even when a stray child keeps the pipes open.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type SpawnResult = { code: number; out: string; err: string; timedOut: boolean; killed?: boolean };

export type SpawnBoundedOpts = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Text or bytes written to stdin before the stream closes; "ignore" (default) leaves stdin open to /dev/null. */
  stdin?: string | Uint8Array | "ignore" | "pipe";
  timeoutMs?: number;
  /** Grace period between SIGTERM and SIGKILL (and between SIGKILL and giving up on the pipes). */
  graceMs?: number;
  /** Receives decoded stdout/stderr chunks as they arrive. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Called right after the spawn so the caller can track/kill the live process (e.g. task cancellation). */
  onSpawn?: (info: { pid: number; kill: (sig?: NodeJS.Signals | number) => void; proc: ReturnType<typeof Bun.spawn> }) => void;
  /** Ignore output writes on Windows shims; on by default. */
  unshim?: boolean;
};

/** The argv to spawn for `cmd`. On Windows an npm-installed CLI (`codex`) is a `.cmd` shim, and Bun refuses to pass an
 *  argument holding `"` (the TOML strings of `-c approval_policy="never"` or an MCP server) through cmd.exe, so every
 *  Codex run crashed before it started. Run the shim's Node entry point directly instead; anything else is unchanged. */
export function unshim(cmd: string[], platform: string = process.platform, find: (bin: string) => string | null = findBin): string[] {
  if (platform !== "win32" || !cmd.length) return cmd;
  const bin = find(cmd[0]!);
  if (!bin || !/\.(cmd|bat)$/i.test(bin)) return cmd;
  let text = "";
  try { text = readFileSync(bin, "utf8"); } catch { return cmd; }
  const entry = text.match(/"%(?:dp0%|~dp0)\\?([^"%]+\.[cm]?js)"/i)?.[1];
  if (!entry) return cmd;
  const dir = dirname(bin);
  const node = existsSync(join(dir, "node.exe")) ? join(dir, "node.exe") : find("node") ?? "node";
  return [node, join(dir, entry), ...cmd.slice(1)];
}

export const findBin = (bin: string): string | null =>
  Bun.which(bin, process.env.PATH !== undefined ? { PATH: process.env.PATH } : undefined);

/** Kill a POSIX process group (or a single process elsewhere), ignoring an already-dead target. */
export function killTree(proc: ReturnType<typeof Bun.spawn>, sig: NodeJS.Signals | number = "SIGKILL") {
  if (process.platform !== "win32") {
    try { process.kill(-proc.pid, sig); return; } catch {}
  }
  try { proc.kill(sig); } catch {}
}

/** Spawn `cmd`, always resolving: on timeout the process group gets SIGTERM, then SIGKILL after `graceMs`, and the
 *  promise settles even if a stray descendant keeps stdout/stderr open. */
export async function spawnBounded(cmd: string[], opts: SpawnBoundedOpts = {}): Promise<SpawnResult> {
  const argv = opts.unshim === false ? cmd : unshim(cmd);
  const usesStdinPipe = opts.stdin !== undefined && opts.stdin !== "ignore" && opts.stdin !== "pipe";
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env as Record<string, string> | undefined,
    stdin: usesStdinPipe ? "pipe" : opts.stdin === "pipe" ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // POSIX: own process group so a timeout can kill the whole tree (shell wrappers, helpers they started)
    detached: process.platform !== "win32",
  });
  opts.onSpawn?.({ pid: proc.pid, kill: (sig) => killTree(proc, sig), proc });

  if (usesStdinPipe) {
    try {
      const sink = proc.stdin as import("bun").FileSink;
      sink.write(opts.stdin as string | Uint8Array);
      sink.flush?.();
      sink.end();
    } catch {}
  }

  const decOut = new TextDecoder();
  const decErr = new TextDecoder();
  let out = "", err = "";
  const readStream = async (stream: ReadableStream<Uint8Array> | null, onChunk: ((c: string) => void) | undefined, dec: TextDecoder, sink: (s: string) => void) => {
    if (!stream) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const t = dec.decode(value, { stream: true });
        if (t) { sink(t); onChunk?.(t); }
      }
      const tail = dec.decode();
      if (tail) { sink(tail); onChunk?.(tail); }
    } catch {}
  };

  let timedOut = false, killed = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined, deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: (() => void) | undefined;
  const abandoned = new Promise<"abandoned">((resolve) => { giveUp = () => resolve("abandoned"); });
  const deadline = opts.timeoutMs !== undefined
    ? new Promise<"timeout">((resolve) => {
      const grace = opts.graceMs ?? 5000;
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        try { killTree(proc, "SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          killed = true;
          try { killTree(proc, "SIGKILL"); } catch {}
          setTimeout(() => giveUp?.(), grace).unref?.();
        }, grace);
      }, Math.max(0, opts.timeoutMs!));
    })
    : null;
  // Timers above must not keep a short-lived CLI process alive after it ends; the deadline still fires while we await.
  const ended = (async () => {
    const [_, __, code] = await Promise.all([
      readStream(proc.stdout as ReadableStream<Uint8Array> | null, opts.onStdout, decOut, (s) => { out += s; }),
      readStream(proc.stderr as ReadableStream<Uint8Array> | null, opts.onStderr, decErr, (s) => { err += s; }),
      proc.exited,
    ]);
    return { code, out, err, timedOut };
  })();
  try {
    if (!deadline) return await ended;
    const winner = await Promise.race([ended, deadline, abandoned]);
    if (typeof winner === "string") return { code: 124, out, err, timedOut: true, ...(killed ? { killed: true } : {}) };
    return { ...winner, ...(timedOut ? { timedOut: true } : {}), ...(killed ? { killed: true } : {}) };
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/** A helper for code that only needs the combined text output and a timeout. */
export async function runCapture(cmd: string[], opts: SpawnBoundedOpts & { timeoutMs?: number } = {}): Promise<SpawnResult> {
  return spawnBounded(cmd, opts);
}
