// Resource governor: telemetry, adaptive parallelism, per-agent CPU budgets, automatic disk cleanup.
// Everything here is deterministic code — agents never decide to delete things on their own.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, freemem, homedir, loadavg, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { spawnBounded } from "./spawn";
import { writeFileAtomic } from "./integrity";
import { $ } from "bun";
import { type Cfg, L, P, homeDir, journal, reqList, workDirsFor } from "./core";
import { ownerActive } from "./presence";
import { simulatorFault } from "./simulator";
import { staleCargoSlots } from "./build-cache";

export type Stats = {
  cores: number; load1: number; loadRatio: number;
  /** Share of CPU time busy (0-100) since the previous sample; null until a delta exists or where it cannot be read. */
  cpuBusyPct?: number | null;
  memFreePct: number; diskFreeGB: number; diskFreePct: number;
  memTotalGB?: number;
  /** The owner used this Mac in the last ten minutes (presence.ts). Absent = unknown, never "away". */
  ownerActive?: boolean;
};

type CpuTicks = { idle: number; total: number };

/** Share of CPU time busy between two counter snapshots (0-1), null when there is no usable delta. */
export function busyShare(prev: CpuTicks | null, cur: CpuTicks): number | null {
  if (!prev || cur.total <= prev.total) return null;
  return Math.min(1, Math.max(0, 1 - (cur.idle - prev.idle) / (cur.total - prev.total)));
}

const CPU_MIN_MS = 2000, CPU_FIRST_MS = 50;
/** Linux: the aggregate line of /proc/stat. os.cpus() also reads every core's cpufreq file (~20ms each), which costs
 *  seconds per call on a many-core host and ran at import time, slowing every CLI start. */
function procStatTicks(): CpuTicks | null {
  if (process.platform !== "linux") return null;
  try {
    const f = readFileSync("/proc/stat", "utf8").split("\n", 1)[0].trim().split(/\s+/).slice(1, 8).map(Number); // user nice sys idle iowait irq softirq
    if (f.length < 4 || f.some(Number.isNaN)) return null;
    return { idle: f[3] + (f[4] ?? 0), total: f.reduce((a, b) => a + b, 0) };
  } catch { return null; }
}
const snapCpu = (): CpuTicks => procStatTicks() ?? cpus().reduce<CpuTicks>((a, c) => {
  a.idle += c.times.idle;
  a.total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  return a;
}, { idle: 0, total: 0 });
// First sample primes the baseline; nothing runs at import time.
let cpuPrev: ({ at: number } & CpuTicks) | null = null;
let cpuBusy: number | null = null;

/** CPU busy share since the previous call, cached for minMs so a burst of samples in one dispatch loop reads one
 *  stable value. loadavg is NOT usable for this on macOS: it averages every runnable thread of every process, so a
 *  Mac with Chrome, WeChat and a chat app open reads 20-35 on 8 cores (2-4x the core count) while two thirds of the
 *  CPU is idle — and the fleet then throttles itself for load it did not create. */
export function cpuBusyShare(now = Date.now(), minMs = CPU_MIN_MS): number | null {
  if (!cpuPrev) { cpuPrev = { at: now, ...snapCpu() }; return cpuBusy; }
  const prev = cpuPrev;
  const elapsed = prev ? now - prev.at : Infinity;
  if (prev && elapsed < minMs && cpuBusy != null) return cpuBusy; // still fresh
  if (prev && elapsed < CPU_FIRST_MS) return cpuBusy; // counters have not moved enough to mean anything
  const cur = snapCpu();
  cpuPrev = { at: now, ...cur };
  const busy = busyShare(prev, cur);
  if (busy != null) cpuBusy = busy;
  return cpuBusy;
}

/** The machine's CPU pressure, 0-1: measured utilisation when it is known, else load/cores (Windows, first tick). */
export const pressureOf = (s: Stats): number => (s.cpuBusyPct == null ? s.loadRatio : s.cpuBusyPct / 100);

/** Available memory. macOS freemem() excludes inactive/purgeable/speculative pages and reads ~2% on a healthy Mac.
 *  vm_stat is refreshed asynchronously (bounded, never spawnSync in the tick) and the last value is used meanwhile. */
let vmStatBytes: number | null = null, vmStatAt = 0, vmStatRefreshing = false;
function refreshVmStat() {
  if (vmStatRefreshing) return;
  vmStatRefreshing = true;
  void spawnBounded(["vm_stat"], { timeoutMs: 2000 }).then((p) => {
    if (p.code !== 0 || p.timedOut) return;
    const out = p.out;
    const page = Number(out.match(/page size of (\d+)/)?.[1] ?? 16384);
    const n = (k: string) => Number(out.match(new RegExp(`Pages ${k}:\\s+(\\d+)`))?.[1] ?? 0);
    const v = (n("free") + n("inactive") + n("speculative") + n("purgeable")) * page;
    if (v > 0) { vmStatBytes = v; vmStatAt = Date.now(); }
  }).catch(() => {}).finally(() => { vmStatRefreshing = false; });
}
function availMem(): number {
  if (process.platform !== "darwin") return freemem();
  if (Date.now() - vmStatAt > 10_000) refreshVmStat();
  return vmStatBytes && Date.now() - vmStatAt < 120_000 ? vmStatBytes : freemem();
}

export function sample(cfg: Cfg): Stats {
  const cores = availableParallelism();
  const load1 = process.platform === "win32" ? 0 : loadavg()[0]; // Windows has no loadavg → rely on mem/disk
  const busy = cpuBusyShare();
  const fsInfo = statfsSync(cfg.resources?.disk_path ?? homedir());
  const free = fsInfo.bavail * fsInfo.bsize, total = fsInfo.blocks * fsInfo.bsize;
  return {
    cores, load1: +load1.toFixed(2), loadRatio: +(load1 / cores).toFixed(2),
    cpuBusyPct: busy == null ? null : Math.round(busy * 100),
    memFreePct: Math.round((availMem() / totalmem()) * 100),
    diskFreeGB: Math.round(free / 1e9), diskFreePct: Math.round((free / total) * 100),
    memTotalGB: Math.round(totalmem() / 1e9),
    ownerActive: ownerActive(cfg),
  };
}

/** Runs so new that the memory they will use does not show in a reading yet. Linux only: there systemd-oomd kills whole
 *  runs when memory runs out (backend/src/scope.ts), while macOS and Windows swap. */
const SETTLE_MS = 15 * 60_000;
export const settling = (started: Iterable<string | undefined>, now = Date.now(), platform: string = process.platform): number =>
  platform !== "linux" ? 0 : [...started].filter((at) => now - Date.parse(at ?? "") < SETTLE_MS).length;

