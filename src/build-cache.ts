// Cross-task Cargo build cache and sccache wiring: keep incremental artifacts alive between tasks instead of copying
// or rebuilding `target/` from scratch each run.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Cfg } from "./core";

const expand = (p: string, home = homedir()) => resolve(p.replace(/^~(?=$|\/)/, home));

/** Shared Cargo build cache root: `[resources].cargo_cache_dir`, default ~/.noop/cache/cargo. */
export const cargoCacheRoot = (cfg: Cfg, home = homedir()): string =>
  expand(cfg.resources?.cargo_cache_dir ?? "~/.noop/cache/cargo", home);

/** sccache env for a run, unless disabled or the user already chose a RUSTC_WRAPPER. */
export function sccacheEnv(cfg: Cfg, env: Record<string, string | undefined> = process.env, which: (bin: string) => string | null = Bun.which): Record<string, string> {
  if (cfg.resources?.sccache === false || env.RUSTC_WRAPPER) return {};
  const bin = which("sccache");
  return bin ? { RUSTC_WRAPPER: bin } : {};
}

const sanitizeSlug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

function withPoolLock<T>(repoDir: string, fn: () => T): T {
  mkdirSync(repoDir, { recursive: true });
  const lock = join(repoDir, ".pool.lock"), pidFile = join(lock, "pid");
  const me = String(process.pid);
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      try { writeFileSync(pidFile, me); } catch {}
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        let holder = "";
        try { holder = readFileSync(pidFile, "utf8").trim(); } catch {}
        const old = Date.now() - statSync(lock).mtimeMs > 10 * 60_000;
        if ((holder && !pidAlive(Number(holder))) || (!holder && old) || i >= 400) {
          let now = ""; try { now = readFileSync(pidFile, "utf8").trim(); } catch {}
          if (now === holder) { rmSync(lock, { recursive: true, force: true }); continue; }
        }
      } catch {}
      Bun.sleepSync(25);
    }
  }
  try { return fn(); }
  finally {
    try {
      let holder = "";
      try { holder = readFileSync(pidFile, "utf8").trim(); } catch {}
      if (!holder || holder === me) rmSync(lock, { recursive: true, force: true });
    } catch {}
  }
}

export type CargoLease = {
  dir: string;
  leaseFile: string;
  repoKey: string;
  taskId: string;
  pid: number;
};

function readLease(file: string): { pid?: number; taskId?: string; acquiredAt?: string } | null {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/** Take the lowest free Cargo target slot for a repo (or null when every slot is busy). */
export function acquireCargoTarget(repoKey: string, taskId: string, cfg: Cfg, home = homedir()): CargoLease | null {
  const slug = sanitizeSlug(repoKey);
  const repoDir = join(cargoCacheRoot(cfg, home), slug);
  const maxSlots = Math.max(4, Number(cfg.host?.max_parallel) || 4);
  return withPoolLock(repoDir, () => {
    for (let i = 0; i < maxSlots; i++) {
      const dir = join(repoDir, `slot-${i}`);
      const leaseFile = `${dir}.lease.json`;
      let free = !existsSync(leaseFile);
      if (!free) {
        const lease = readLease(leaseFile);
        if (!lease || !lease.pid || !pidAlive(lease.pid)) {
          try { unlinkSync(leaseFile); } catch {}
          free = true;
        }
      }
      if (!free) continue;
      mkdirSync(dir, { recursive: true });
      const pid = process.pid;
      writeFileSync(leaseFile, JSON.stringify({ pid, taskId, acquiredAt: new Date().toISOString() }));
      return { dir, leaseFile, repoKey, taskId, pid };
    }
    return null;
  });
}

/** Release a slot lease (only when still owned by this task/pid), leaving its compiled artifacts intact. */
export function releaseCargoTarget(lease: CargoLease): void {
  if (!lease?.leaseFile) return;
  const repoDir = join(lease.dir, "..");
  try {
    withPoolLock(repoDir, () => {
      const cur = readLease(lease.leaseFile);
      if (!cur) return;
      if (cur.taskId === lease.taskId && Number(cur.pid) === lease.pid) {
        try { unlinkSync(lease.leaseFile); } catch {}
      }
    });
  } catch {}
}

/** True for a Rust workspace: shallow check at cwd, cwd/app or cwd/repo (no recursive walk). */
export function hasCargoProject(cwd: string): boolean {
  return ["", "app", "repo"].some((sub) => existsSync(join(cwd, sub, "Cargo.toml")));
}

/** Unleased Cargo target slots whose directory has not been touched for `staleDays` days. */
export function staleCargoSlots(cfg: Cfg, staleDays: number, home = homedir()): string[] {
  const root = cargoCacheRoot(cfg, home);
  if (!existsSync(root)) return [];
  const cutoff = Date.now() - staleDays * 86_400_000;
  const out: string[] = [];
  let repos: string[] = [];
  try { repos = readdirSync(root); } catch { return []; }
  for (const repo of repos) {
    const repoDir = join(root, repo);
    let entries: string[] = [];
    try { if (!statSync(repoDir).isDirectory()) continue; entries = readdirSync(repoDir); } catch { continue; }
    for (const name of entries) {
      if (!/^slot-\d+$/.test(name)) continue;
      const dir = join(repoDir, name);
      if (existsSync(`${dir}.lease.json`)) continue; // active or stale lease: leave for the next task to reclaim
      try {
        if (statSync(dir).isDirectory() && statSync(dir).mtimeMs < cutoff) out.push(dir);
      } catch {}
    }
  }
  return out;
}
