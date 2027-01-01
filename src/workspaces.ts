// ------------------------------------------------------------------ per-task workspaces
// A task with a repo used to run inside the owner's own checkout (e.g. ~/work/nsh). Agents then switched its branch,
// left package.json/node_modules in it, and made worktrees next to it (~/work/nsh-T-11040) or inside it
// (.claude/worktrees). Now every task gets its own git worktree under one Noop folder, ~/.noop/work, so the owner's
// checkouts stay untouched and all of Noop's working copies can be deleted in one go.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { $ } from "bun";
import { type Cfg, validOwnerRepo, which, workDirsFor } from "./core";

const expand = (p: string, home = homedir()) => resolve(p.replace(/^~(?=$|\/)/, home));
// path.sep, not "/": on Windows resolved paths use backslashes
const within = (p: string, root: string) => p === root || p.startsWith(root + sep);

/** The one folder that holds every Noop working copy: `[resources].workspace_dir`, default ~/.noop/work. */
export const workspaceRoot = (cfg: Cfg, home = homedir()): string =>
  expand(cfg.resources?.workspace_dir ?? "~/.noop/work", home);

/** Folder name of a task's worktree: "<repo>-<task id>", e.g. nsh-T-11390. */
export const workspaceName = (repo: string, id: string): string => `${basename(expand(repo))}-${id}`;

/** The main checkout a task's `repo` means on this machine. Agents and routines often name it "owner/name" rather than
 *  by path; that is looked up by origin URL in `[resources].work_dirs`, directly inside or one folder down. A bare
 *  "name" (the planner writes `repo: datum`) is the one main checkout in a folder of that name there; two are ambiguous. */