/** How many agents may run concurrently right now. `fresh` of the `running` ones have not reached their memory use yet. */
export function allowedParallel(s: Stats, cfg: Cfg, running: number, fresh = 0): number {
  const r = cfg.resources ?? {};
  // An agent that builds Rust needs about 6 GB with its compilers: many cores with little memory must not start more
  // agents than fit (24 cores and 33 GB ran 8 and more, and systemd-oomd killed them all, seven times in one day).
  const fits = s.memTotalGB ? Math.floor(s.memTotalGB / (r.mem_per_agent_gb ?? 6)) : Infinity;
  let max = cfg.host?.max_parallel ?? Math.max(2, Math.min(Math.floor(s.cores / 3), fits));
  if (max <= 0) return 0; // explicitly disabled (e.g. a coordinator-only primary)
  // max_parallel is shared by the whole fleet (20 on an 8-core Mac), so it says nothing about what this Mac can carry
  // while the owner uses it. Here loadavg does count: only a reading far above a desktop's usual 1-3 per core.
  if (s.ownerActive) {
    max = Math.min(max, r.owner_parallel ?? Math.max(2, Math.min(Math.floor(s.cores / 2), fits)));
    if (max <= 0) return 0; // owner_parallel = 0 must hold through the pressure branches' minimum-one fallbacks too
    if (s.loadRatio > (r.owner_max_load ?? 4)) return Math.min(running, max);
  }
  // Judge headroom by CPU actually spent, not by loadavg: on macOS loadavg counts every runnable thread of every
  // GUI app, so a Mac at two thirds idle reads 2-4x its core count and used to pin the fleet to one agent forever.
  const pressure = pressureOf(s);
  if (s.memFreePct < (r.mem_min_pct ?? 10) || s.diskFreeGB < (r.disk_hard_min_gb ?? 5)) return Math.min(running, 1) || 0;
  // When a usage limit resets, the whole queue starts within a minute, and every start saw the memory free that the ones
  // before it were about to fill: 14 to 21 agents on 33 GB, 19 runs killed in three days (huacnlee-omarchy-lb, 2026-12-28).
  // So set memory aside for each fresh run. `max_parallel` is still reached when the agents turn out to be light.
  const reserved = s.memTotalGB ? (Math.min(fresh, running) * (r.mem_reserve_gb ?? 4) * 100) / s.memTotalGB : 0;
  if (s.memFreePct - reserved < (r.mem_low_pct ?? 20)) return Math.max(1, Math.min(running, max)); // keep what runs, add nothing
  if (pressure > (r.load_high ?? 0.9)) return Math.max(1, Math.min(running, max - 1));
  if (pressure > (r.load_mid ?? 0.7)) return Math.max(1, Math.ceil(max / 2));
  return max;
}

/** Tasks with a tag in `[resources] owner_hold` stay queued while the owner uses this Mac. Empty by default. */
export const heldForOwner = (s: Stats, cfg: Cfg, meta: Record<string, string | undefined>): boolean =>
  !!s.ownerActive && reqList(meta.requires).some((t) => t.split("|").some((a) => (cfg.resources?.owner_hold ?? []).includes(a.trim())));

/** Heavy tasks (benchmarks, full builds, perf validation) only start with real headroom. */
export const canRunHeavy = (s: Stats, cfg: Cfg, running: number) =>
  pressureOf(s) < (cfg.resources?.heavy_max_load ?? 0.5) && s.memFreePct > 25 && running < 2;

/** CPU budget handed to each agent through env + prompt. */
export function budget(s: Stats, running: number, heavy: boolean) {
  const idle = Math.max(1, Math.floor(s.cores * (1 - Math.min(pressureOf(s), 0.95))));
  const jobs = heavy ? Math.max(2, idle) : Math.max(1, Math.floor(idle / Math.max(1, running)));
  return {
    jobs,
    env: {
      CARGO_BUILD_JOBS: String(jobs), RUST_TEST_THREADS: String(jobs), MAKEFLAGS: `-j${jobs}`,
      NEXTEST_TEST_THREADS: String(jobs), GOMAXPROCS: String(jobs), CMAKE_BUILD_PARALLEL_LEVEL: String(jobs),
      UV_THREADPOOL_SIZE: String(Math.min(jobs, 8)),
    },
    note: `You have a CPU budget of ${jobs} jobs (env CARGO_BUILD_JOBS etc. already set). Host load ${s.load1}/${s.cores} cores, `
      + `mem free ${s.memFreePct}%, disk free ${s.diskFreeGB}GB. Do not override the budget; prefer \`cargo test -p <crate>\` / targeted tests `
      + `over whole-workspace runs unless the task is explicitly heavy. Never start background servers you do not stop.`,
  };
}

// ------------------------------------------------------------------ disk cleanup
const sizeOf = async (p: string) => {
  const r = await $`du -sk ${p}`.quiet().nothrow();
  return parseInt(r.stdout.toString()) * 1024 || 0;
};
const ageDays = (p: string) => (Date.now() - statSync(p).mtimeMs) / 86400e3;
const gb = (b: number) => (b / 1e9).toFixed(1);

function workRepos(cfg: Cfg): string[] {
  const roots: string[] = workDirsFor(cfg).map((d: string) => d.replace(/^~/, homedir()));
  return roots.filter(existsSync).flatMap((r) => readdirSync(r).map((d) => join(r, d)))
    .filter((d) => existsSync(join(d, "target")) || existsSync(join(d, "node_modules")));
}

/** Last time a repo's sources were touched (git HEAD/index mtime). */
const repoActivity = (repo: string) =>
  Math.min(...[".git/index", ".git/HEAD", "Cargo.toml", "package.json"].map((f) => join(repo, f)).filter(existsSync).map(ageDays), 9999);

type Step = { name: string; run: () => Promise<number> };

// ------------------------------------------------------------------ macOS / Xcode build products
const XCODE_DD = () => join(homedir(), "Library/Developer/Xcode/DerivedData");

/** A compiler or Xcode build is running: shared module caches must not be pulled out from under it. */
const xcodeBuilding = async () =>
  (await $`pgrep -x xcodebuild swift-frontend clang swift-build`.quiet().nothrow()).exitCode === 0;

/** Days since Xcode last opened/built a DerivedData folder (info.plist LastAccessedDate), or null if unknown. */
async function derivedDataIdleDays(dir: string, now = Date.now()): Promise<number | null> {
  const plist = join(dir, "info.plist");
  if (!existsSync(plist)) return null;
  const r = await $`plutil -extract LastAccessedDate raw ${plist}`.quiet().nothrow();
  const t = Date.parse(r.stdout.toString().trim());
  return r.exitCode === 0 && !Number.isNaN(t) ? (now - t) / 86400e3 : null;
}

/** Per-project DerivedData folders safe to delete: not opened for `staleDays`, or orphaned (no info.plist).
 *  Shared caches (*.noindex, SDK*Modules) and Xcode's temporary Files-* workspaces are never listed here. */
export async function staleDerivedData(root: string, staleDays: number, now = Date.now()): Promise<string[]> {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    if (name.endsWith(".noindex") || name.startsWith("SDK") || name.startsWith("Files-") || name.startsWith(".")) continue;
    try { if (!lstatSync(dir).isDirectory()) continue; } catch { continue; }
    const idle = await derivedDataIdleDays(dir, now);
    if (idle === null ? ageDays(dir) > 1 : idle > staleDays) out.push(dir);
  }
  return out;
}

function macSteps(staleDays: number, rm: (p: string) => Promise<number>): Step[] {
  if (process.platform !== "darwin") return [];
  return [
    { name: "ccache over its limit / idle entries", run: async () => {
      if (!Bun.which("ccache")) return 0;
      const dir = (await $`ccache -k cache_dir`.quiet().nothrow()).stdout.toString().trim();
      if (!dir || !existsSync(dir)) return 0;
      const before = await sizeOf(dir);
      // respects the user's own max_size; only drops entries unused for staleDays, then trims to the limit
      await $`ccache --evict-older-than ${staleDays}d`.quiet().nothrow();
      await $`ccache --cleanup`.quiet().nothrow();
      return Math.max(0, before - await sizeOf(dir)); } },
    { name: "unavailable iOS simulators", run: async () => {
      const devs = join(homedir(), "Library/Developer/CoreSimulator/Devices");
      if (!existsSync(devs) || !Bun.which("xcrun") || simulatorFault()) return 0;
      const before = await sizeOf(devs);
      // the daemon tick waits for this step, and simctl can hang
      await Bun.spawn(["xcrun", "simctl", "delete", "unavailable"], { stdout: "ignore", stderr: "ignore", timeout: 120_000, killSignal: "SIGKILL" }).exited;
      return Math.max(0, before - await sizeOf(devs)); } },
    { name: "Xcode module caches", run: async () => {
      if (await xcodeBuilding()) return 0;
      let n = 0;
      for (const d of ["ModuleCache.noindex", "SDKExplicitPrecompiledModules"]) {
        const p = join(XCODE_DD(), d);
        if (existsSync(p)) n += await rm(p);
      }
      return n; } },
    { name: `Xcode DerivedData idle > ${staleDays}d`, run: async () => {
      let n = 0;
      for (const d of await staleDerivedData(XCODE_DD(), staleDays)) n += await rm(d);
      return n; } },
  ];
}

/** Whether a repo in use is this dir or inside it. Task files name repos with either slash on Windows. */
const holdsBusy = (dir: string, busy: Set<string>) => [...busy].some((b) => resolve(b) === resolve(dir) || resolve(b).startsWith(resolve(dir) + sep));

function cleanupSteps(cfg: Cfg, busyRepos: Set<string>): Step[] {
  const staleDays = cfg.resources?.stale_repo_days ?? 7;
  const rm = async (p: string) => { const s = await sizeOf(p); rmSync(p, { recursive: true, force: true }); return s; };
  const repos = () => workRepos(cfg).filter((r) => !holdsBusy(r, busyRepos));
  return [
    { name: "scratch checkouts of closed tasks", run: async () => (await reapScratch(cfg, busyRepos, true)).bytes },
    { name: "stale Cargo build cache slots", run: async () => {
      let n = 0;
      for (const d of staleCargoSlots(cfg, staleDays)) n += await rm(d);
      return n; } },
    { name: "hub run logs > 14d", run: async () => {
      let n = 0; const d = P("logs", "runs");
      if (existsSync(d)) for (const f of readdirSync(d)) if (ageDays(join(d, f)) > 14) n += await rm(join(d, f));
      return n; } },
    { name: "rust incremental caches", run: async () => {
      let n = 0;
      for (const r of repos()) for (const prof of ["debug", "release"]) {
        const inc = join(r, "target", prof, "incremental");
        if (existsSync(inc)) n += await rm(inc);
      }
      return n; } },
    { name: `target/ of repos idle > ${staleDays}d`, run: async () => {
      let n = 0;
      for (const r of repos()) if (existsSync(join(r, "target")) && repoActivity(r) > staleDays) n += await rm(join(r, "target"));
      return n; } },
    { name: "temp files > 3d", run: async () => {
      let n = 0;
      for (const t of [tmpdir(), join(tmpdir(), `claude-${process.getuid?.() ?? ""}`)]) {
        if (!existsSync(t)) continue;
        for (const f of readdirSync(t)) {
          const p = join(t, f);
          // never touch live sockets/session dirs (tmux, ssh-agent, Claude scratchpads, X) and don't follow symlinks
          if (/^(tmux-|ssh-|claude-|\.X|\.ICE|systemd-|agent-hub|noop)/.test(f)) continue;
          try { const st = lstatSync(p); if (!st.isFile() && !st.isDirectory()) continue;
            if (st.uid === process.getuid?.() && ageDays(p) > 3) n += await rm(p); } catch {}
        }
      }
      return n; } },
    { name: "package manager caches", run: async () => {
      let n = 0;
      for (const [cache, cmd] of [
        [join(homedir(), ".bun/install/cache"), ["bun", "pm", "cache", "rm"]],
        [join(homedir(), ".cache/pnpm"), null],
        [join(homedir(), ".npm/_cacache"), ["npm", "cache", "clean", "--force"]],
      ] as const) {
        if (!existsSync(cache)) continue;
        const before = await sizeOf(cache);
        if (cmd && Bun.which(cmd[0])) await $`${cmd}`.quiet().nothrow(); else rmSync(cache, { recursive: true, force: true });
        n += before - (existsSync(cache) ? await sizeOf(cache) : 0);
      }
      return n; } },
    ...macSteps(staleDays, rm),
    { name: "target/ of all non-busy repos", run: async () => {
      let n = 0;
      for (const r of repos()) if (existsSync(join(r, "target")) && repoActivity(r) > 1) n += await rm(join(r, "target"));
      return n; } },
  ];
}

// ------------------------------------------------------------------ agent scratch checkouts / worktrees
// Agents put one checkout or `git worktree` per task under ~/.noop/work (formerly ~/.agent-hub/work); nothing ever removed them, so a busy
// host collected 1000+ directories. Everything named after a closed task goes once it has idled for
// resources.scratch_closed_task_days (default 1). Commits no remote has and uncommitted edits are first saved as a git
// bundle in <home>/scratch-archive (`archiveWork`); a dir that cannot be saved stays. Dirs without a task id are kept
// unless they are clean, pushed checkouts idle for resources.scratch_idle_days (default 7).

/** Task ids a scratch dir name refers to: "t10829-prof", "gf-10648", "nsh-T-H0057" → T-10829, T-10648, T-H0057. */
export function taskIdsInName(name: string): string[] {
  const out = new Set<string>();
  for (const m of name.matchAll(/(?:^|[^a-z0-9])t-?([a-z]?\d{3,})(?![0-9])/gi)) out.add(`T-${m[1].toUpperCase()}`);
  const undated = name.replace(/(?<![a-z0-9])20\d\d-\d\d-\d\d(?!\d)/gi, ""); // a date is not task 2026
  for (const m of undated.matchAll(/(?:^|[-_])(\d{4,5})(?![0-9])/g)) out.add(`T-${m[1]}`);
  return [...out];
}

/** Ids of tasks that may still use their scratch dir (active, waiting, blocked, inbox). */
export function openTaskIds(): Set<string> {
  const ids = new Set<string>();
  for (const st of ["active", "waiting", "blocked", "inbox"]) {
    const d = P("tasks", st);
    if (existsSync(d)) for (const f of readdirSync(d)) if (f.endsWith(".md")) ids.add(f.slice(0, -3));
  }
  return ids;
}

/** Whether the hub has this task as finished, cancelled or failed. Not the same as "not open": a number that is no task,
 *  or a hub folder that is missing for a moment, must not make a dir look finished. */
const closedTask = (id: string) => ["done", "failed", "rejected"].some((st) => existsSync(P("tasks", st, `${id}.md`)));

const ageDaysMs = (ms: number) => ms ? (Date.now() - ms) / 864e5 : Infinity;

/** Newest mtime among the dir and a few files that move whenever someone works in it. */
function scratchIdleDays(dir: string): number {
  const probes = [dir, join(dir, ".git"), join(dir, ".git", "index"), join(dir, ".git", "HEAD"), join(dir, "target")];
  return Math.min(...probes.filter(existsSync).map(ageDays));
}