export function localCheckout(repo: string, cfg: Cfg): string {
  const path = expand(repo);
  const bare = /^[\w.-]+$/.test(repo);
  if (!bare && (existsSync(path) || !/^[\w.-]+\/[\w.-]+$/.test(repo))) return path; // a bare name never means the daemon's cwd
  const isMain = (d: string) => { try { return lstatSync(join(d, ".git")).isDirectory(); } catch { return false; } }; // a linked worktree has a .git file
  const children = (d: string) => { try { return readdirSync(d).map((n) => join(d, n)); } catch { return []; } };
  const top = workDirsFor(cfg).flatMap((d: string) => children(expand(d)));
  const name = basename(repo).toLowerCase();
  const nested = top.filter((d: string) => !isMain(d)).flatMap(children);
  if (bare) { // only an unambiguous folder: directly inside first, then one folder down
    const named = (ds: string[]) => ds.filter((d) => isMain(d) && basename(d).toLowerCase() === name);
    const direct = named(top), down = named(nested);
    return direct.length === 1 ? direct[0] : !direct.length && down.length === 1 ? down[0] : path;
  }
  return [...top, ...nested].filter(isMain)
    // a side clone (nsh-0.6) may share the origin: the folder named after the repo goes first
    .sort((a, b) => Number(basename(b).toLowerCase() === name) - Number(basename(a).toLowerCase() === name))
    .find((d) => Bun.spawnSync(["git", "-C", d, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()
      .match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase() === repo.toLowerCase()) ?? path;
}

/** Local cache of bare repos mirrored from GitHub by Noop: `[resources].repo_cache_dir`, default ~/.noop/repos. Kept
 *  outside ~/.noop/work on purpose so `reapScratch` never deletes bare mirrors that worktrees depend on. */
export const repoCacheRoot = (cfg: Cfg, home = homedir()): string =>
  expand(cfg.resources?.repo_cache_dir ?? "~/.noop/repos", home);

/** `owner/name` on GitHub (as opposed to a local path or a bare repo name). */
export const isOwnerRepo = (repo: string): boolean => validOwnerRepo(repo);

export type CachedBareOpts = {
  home?: string;
  clone?: (repo: string, dest: string) => Promise<boolean>;
  fetch?: (bareDir: string) => Promise<boolean>;
  fetchCooldownMs?: number;
  localFetch?: (repo: string) => Promise<boolean>;
  prewarm?: (dir: string) => Promise<void>;
  prewarmTimeoutMs?: number;
};
export type TaskWorkspaceOpts = CachedBareOpts;

async function gitQuiet(args: string[]): Promise<boolean> {
  const r = await $`git ${args}`.quiet().nothrow();
  return r.exitCode === 0;
}

const localFetchAt = new Map<string, number>();
const localFetchInFlight = new Map<string, Promise<void>>();

/** Forget the in-memory fetch cooldown (tests and, if ever needed, a fresh start). */
export function resetLocalFetchCache() {
  localFetchAt.clear();
  localFetchInFlight.clear();
}

/** Fetch the owner's local checkout at most once per cooldown, deduplicating parallel callers. Only reads the
 *  checkout's FETCH_HEAD: never writes into the owner's `.git/`. */
export async function fetchLocalRepo(repo: string, opts?: { fetchCooldownMs?: number; localFetch?: (repo: string) => Promise<boolean> }): Promise<void> {
  const cooldown = opts?.fetchCooldownMs ?? 15_000;
  if (Date.now() - (localFetchAt.get(repo) ?? 0) < cooldown) return;
  let fetchHead = join(repo, ".git", "FETCH_HEAD");
  try {
    const r = await $`git -C ${repo} rev-parse --git-dir`.quiet().nothrow();
    if (r.exitCode === 0) {
      const gd = r.stdout.toString().trim();
      if (gd) fetchHead = join(resolve(repo, gd), "FETCH_HEAD");
    }
  } catch {}
  try {
    const mtime = statSync(fetchHead).mtimeMs;
    if (Date.now() - mtime < cooldown) {
      localFetchAt.set(repo, mtime);
      return;
    }
  } catch {}
  const existing = localFetchInFlight.get(repo);
  if (existing) { await existing; return; }
  const p = (async () => {
    try {
      await (opts?.localFetch ? opts.localFetch(repo) : gitQuiet(["-C", repo, "fetch", "--quiet", "origin"]));
    } catch {}
    finally { localFetchAt.set(repo, Date.now()); }
  })().finally(() => { localFetchInFlight.delete(repo); });
  localFetchInFlight.set(repo, p);
  await p;
}

/** Best-effort JS/TS dependency prewarm for a brand-new worktree: run `bun install --offline` behind the lockfile
 *  so the agent's first build has node_modules ready. Never fails the workspace. */
export async function prewarmWorktree(dir: string, cfg: Cfg, opts?: { prewarm?: (dir: string) => Promise<void>; prewarmTimeoutMs?: number }): Promise<void> {
  if (cfg.resources?.prewarm_js === false) return;
  if (!(existsSync(join(dir, "package.json")) && !existsSync(join(dir, "node_modules"))
    && (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))))) return;
  if (opts?.prewarm) {
    await opts.prewarm(dir).catch(() => {});
    return;
  }
  if (!which("bun")) return;
  try {
    const proc = Bun.spawn(["bun", "install", "--frozen-lockfile", "--offline", "--ignore-scripts"], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const timeoutMs = opts?.prewarmTimeoutMs ?? 15_000;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      try { proc.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
    try {
      await proc.exited.catch(() => 0);
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    }
  } catch {}
}

async function defaultBareClone(ownerRepo: string, dest: string): Promise<boolean> {
  if (!isOwnerRepo(ownerRepo)) return false;
  try {
    const gh = await $`gh repo clone ${ownerRepo} ${dest} -- --bare --quiet`.quiet().nothrow();
    if (gh.exitCode === 0) return true;
  } catch {}
  const git = await $`git clone --bare --quiet -- ${`https://github.com/${ownerRepo}.git`} ${dest}`.quiet().nothrow();
  return git.exitCode === 0;
}

/** A bare mirror of `owner/repo` in the shared repo cache, cloned or fetched at most once across parallel tasks.
 *  Returns its path, or null when the repo cannot be cloned/fetched (callers then fall back to an empty folder). */
export async function cachedBareRepo(ownerRepo: string, cfg: Cfg, opts: CachedBareOpts = {}): Promise<string | null> {
  if (!isOwnerRepo(ownerRepo)) return null;
  const [owner, name] = ownerRepo.split("/") as [string, string];
  if (name === "." || name === ".." || name.startsWith("-")) return null;
  const bareDir = join(repoCacheRoot(cfg, opts.home), owner.toLowerCase(), `${name.toLowerCase()}.git`);
  const part = `${bareDir}.part`;
  const lock = `${bareDir}.lock`;
  mkdirSync(dirname(bareDir), { recursive: true });
  // atomic lock directory: parallel tasks for one repo wait their turn instead of racing clone/fetch
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10 * 60_000) { rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { continue; }
      await Bun.sleep(50);
    }
  }
  try {
    if (existsSync(join(bareDir, "HEAD"))) {
      const fetch = opts.fetch ?? (async (d: string) => gitQuiet(["-C", d, "fetch", "--prune", "--quiet", "origin"]));
      const fetchHead = join(bareDir, "FETCH_HEAD");
      let fresh = false;
      try { fresh = Date.now() - statSync(fetchHead).mtimeMs < (opts.fetchCooldownMs ?? 15_000); } catch {}
      if (!fresh) {
        await fetch(bareDir).catch(() => false); // offline is fine as long as the bare repo already has refs
        try { writeFileSync(fetchHead, existsSync(fetchHead) ? readFileSync(fetchHead) : ""); } catch {}
      }
      return bareDir;
    }
    rmSync(part, { recursive: true, force: true }); // leftover of an interrupted clone
    let ok = false;
    try { ok = await (opts.clone ?? defaultBareClone)(ownerRepo, part); } catch { ok = false; }
    if (!ok || !existsSync(join(part, "HEAD"))) { rmSync(part, { recursive: true, force: true }); return null; }
    // make the bare mirror behave like a normal checkout: fetch refspec, remote-tracking refs and origin/HEAD
    await gitQuiet(["-C", part, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    let fetched = await gitQuiet(["-C", part, "fetch", "--prune", "--quiet", "origin"]);
    const hasOriginRefs = (() => {
      try { return readdirSync(join(part, "refs", "remotes", "origin")).length > 0; } catch { return false; }
    })();
    if (!fetched || !hasOriginRefs) {
      // offline/local clone without a reachable origin: mirror the local branches as remote-tracking refs
      const heads = await $`git -C ${part} for-each-ref --format=%(refname) refs/heads`.quiet().nothrow();
      for (const ref of heads.stdout.toString().split("\n").map((s) => s.trim()).filter(Boolean)) {
        const branch = ref.replace(/^refs\/heads\//, "");
        const sha = await $`git -C ${part} rev-parse --verify --quiet ${ref}`.quiet().nothrow();
        if (sha.exitCode === 0) await gitQuiet(["-C", part, "update-ref", `refs/remotes/origin/${branch}`, sha.stdout.toString().trim()]);
      }
    }
    await gitQuiet(["-C", part, "remote", "set-head", "origin", "-a"]);
    if (!existsSync(join(part, "refs", "remotes", "origin", "HEAD"))) {
      // fall back to the bare repo's HEAD branch when origin/HEAD could not be set (no origin URL, offline local clone)
      const head = await $`git -C ${part} symbolic-ref --quiet HEAD`.quiet().nothrow();
      const ref = head.stdout.toString().trim();
      const branch = ref.replace(/^refs\/heads\//, "");
      if (head.exitCode === 0 && branch && existsSync(join(part, "refs", "remotes", "origin", branch))) {
        await gitQuiet(["-C", part, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`]);
      }
    }
    try { if (!existsSync(join(part, "FETCH_HEAD"))) writeFileSync(join(part, "FETCH_HEAD"), ""); } catch {}
    renameSync(part, bareDir);
    return bareDir;
  } catch {
    rmSync(part, { recursive: true, force: true });
    return null;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** The directory a task runs in. A repo task gets a git worktree of that repo under the workspace root, detached at the
 *  remote's default branch (or the checkout's HEAD when there is no remote), so the agent starts clean and makes its
 *  own branch. A task that resumes finds the worktree it already had. When no worktree can be made, the task still runs
 *  under the workspace root, never in the owner's checkout. Tasks without a repo keep `fallback` (the hub). */
export async function taskWorkspace(meta: { id: string; repo?: string } | Record<string, string>, cfg: Cfg, fallback: string,
  log: (line: string) => void = () => {}, opts?: CachedBareOpts): Promise<string> {
  if (!meta.repo) return fallback;
  const repo = localCheckout(meta.repo, cfg);
  const root = workspaceRoot(cfg);
  if (within(repo, root)) return repo; // already a Noop workspace
  const dir = join(root, workspaceName(meta.repo, meta.id));
  if (existsSync(dir) && readdirSync(dir).length) return dir; // an empty one is a worktree that could not be made: try again
  mkdirSync(root, { recursive: true });
  if (existsSync(join(repo, ".git"))) {
    await fetchLocalRepo(repo, opts);
    const head = await $`git -C ${repo} rev-parse --verify --quiet origin/HEAD`.quiet().nothrow();
    const base = head.exitCode === 0 ? "origin/HEAD" : "HEAD";
    const add = await $`git -C ${repo} worktree add --detach ${dir} ${base}`.quiet().nothrow();
    if (add.exitCode === 0) { await prewarmWorktree(dir, cfg, opts); return dir; }
    log(`worktree add failed for ${repo}: ${add.stderr.toString().trim().split("\n").pop()}`);
  } else if (isOwnerRepo(meta.repo) && cfg.resources?.auto_clone !== false) {
    const bare = await cachedBareRepo(meta.repo, cfg, opts);
    if (bare) {
      await $`git -C ${bare} worktree prune`.quiet().nothrow();
      const head = await $`git -C ${bare} rev-parse --verify --quiet origin/HEAD`.quiet().nothrow();
      const base = head.exitCode === 0 ? "origin/HEAD" : "HEAD";
      const add = await $`git -C ${bare} worktree add --detach ${dir} ${base}`.quiet().nothrow();
      if (add.exitCode === 0) { await prewarmWorktree(dir, cfg, opts); return dir; }
      log(`worktree add failed for ${bare}: ${add.stderr.toString().trim().split("\n").pop()}`);
    }
    log(`auto-clone of ${meta.repo} failed; running in an empty folder`);
  } else log(`no local checkout of ${meta.repo}; running in an empty folder`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export type Stray = { path: string; kind: "worktree" | "claude-worktree" | "task-dir"; repo?: string };

/** Working copies Noop left outside the workspace root: linked worktrees of the owner's repos that live elsewhere,
 *  Claude Code's `.claude/worktrees` inside a repo, and task-named folders next to the repos (e.g. ~/work/nsh-T-11040).
 *  Read-only: it lists them for the owner to confirm; nothing is removed. */
export async function strayWorkspaces(cfg: Cfg, home = homedir()): Promise<Stray[]> {
  const keep = [workspaceRoot(cfg, home), ...(cfg.resources?.scratch_dirs ?? ["~/.agent-hub/work"]).map((d: string) => expand(d, home))];
  const managed = (p: string) => keep.some((k) => within(p, k));
  const roots: string[] = workDirsFor(cfg).map((d: string) => expand(d, home)).filter(existsSync);
  const out = new Map<string, Stray>();
  const dirs = roots.flatMap((root) => readdirSync(root).map((name) => ({ name, dir: join(root, name) })))
    .filter(({ dir }) => existsSync(join(dir, ".git")));
  // task-named linked worktrees next to the repos first, so the repo pass below does not relabel them
  for (const { name, dir } of dirs)
    if (!lstatSync(join(dir, ".git")).isDirectory() && /(^|[-_])t-?[a-z]?\d{3,}|agent/i.test(name)) out.set(dir, { path: dir, kind: "task-dir" });
  for (const { dir } of dirs) {
    if (!lstatSync(join(dir, ".git")).isDirectory()) continue;
    const list = await $`git -C ${dir} worktree list --porcelain`.quiet().nothrow();
    const paths = list.stdout.toString().split("\n").filter((l) => l.startsWith("worktree ")).map((l) => resolve(l.slice(9).trim())); // git prints C:/... on Windows
    for (const p of paths.slice(1)) if (!managed(p) && !out.has(p) && existsSync(p))
      out.set(p, { path: p, kind: p.includes(join(sep, ".claude", "worktrees", sep)) ? "claude-worktree" : "worktree", repo: dir });
    const cw = join(dir, ".claude", "worktrees");
    if (existsSync(cw)) for (const w of readdirSync(cw)) {
      const p = join(cw, w);
      if (!out.has(p)) out.set(p, { path: p, kind: "claude-worktree", repo: dir });
    }
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