/** What a scratch dir still holds that exists nowhere else: "commits" on a local branch no remote has (or git could
 *  not tell), "files" when it is not a git checkout at all (logs, screenshots, throwaway apps; a checkout nested inside
 *  goes unchecked) or has uncommitted changes, otherwise false. */
export type ScratchWork = false | "files" | "commits";
async function holdsUnpushedWork(dir: string): Promise<ScratchWork> {
  // any checkout inside (a wrapper's repo/, an untracked clone in a checkout) with commits no remote has keeps it all
  const tree = await scratchTree(dir);
  if (tree.cut || tree.bare.length) return "commits";
  for (const sub of tree.checkouts) if (await gitWork(sub) === "commits") return "commits";
  if (!existsSync(join(dir, ".git"))) return "files";
  return gitWork(dir);
}

const SKIP_TREE = new Set(["node_modules", "target", ".git"]);
const isBare = (d: string) => ["HEAD", "objects", "refs"].every((f) => existsSync(join(d, f)));
/** Nested git checkouts, bare repos and the newest file mtime under a scratch dir (bounded walk, `cut` when it hit a
 *  bound; build outputs skipped). The newest mtime catches edits deep inside a dir whose top level looks idle. */
export async function scratchTree(dir: string, maxDepth = 20, maxEntries = 300_000): Promise<{ checkouts: string[]; bare: string[]; newestMs: number; cut: boolean }> {
  const out = { checkouts: [] as string[], bare: [] as string[], newestMs: 0, cut: false };
  let seen = 0;
  const walk = async (d: string, depth: number) => {
    if (depth > maxDepth) { out.cut = true; return; }
    let names: string[] = [];
    try { names = readdirSync(d); } catch { out.cut = true; return; }
    if (names.includes("HEAD") && isBare(d) && (await spawnBounded(["git", "--git-dir", d, "rev-parse"], { timeoutMs: 5000 })).code === 0) out.bare.push(d);
    let batch = 0;
    for (const name of names) {
      if (++seen > maxEntries) { out.cut = true; return; }
      if (++batch % 500 === 0) await Bun.sleep(0); // yield to the event loop between chunks of a huge tree
      const p = join(d, name);
      let st; try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink() || SKIP_TREE.has(name)) continue; // git's own probes touch .git; build outputs churn
      out.newestMs = Math.max(out.newestMs, st.mtimeMs);
      if (!st.isDirectory()) continue;
      if (existsSync(join(p, ".git"))) out.checkouts.push(p);
      await walk(p, depth + 1);
    }
  };
  await walk(dir, 1);
  return out;
}

/** A linked worktree whose main repo is gone (its parent scratch clone was reaped, or `git worktree prune` dropped it):
 *  git cannot read it at all, so it is plain files, not a checkout that might hold commits. */
export function brokenWorktree(dir: string): boolean {
  const gitFile = join(dir, ".git");
  try {
    if (!lstatSync(gitFile).isFile()) return false;
    const m = readFileSync(gitFile, "utf8").match(/gitdir:\s*(.+)/);
    return !!m && !existsSync(resolve(dir, m[1].trim()));
  } catch { return false; }
}

/** Finished pull requests a local branch may have been pushed for, as [state, head commit]. A branch named pr-123 /
 *  pr123 is also checked against PR #123. Only MERGED / CLOSED PRs are returned: GitHub keeps their head commits in
 *  refs/pull/N/head even after the head branch is deleted. They never change, so they are cached on disk. */
export type PrHeads = (dir: string, branch: string) => Promise<[string, string][]>;
const prCachePath = () => join(homeDir(), "scratch-pr-heads.json");
const ghPrHeads: PrHeads = async (dir, branch) => {
  const url = (await $`git -C ${dir} remote get-url origin`.quiet().nothrow()).stdout.toString().trim();
  if (!/github\.com[:/]/.test(url)) return []; // only GitHub has PRs to ask about
  const key = `${url}#${branch}`;
  let cache: Record<string, [string, string][]> = {};
  try { cache = JSON.parse(readFileSync(prCachePath(), "utf8")); } catch {}
  if (cache[key]?.length) return cache[key];
  const prs: { state: string; headRefOid: string }[] = [];
  const num = branch.match(/^pr-?(\d+)$/i)?.[1];
  const q = async (args: string[]) => {
    const r = await $`gh pr ${args} --json state,headRefOid`.cwd(dir).quiet().nothrow();
    if (r.exitCode !== 0) return;
    const j = JSON.parse(r.stdout.toString() || "[]");
    prs.push(...(Array.isArray(j) ? j : [j]));
  };
  if (num) await q(["view", num]);
  await q(["list", "--head", branch, "--state", "all", "--limit", "30"]);
  const done = prs.filter((p) => p.state === "MERGED" || p.state === "CLOSED").map((p): [string, string] => [p.state, p.headRefOid]);
  if (done.length) {
    cache[key] = done;
    try { writeFileSync(prCachePath(), JSON.stringify(cache)); } catch {}
  }
  return done.length ? done : cache[key] ?? [];
};

/** Whether `branch`'s tip is the head commit of a finished PR or an ancestor of one, i.e. all its commits are on
 *  GitHub. PR state alone is not enough: commits made after the PR closed, or a same-named branch of another PR,
 *  would be lost. A head commit missing locally proves nothing, so the branch stays unpushed. */
async function onFinishedPr(dir: string, branch: string, prHeads: PrHeads): Promise<boolean> {
  for (const [, oid] of await prHeads(dir, branch).catch(() => [] as [string, string][])) {
    if (!/^[0-9a-f]{40}$/.test(oid)) continue;
    const r = await $`git -C ${dir} merge-base --is-ancestor ${`refs/heads/${branch}`} ${oid}`.quiet().nothrow();
    if (r.exitCode === 0) return true;
  }
  return false;
}

/** A `git worktree`: its branches and stashes live in the main repo. A submodule has a .git file too, but its own repo. */
async function linkedWorktree(dir: string): Promise<boolean> {
  if (lstatSync(join(dir, ".git")).isDirectory()) return false;
  const [own, common] = (await $`git -C ${dir} rev-parse --git-dir --git-common-dir`.quiet()).stdout.toString().trim().split("\n").map((p) => resolve(dir, p));
  return own !== common;
}

/** Local branches (or "HEAD" when detached) holding commits no remote has. A worktree only owns its HEAD. */
async function unpushedBranches(dir: string): Promise<string[] | null> {
  const ok = async (ref: string) => {
    const r = await $`git -C ${dir} log --oneline -1 ${ref} --not --remotes`.quiet().nothrow();
    return r.exitCode !== 0 ? null : !!r.stdout.toString().trim();
  };
  const cur = (await $`git -C ${dir} symbolic-ref --quiet HEAD`.quiet().nothrow()).stdout.toString().trim().replace(/^refs\/heads\//, "");
  const born = (await $`git -C ${dir} rev-parse --verify --quiet HEAD`.quiet().nothrow()).exitCode === 0;
  const refs = !await linkedWorktree(dir).catch(() => true)
    ? (await $`git -C ${dir} for-each-ref ${"--format=%(refname:lstrip=2)"} refs/heads`.quiet().nothrow()).stdout.toString().split("\n").filter(Boolean)
    : [];
  const out = new Set<string>();
  for (const ref of [...(born || !cur ? ["HEAD"] : []), ...refs]) { // "git init" alone has a branch name but no commit
    const has = await ok(ref === "HEAD" ? ref : `refs/heads/${ref}`);
    if (has === null) return null;
    if (has) out.add(ref === "HEAD" ? cur || "HEAD" : ref);
  }
  return [...out];
}

/** HEAD reflog entries that only move HEAD to a commit that already exists. Anything else (commit, amend, merge,
 *  cherry-pick, rebase, revert, am, a bare update-ref) may have made a commit here. */
const MOVED_ONLY = /^(clone: from |checkout: moving from |reset: moving to |(pull|merge)\b.*: Fast-forward$)/;

/** A remote URL the way `git fetch` writes it into FETCH_HEAD: no user or credentials (`https://u:p@host/x`,
 *  `git@host:x`), no trailing slashes or `.git`. */
export const fetchUrl = (url: string) => url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1")
  .replace(/^[^@/:]*@(?=[^/:]+:)/, "").replace(/\/+$/, "").replace(/\.git$/, "");

/** The commits HEAD has stood on in this checkout that came from one of its remotes, if the checkout provably never
 *  made a commit of its own: its HEAD reflog is complete (the first entry starts from nothing, so gc expired none),
 *  every entry only moved HEAD (`MOVED_ONLY`; in a linked worktree also the empty message `git worktree add` writes
 *  when it creates HEAD), it ends at the current HEAD, there is no stash, and no linked worktree shares this repo's
 *  objects. Moving proves nothing about where a commit was made (a stash or `commit-tree` commit, or one from a
 *  since-removed worktree, can be checked out or reset to), so a commit also has to be listed in FETCH_HEAD as fetched
 *  from a configured remote. A checkout made to review a pull or merge request (fetch its head, check it out) passes:
 *  its commits are on the server even though no remote-tracking branch has them. Reads a few small local files and
 *  runs two git processes: no network, no object lookups, nothing per ref, so it is cheap inside the daemon tick and
 *  never lazily fetches in a partial clone. Returns null when not provable. */
export async function fetchedOnlyHeads(dir: string): Promise<Set<string> | null> {
  const r = await $`git -C ${dir} rev-parse --git-path logs/HEAD --git-path logs/refs/stash --git-path FETCH_HEAD --git-common-dir HEAD`.quiet().nothrow();
  if (r.exitCode !== 0) return null;
  const out = r.stdout.toString().trim().split("\n");
  const [log, stash, fetchHead, common] = out.slice(0, 4).map((l) => resolve(dir, l));
  const head = out[4] ?? "";
  if (!/^[0-9a-f]{40}$/.test(head) || existsSync(stash)) return null;
  const linked = !lstatSync(join(dir, ".git")).isDirectory();
  if (!linked && existsSync(join(common, "worktrees")) && readdirSync(join(common, "worktrees")).length) return null;
  let lines: string[];
  try { lines = readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return null; }
  const seen = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const m = line.match(/^([0-9a-f]{40}) ([0-9a-f]{40}) [^\t]*(?:\t(.*))?$/);
    if (!m) return null;
    const [, from, to, msg = ""] = m;
    if (i === 0 ? !/^0{40}$/.test(from) : from !== lines[i - 1].slice(41, 81)) return null; // expired or edited log
    if (!(MOVED_ONLY.test(msg) || (i === 0 && linked && msg === ""))) return null;
    seen.add(to);
  }
  if (!lines.length || lines[lines.length - 1].slice(41, 81) !== head) return null;
  // FETCH_HEAD lines: "<sha>\t[not-for-merge]\t<what> of <url>"; a worktree has its own, fetches in the main one land in the
  // common dir. Only named refs count: the server advertised them. `git fetch origin <sha>` of an object already here
  // transfers nothing and still lists it ("'<sha>' of <url>"), so a local commit could pass as fetched.
  const fetched = [...new Set([fetchHead, join(common, "FETCH_HEAD")])].flatMap((f) => { try { return readFileSync(f, "utf8").split("\n"); } catch { return []; } })
    .map((l) => l.match(/^([0-9a-f]{40})\t[^\t]*\t(.*) of (.+)$/))
    .filter((m): m is RegExpMatchArray => !!m && seen.has(m[1]) && !/^'[0-9a-f]{40}'$/.test(m[2]));
  if (!fetched.length) return new Set();
  const cfg = await $`git -C ${dir} config --get-regexp ${"^remote\\..*\\.url$"}`.quiet().nothrow();
  const self = new Set([dir, common, dirname(common)].map((p) => fetchUrl(resolve(p))));
  const remotes = new Set(cfg.stdout.toString().split("\n").filter(Boolean).map((l) => l.replace(/^\S+\s+/, ""))
    .map((u) => fetchUrl(/^(\.|\/)/.test(u) ? resolve(dir, u) : u)).filter((u) => !self.has(u))); // a remote that is this repo proves nothing
  return new Set(fetched.filter((m) => remotes.has(fetchUrl(/^(\.|\/)/.test(m[3]) ? resolve(dir, m[3]) : m[3]))).map((m) => m[1]));
}

/** A submodule standing on the commit its parent repo records (often a tag no remote branch contains): upstream has it,
 *  unless the parent's own record is an unpushed commit. */
async function atRecordedSubmodule(dir: string): Promise<boolean> {
  const top = (await $`git -C ${dir} rev-parse --show-superproject-working-tree HEAD`.quiet().nothrow()).stdout.toString().trim().split("\n");
  if (top.length !== 2) return false;
  const rel = relative(realpathSync(top[0]), realpathSync(dir)).replaceAll("\\", "/");
  const local = await $`git -C ${top[0]} rev-list -1 HEAD --not --remotes -- ${rel}`.quiet().nothrow();
  if (local.exitCode !== 0 || local.stdout.toString().trim()) return false;
  return (await $`git -C ${top[0]} rev-parse ${`HEAD:${rel}`}`.quiet().nothrow()).stdout.toString().trim() === top[1];
}

export async function gitWork(dir: string, prHeads: PrHeads = ghPrHeads): Promise<ScratchWork> {
  if (brokenWorktree(dir)) return "files";
  const branches = await unpushedBranches(dir);
  if (branches === null) return "commits"; // can't tell: treat as commits, keep it
  let moved: Set<string> | null | undefined;
  for (const b of branches) {
    if (b === "HEAD" && await atRecordedSubmodule(dir)) continue;
    // Squash-merged PRs leave their commits on no remote once the head branch is deleted; they are not lost work.
    if (b !== "HEAD" && await onFinishedPr(dir, b, prHeads)) continue;
    // A checkout that never made a commit holds none of its own: the detached HEAD, or a branch whose tip HEAD stood
    // on (e.g. `checkout -b review FETCH_HEAD`), fetched from a remote. A branch HEAD never visited stays unpushed.
    moved ??= await fetchedOnlyHeads(dir);
    if (!moved) return "commits";
    const tip = (await $`git -C ${dir} rev-parse --verify --quiet ${b === "HEAD" ? "HEAD" : `refs/heads/${b}`}`.quiet().nothrow()).stdout.toString().trim();
    if (!moved.has(tip)) return "commits";
  }
  // a plain `git status` rewrites the index, which touches .git: every pass then made a clone look just used, so no clone ever went
  const st = await $`git --no-optional-locks -C ${dir} status --porcelain --untracked-files=normal`.quiet().nothrow();
  if (st.exitCode !== 0) return "commits"; // can't tell: keep it
  if (st.stdout.toString().split("\n").some((l) => l.trim() && !/^\?\? (target|node_modules|dist|build)\/?$/.test(l.trim()))) return "files";
  return false;
}

/** Whether a repo here is the main repo of a linked worktree elsewhere, or lends its objects to a clone in or one level under
 *  another dir of the scratch roots (`git clone --shared`): removing it would break that one, which may belong to an open task. It goes in a later pass. */
export async function usedElsewhere(dir: string, roots = [dirname(dir)]): Promise<boolean> {
  const real = realpathSync(dir) + sep, tree = await scratchTree(dir);
  for (const repo of [join(dir, ".git"), ...tree.checkouts.map((c) => join(c, ".git")), ...tree.bare]) {
    const wts = join(repo, "worktrees");
    if (!existsSync(wts)) continue;
    for (const w of readdirSync(wts)) {
      try {
        const at = resolve(join(wts, w), readFileSync(join(wts, w, "gitdir"), "utf8").trim());
        if (existsSync(at) && !realpathSync(at).startsWith(real)) return true;
      } catch { /* a half-removed entry points at nothing */ }
    }
  }
  const subdirs = (d: string) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(d, e.name)); } catch { return []; } };
  const others = roots.flatMap(subdirs).filter((d) => d !== dir);
  return others.flatMap((d) => existsSync(join(d, ".git")) ? [d] : [d, ...subdirs(d)]).some((d) => {
    const info = join(d, ".git", "objects", "info", "alternates");
    return existsSync(info) && readFileSync(info, "utf8").split("\n").some((l) => { try { return l.trim() !== "" && realpathSync(l.trim()).startsWith(real); } catch { return false; } });
  });
}

export const scratchArchive = () => join(homeDir(), "scratch-archive");
const ARCHIVE_MAX = 200e6, SNAPSHOT_FILE_MAX = 1e6, SNAPSHOT_MAX = 20e6;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Commits the uncommitted state of a checkout (edits, and new files up to 1 MB each and 20 MB together that are not
 *  ignored) on top of HEAD, if any, without touching its index, branches or files. Null when nothing differs. */
async function snapshot(dir: string): Promise<string | null> {
  const index = resolve(dir, (await $`git -C ${dir} rev-parse --git-path index`.quiet()).stdout.toString().trim());
  const at = mkdtempSync(join(tmpdir(), "noop-snapshot-")), tmp = join(at, "index"); // not in .git: that would count as use
  const env = { ...process.env, GIT_INDEX_FILE: tmp, GIT_NO_LAZY_FETCH: "1" };
  const born = (await $`git -C ${dir} rev-parse --verify --quiet HEAD`.quiet().nothrow()).exitCode === 0;
  try {
    if (existsSync(index)) copyFileSync(index, tmp);
    await $`git -C ${dir} add -u`.env(env).quiet();
    let total = 0;
    const added = (await $`git -C ${dir} ls-files -o -z --exclude-standard`.env(env).quiet()).stdout.toString().split("\0").filter((f) => {
      if (!f || f.endsWith("/") || /(^|\/)node_modules\/|^(target|dist|build)\//.test(f)) return false; // "x/" is a nested checkout
      const size = lstatSync(join(dir, f)).size;
      if (size > SNAPSHOT_FILE_MAX || total + size > SNAPSHOT_MAX) return false;
      total += size;
      return true;
    });
    if (added.length) await $`git -C ${dir} update-index --add -z --stdin < ${Buffer.from(added.join("\0") + "\0")}`.env(env).quiet();
    const tree = (await $`git -C ${dir} write-tree`.env(env).quiet()).stdout.toString().trim();
    const before = born ? (await $`git -C ${dir} rev-parse ${"HEAD^{tree}"}`.quiet()).stdout.toString().trim() : EMPTY_TREE;
    if (tree === before) return null;
    return (await $`git -C ${dir} -c user.name=Noop -c user.email=noop@localhost commit-tree ${tree} ${born ? ["-p", "HEAD"] : []} -m ${"Uncommitted work"}`.env(env).quiet()).stdout.toString().trim();
  } finally { rmSync(at, { recursive: true, force: true }); }
}

/** Commits a bundle may leave out because a fresh clone, or a fetch by hash, gets them from the remote: each remote's
 *  default branch and where a shallow clone was cut. Not every remote-tracking ref: its branch may be deleted by now. */
async function upstreamCommits(repo: string): Promise<string[]> {
  const out: string[] = [];
  for (const remote of (await $`git -C ${repo} remote`.quiet()).stdout.toString().split("\n").filter(Boolean))
    for (const b of ["HEAD", "main", "master"]) {
      const at = await $`git -C ${repo} rev-parse --verify --quiet ${`refs/remotes/${remote}/${b}^{commit}`}`.quiet().nothrow();
      if (at.exitCode === 0) out.push(at.stdout.toString().trim());
    }
  if (!out.length) out.push(...(await $`git -C ${repo} for-each-ref ${"--format=%(objectname)"} refs/remotes`.quiet()).stdout.toString().split("\n").filter(Boolean));
  const shallow = resolve(repo, (await $`git -C ${repo} rev-parse --git-path shallow`.quiet()).stdout.toString().trim());
  if (existsSync(shallow)) out.push(...readFileSync(shallow, "utf8").split("\n").filter(Boolean));
  return [...new Set(out)];
}

/** Saves what the repos in a scratch dir hold that no remote has, one small bundle per repo, so the dir can go.
 *  Restore: `git fetch <file>.bundle 'refs/*:refs/restored/*'` (add HEAD for a detached one) in a clone of the repo; if
 *  it lacks a prerequisite commit, `git fetch origin <commit>` first. Throws, leaving no bundle, when something could
 *  not be saved; the caller then keeps the dir. Logs and other plain files are not saved. */
export async function archiveWork(dir: string, to = scratchArchive(), prHeads: PrHeads = ghPrHeads): Promise<string[]> {
  const files: string[] = [];
  const tree = await scratchTree(dir);
  if (tree.cut) throw new Error(`${dir} is too big to look through`);
  try {
    for (const c of new Set([dir, ...tree.checkouts, ...tree.bare])) {
      const bare = tree.bare.includes(c);
      if (!bare && (!existsSync(join(c, ".git")) || brokenWorktree(c))) continue;
      const refs: string[] = [], loose: string[] = [];
      if (bare) refs.push(...(await $`git -C ${c} for-each-ref ${"--format=%(refname)"} refs/heads`.quiet()).stdout.toString().split("\n").filter(Boolean));
      else {
        if (await gitWork(c, prHeads) === "commits") {
          const branches = await unpushedBranches(c);
          if (!branches) throw new Error(`cannot read ${c}`);
          refs.push(...branches.map((b) => b === "HEAD" ? b : `refs/heads/${b}`));
        }
        const files = (await $`git -C ${c} rev-parse --is-inside-work-tree`.quiet().nothrow()).stdout.toString().trim() === "true"; // not a .git file naming a bare repo
        const snap = files ? await snapshot(c) : null;
        if (snap) loose.push(snap);
      }
      // a linked worktree shares its stashes with the main repo, which stays or is saved itself
      if (bare || !await linkedWorktree(c)) loose.push(...(await $`git -C ${c} log -g --format=%H refs/stash --`.quiet().nothrow()).stdout.toString().split("\n").filter(Boolean));
      const not = (await upstreamCommits(c)).map((h) => `^${h}`);
      const wanted: string[] = [];
      for (const ref of refs) if ((await $`git -C ${c} rev-list -1 ${ref} ${not}`.quiet()).stdout.toString().trim()) wanted.push(ref);
      if (!wanted.length && !loose.length) continue;
      if (!not.length) { // everything goes in: do not pack gigabytes on every pass only to find that out
        const kb = (await $`git -C ${c} count-objects -v`.quiet()).stdout.toString().match(/^size-pack: (\d+)/m);
        if (Number(kb?.[1] ?? 0) * 1024 > ARCHIVE_MAX) throw new Error(`${c} is too big to keep`);
      }
      const name = relative(dirname(dir), c).replace(/[^\w.-]+/g, "_").slice(-150);
      const temp = loose.map((_, i) => `refs/noop/uncommitted-${i}-${Bun.hash(c).toString(36)}`); // a bundle only takes named refs
      mkdirSync(to, { recursive: true });
      // time and path hash: two repos never share a file
      const file = join(to, `${new Date().toISOString().slice(0, 19).replaceAll(":", "")}-${Bun.hash(c).toString(36).slice(0, 6)}-${name}.bundle`);
      files.push(file);
      try {
        for (const [i, ref] of temp.entries()) await $`git -C ${c} update-ref ${ref} ${loose[i]}`.quiet();
        // a partial clone may have to fetch a missing object; the limit keeps a dead network from holding the daemon tick
        const p = await spawnBounded(["git", "-C", c, "bundle", "create", file, ...wanted, ...temp, ...not],
          { timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
        if (p.code !== 0 || p.timedOut) throw new Error(`cannot bundle ${c}: ${(p.err || (p.timedOut ? "timed out" : "")).trim()}`);
      } finally { for (const ref of temp) await $`git -C ${c} update-ref -d ${ref}`.quiet().nothrow(); }
      if (statSync(file).size > ARCHIVE_MAX) throw new Error(`${file} is too big to keep`);
    }
  } catch (e) { for (const f of files) rmSync(f, { force: true }); throw e; }
  return files;
}

/** Removes a scratch dir; a linked worktree is unregistered from its main repo too. Returns bytes freed. */
async function removeScratch(dir: string): Promise<number> {
  const size = await sizeOf(dir);
  // linked worktrees here or nested inside (a wrapper's repo/) are unregistered from their main repo too
  const commons = new Set<string>();
  for (const d of [dir, ...(await scratchTree(dir)).checkouts]) {
    const gitFile = join(d, ".git");
    if (!existsSync(gitFile) || !lstatSync(gitFile).isFile()) continue;
    const m = readFileSync(gitFile, "utf8").match(/gitdir:\s*(.+)/);
    const common = m ? m[1].trim().replace(/\/worktrees\/[^/]+\/?$/, "") : "";
    if (common) commons.add(common);
  }
  rmSync(dir, { recursive: true, force: true });
  for (const common of commons) if (existsSync(common)) await $`git --git-dir=${common} worktree prune`.quiet().nothrow();
  return size;
}

export type ScratchVerdict = "keep-open-task" | "keep-busy" | "keep-recent" | "keep-work" | "remove";

/** Decide one scratch dir. Pure over its inputs apart from the git probe, so the rules are testable. A dir named after
 *  closed tasks goes whatever it holds (the caller archives unpushed work first); it only has to be idle, its files
 *  included. Any other dir must idle longer and hold nothing. */
export async function judgeScratch(dir: string, o: { open: Set<string>; busy: Set<string>; idleDays: number; minIdleDays: number;
  closedIdleDays: number; closed?: (id: string) => boolean; treeIdleDays?: (d: string) => number; hasWork?: (d: string) => Promise<ScratchWork | boolean> }): Promise<ScratchVerdict> {
  const name = basename(dir);
  if (holdsBusy(dir, o.busy)) return "keep-busy";
  const ids = taskIdsInName(name);
  if (ids.some((id) => o.open.has(id))) return "keep-open-task";
  const finished = ids.some(o.closed ?? closedTask);
  // the medic's own dirs belong to no task, but nobody comes back to them either
  const ours = finished || name.startsWith("medic-");
  const idle = finished ? o.closedIdleDays : o.minIdleDays;
  if (o.idleDays < idle) return "keep-recent";
  if (!ours) return await (o.hasWork ?? holdsUnpushedWork)(dir) ? "keep-work" : "remove";
  const treeDays = o.treeIdleDays ? o.treeIdleDays(dir) : ageDaysMs((await scratchTree(dir)).newestMs);
  return treeDays < idle ? "keep-recent" : "remove";
}

/** Whether an open task's text names this dir, e.g. a follow-up told to reuse a finished task's build. */
function namedByOpenTask(name: string, open: Set<string>): boolean {
  return ["active", "waiting", "blocked", "inbox"].some((st) => [...open].some((id) => {
    try { return readFileSync(P("tasks", st, `${id}.md`), "utf8").includes(name); } catch { return false; }
  }));
}

/** Scratch roots: resources.scratch_dirs, default the workspace root ~/.noop/work plus the old ~/.agent-hub/work.
 *  ~/work is the owner's and is never reaped. */
const scratchRoots = (cfg: Cfg): string[] =>
  (cfg.resources?.scratch_dirs ?? [cfg.resources?.workspace_dir ?? "~/.noop/work", "~/.agent-hub/work"]).map((d: string) => d.replace(/^~/, homedir())).filter(existsSync);

let lastScratchReap = 0;
/** Dirs of the current reap pass not judged yet, and what the pass did so far. */
let scratchPass: { dirs: string[]; removed: number; bytes: number; kept: number } | null = null;

/** Removes scratch checkouts/worktrees of closed tasks. A pass starts at most once per `everyMs` and runs inside the
 *  daemon tick, so it judges dirs only until `budgetMs` (resources.scratch_reap_ms, default 1 s) is spent and picks up
 *  the rest on the next ticks: each dir costs a few git processes (about 45 ms each on a busy Mac) and a big one can
 *  take seconds to delete, and a tick held that long shows the machine offline. Returns the pass totals once it
 *  finishes, zeros before. `force` (low disk) starts a fresh pass and finishes it now, returning what it freed
 *  (with what an unfinished pass it replaced had freed). */
export async function reapScratch(cfg: Cfg, busyRepos: Set<string>, force = false, everyMs = 6 * 3600_000,
  budgetMs = cfg.resources?.scratch_reap_ms ?? 1000): Promise<{ removed: number; bytes: number; kept: number }> {
  const res = { removed: 0, bytes: 0, kept: 0 };
  if (force || (!scratchPass && Date.now() - lastScratchReap >= everyMs)) {
    lastScratchReap = Date.now();
    // a forced pass replaces one in flight; keep what that one already freed so it is still reported
    const done = scratchPass ?? res;
    scratchPass = { dirs: scratchRoots(cfg).flatMap((root) => readdirSync(root).map((name) => join(root, name))),
      removed: done.removed, bytes: done.bytes, kept: 0 };
  }
  const pass = scratchPass;
  if (!pass) return res;
  const r = cfg.resources ?? {};
  const open = openTaskIds();
  const start = Date.now();
  for (let n = 0; pass.dirs.length && (force || n === 0 || Date.now() - start < budgetMs); n++) { // at least one per tick
    const dir = pass.dirs.shift()!;
    const name = basename(dir);
    try {
      // symlinks are left alone
      if (name.startsWith(".") || !existsSync(dir)) continue;
      const st = lstatSync(dir);
      if (!st.isDirectory()) {
        // loose logs/screenshots/patches agents dropped at the root: kept forever, 760 files (2 GB) on one host
        const ids = taskIdsInName(name);
        const days = ids.some(closedTask) ? r.scratch_closed_task_days ?? 1 : r.scratch_stale_days ?? 3;
        if (st.isFile() && !ids.some((id) => open.has(id)) && ageDays(dir) >= days && !namedByOpenTask(name, open)) { pass.bytes += st.size; rmSync(dir, { force: true }); pass.removed++; }
        else pass.kept++;
        continue;
      }
      const v = await judgeScratch(dir, { open, busy: busyRepos, idleDays: scratchIdleDays(dir),
        minIdleDays: r.scratch_idle_days ?? 7, closedIdleDays: r.scratch_closed_task_days ?? 1 });
      if (v !== "remove" || await usedElsewhere(dir, scratchRoots(cfg)) || namedByOpenTask(name, open)) { pass.kept++; continue; }
      await archiveWork(dir); // throws when it cannot save something: the dir stays
      pass.bytes += await removeScratch(dir);
      pass.removed++;
    } catch { pass.kept++; }
  }
  if (pass.dirs.length) return res;
  scratchPass = null;
  return { removed: pass.removed, bytes: pass.bytes, kept: pass.kept };
}

let lastCleanup = 0;

// Debounce the low-disk alert: no point paging the owner every 30 min about a disk that is not getting worse
// (observed: 12 identical alerts in 6h, each having freed 0.0GB). The last alert is kept on disk, local to this
// machine: an in-memory value restarted at "never alerted" after every self-update restart, so a host that stays
// below the threshold paged the owner once per restart (48 restarts and 74 disk alerts in about a day on one host;
// the daemon log shows a self-update restart followed by one more alert every time).
// The path follows the machine-local home ($NOOP_HOME, else the legacy ~/.agent-hub), not a hardcoded ~/.noop that
// may not exist on such an install — resolved per call, so it matches HOME_DIR and stays testable.
export const alertStatePath = () => join(homeDir(), "disk-alert.json");
/** The persisted last low-disk alert; a missing or corrupt file means "never alerted". */
export function readAlertState(path = alertStatePath()): { at: number; freeGB: number } {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    if (typeof v?.at === "number" && typeof v?.freeGB === "number") return v;
  } catch {}
  return { at: 0, freeGB: Infinity };
}
export function writeAlertState(v: { at: number; freeGB: number }, path = alertStatePath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(v));
    renameSync(tmp, path); // atomic: a crash mid-write leaves the old file readable, not a half-written one
  } catch {}
}
let lastDiskAlert: { at: number; freeGB: number } | null = null;

/** Re-alert when never alerted, 6h since the last one, or free space dropped another 5GB. Pure, so it is testable. */
export function diskAlertDue(prev: { at: number; freeGB: number }, now: number, freeGB: number, everyMs = 6 * 3600_000, dropGB = 5): boolean {
  return now - prev.at >= everyMs || freeGB <= prev.freeGB - dropGB;
}

/** The journal line for one cleanup pass, or null when it freed nothing. A disk that stays low is the alert's job
 *  (debounced to 6h / another 5GB); repeating "nothing big" every 30 min only buries the rest of the feed — observed
 *  26 such lines in 8h while free space fell 23GB → 10GB. */
export function cleanupLine(total: number, steps: string[], freeGB: number, minBytes = 1e8): string | null {
  if (total <= minBytes) return null;
  return `🧹 disk cleanup freed ${gb(total)}GB → ${freeGB}GB free (${steps.join("; ")})`;
}

/** Why a cleanup pass can free nothing while the disk keeps filling: the growth is in a repo the cleanup never looked
 *  at. Naming it turns "needs your attention" into an action. */
async function cleanupBlindSpot(cfg: Cfg): Promise<{ en: string; zh: string } | null> {
  const dirs = workDirsFor(cfg).join(", ");
  const scanned = workRepos(cfg);
  if (scanned.length === 0) {
    return { en: `no repo with target/ or node_modules/ under work_dirs (${dirs})`, zh: `work_dirs（${dirs}）下没有带 target/ 或 node_modules/ 的仓库` };
  }
  const caches = await Promise.all(scanned.filter((r) => existsSync(join(r, "target", "debug", "incremental")))
    .map(async (r) => ({ p: `${r}/target/debug/incremental`, b: await sizeOf(join(r, "target", "debug", "incremental")) })));
  const top = caches.sort((a, b) => b.b - a.b)[0];
  return top ? { en: `biggest cache left alone is ${top.p} ${gb(top.b)}GB`, zh: `最大的一块缓存没动：${top.p} ${gb(top.b)}GB` } : null;
}


/** Runs tiered cleanup until disk is back above target. Returns a human summary or null if nothing needed. */
export async function ensureDisk(cfg: Cfg, host: string, busyRepos: Set<string>, alert: (t: string) => Promise<unknown>) {
  const r = cfg.resources ?? {};
  // closed tasks' scratch dirs go on a schedule, not only when the disk is already low
  const reaped = await reapScratch(cfg, busyRepos).catch(() => null);
  if (reaped?.removed) journal(host, `🧹 removed ${reaped.removed} scratch checkouts of closed tasks, freed ${gb(reaped.bytes)}GB`);
  const low = (s: Stats) => s.diskFreeGB < (r.disk_min_gb ?? 30) || s.diskFreePct < (r.disk_min_pct ?? 10);
  let s = sample(cfg);
  if (!low(s) || Date.now() - lastCleanup < 30 * 60_000) return null;
  lastCleanup = Date.now();
  const lines: string[] = [];
  let total = 0;
  for (const step of cleanupSteps(cfg, busyRepos)) {
    const freed = await step.run().catch(() => 0);
    total += Math.max(0, freed); // a step can measure a negative delta when something grew mid-pass; never report "freed -0.3GB"
    if (freed > 1e8) lines.push(`${step.name}: ${gb(freed)}GB`);
    s = sample(cfg);
    if (!low(s)) break;
  }
  const msg = cleanupLine(total, lines, s.diskFreeGB);
  if (msg) journal(host, msg);
  lastDiskAlert ??= readAlertState(); // a fresh daemon (self-update restart) resumes the 6h debounce instead of alerting again
  if (low(s) && diskAlertDue(lastDiskAlert, Date.now(), s.diskFreeGB)) {
    lastDiskAlert = { at: Date.now(), freeGB: s.diskFreeGB };
    writeAlertState(lastDiskAlert);
    const why = await cleanupBlindSpot(cfg).catch(() => null);
    await alert(L(`⚠️ ${host} is still low on disk: ${s.diskFreeGB}GB free (${s.diskFreePct}%) after automatic cleanup freed ${gb(total)}GB`
      + `${why ? `; ${why.en}` : ""}. Needs your attention.`,
      `⚠️ ${host} 磁盘仍不足：剩余 ${s.diskFreeGB}GB（${s.diskFreePct}%），自动清理腾出 ${gb(total)}GB`
      + `${why ? `；${why.zh}` : ""}。需要你处理。`));
  }
  return msg;
}
