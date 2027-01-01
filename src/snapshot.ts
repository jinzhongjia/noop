// ------------------------------------------------------------------ run snapshots and `noop rollback`
// Before and after every agent run the task's worktree is written into a *shadow* git dir as a tree object, so an
// owner can undo what an agent did to the files. The shadow dir borrows the real repo's objects through
// `objects/info/alternates`, and uses a temporary GIT_INDEX_FILE with `add` + `write-tree`: the real index, refs,
// HEAD and stash are never read for writing. Files over 8 MB, trees past 20k files, and ignored paths
// (.gitignore, .git/info/exclude, node_modules) are left out, and so are left alone by a rollback.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./integrity";

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 20_000;

export interface SnapshotRun { at: string; cwd: string; pre?: string; post?: string; skipped?: string[]; truncated?: boolean }
export interface SnapshotMeta { runs: SnapshotRun[] }

export const snapshotRoot = (): string => process.env.NOOP_SNAPSHOT_DIR ?? join(homedir(), ".noop", "snapshots");
const taskDir = (id: string) => join(snapshotRoot(), id.replace(/[^\w.-]/g, "_"));
const metaFile = (id: string) => join(taskDir(id), "runs.json");

type Out = { code: number; out: Buffer; err: string };
async function git(args: string[], env: Record<string, string | undefined>, cwd: string, input?: string | Buffer): Promise<Out> {
  const p = Bun.spawn(["git", "--literal-pathspecs", ...args], {
    cwd, env: { ...process.env, ...env } as Record<string, string>, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  return { code, out: Buffer.from(out), err };
}
const ok = (r: Out, what: string, raw = false) => { if (r.code) throw new Error(`git ${what}: ${r.err.trim().split("\n").pop()}`); const t = r.out.toString(); return raw ? t : t.trim(); };

/** The worktree's own root, or undefined when `cwd` is not the top of a git work tree (a plain folder, or a
 *  folder that only holds a clone: those are not snapshotted). */
async function worktreeRoot(cwd: string): Promise<string | undefined> {
  const r = await git(["rev-parse", "--show-toplevel"], {}, cwd).catch(() => undefined);
  if (!r || r.code) return undefined;
  const top = r.out.toString().trim();
  // realpath both sides: on macOS tmp dirs live under /var -> /private/var, which git reports resolved
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return real(top) === real(cwd) ? top : undefined;
}

/** When `cwd` is a clean checkout of a commit whose tree fits the snapshot limits, that tree id already describes
 *  it exactly: the slow path would only write the same files back into the shadow repo. Anything unusual returns
 *  undefined so the existing snapshot path keeps the same `skipped` and `truncated` results. */
async function cleanHeadTree(cwd: string): Promise<string | undefined> {
  const status = await git(["status", "--porcelain=v1", "--untracked-files=normal"], {}, cwd).catch(() => undefined);
  if (!status || status.code !== 0 || status.out.toString().trim().length > 0) return undefined;
  const tree = await git(["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], {}, cwd).catch(() => undefined);
  if (!tree || tree.code !== 0) return undefined;
  const treeId = tree.out.toString().trim();
  if (!treeId) return undefined;
  const listed = await git(["ls-tree", "-r", "-l", "-z", "HEAD"], {}, cwd).catch(() => undefined);
  if (!listed || listed.code !== 0) return undefined;
  const records = listed.out.toString().split("\0").filter(Boolean);
  if (records.length > MAX_FILES) return undefined;
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab < 0) return undefined;
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const size = meta[meta.length - 1] ?? "";
    if (size !== "-" && Number(size) > MAX_FILE_BYTES) return undefined;
    const path = record.slice(tab + 1);
    if (path === "node_modules" || path.startsWith("node_modules/") || path.includes("/node_modules/")) return undefined;
  }
  return treeId;
}

async function shadow(id: string, cwd: string): Promise<{ gitDir: string; env: Record<string, string> }> {
  const gitDir = join(taskDir(id), "git");
  if (!existsSync(join(gitDir, "HEAD"))) {
    mkdirSync(taskDir(id), { recursive: true });
    ok(await git(["init", "--bare", "--quiet", gitDir], {}, cwd), "init shadow");
    await git(["config", "gc.auto", "0"], { GIT_DIR: gitDir }, cwd);
  }
  const common = ok(await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], {}, cwd), "rev-parse");
  const alt = join(gitDir, "objects", "info", "alternates");
  mkdirSync(dirname(alt), { recursive: true });
  writeFileSync(alt, `${join(common, "objects")}\n`);
  // the real repo's exclude rules (.gitignore files come with the work tree) plus node_modules
  const exclude = join(common, "info", "exclude");
  mkdirSync(join(gitDir, "info"), { recursive: true });
  writeFileSync(join(gitDir, "info", "exclude"), `${existsSync(exclude) ? readFileSync(exclude, "utf8") : ""}\nnode_modules/\n`);
  return { gitDir, env: { GIT_DIR: gitDir, GIT_WORK_TREE: cwd } };
}

async function withIndex<T>(fn: (index: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "noop-snap-"));
  try { return await fn(join(dir, "index")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Write the work tree at `cwd` into the task's shadow repo; returns the tree id. Never touches the real repo's
 *  index, refs or stash. */
export async function snapshotTree(id: string, cwd: string): Promise<{ tree: string; skipped: string[]; truncated: boolean } | undefined> {
  if (!(await worktreeRoot(cwd))) return undefined;
  const fast = await cleanHeadTree(cwd);
  // a clean HEAD tree is already reachable from HEAD, so no shadow repo or pin is needed for it
  if (fast) return { tree: fast, skipped: [], truncated: false };
  const { env } = await shadow(id, cwd);
  return withIndex(async (index) => {
    const e = { ...env, GIT_INDEX_FILE: index };
    const listed = ok(await git(["ls-files", "-z", "-o", "--exclude-standard"], e, cwd), "ls-files", true);
    const skipped: string[] = [];
    const keep: string[] = [];
    let truncated = false;
    for (const f of listed.split("\0").filter(Boolean)) {
      let st; try { st = lstatSync(join(cwd, f)); } catch { continue; }
      if (st.isFile() && st.size > MAX_FILE_BYTES) { skipped.push(f); continue; }
      if (keep.length >= MAX_FILES) { truncated = true; skipped.push(f); continue; }
      keep.push(f);
    }
    if (keep.length) ok(await git(["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], e, cwd, keep.join("\0")), "add");
    const tree = ok(await git(["write-tree"], e, cwd), "write-tree");
    // pin the tree by a local ref in the shadow repo so the source repo's git gc cannot prune it
    try { await git(["update-ref", `refs/noop-snapshots/${tree}`, tree], env, cwd); } catch {}
    return { tree, skipped: skipped.slice(0, 200), truncated };
  });
}

const load = (id: string): SnapshotMeta => { try { return JSON.parse(readFileSync(metaFile(id), "utf8")); } catch { return { runs: [] }; } };
const save = (id: string, m: SnapshotMeta) => { mkdirSync(taskDir(id), { recursive: true }); writeFileAtomic(metaFile(id), JSON.stringify(m, null, 1)); };
/** Prune old snapshot task dirs: keep the newest 50 and anything younger than 14 days. */
export function pruneSnapshots(now = Date.now()): number {
  const root = snapshotRoot();
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return 0; }
  const rows = names.map((name) => {
    const p = join(root, name);
    let m = 0;
    try { m = statSync(p).mtimeMs; } catch {}
    return { p, m };
  }).sort((a, b) => b.m - a.m);
  let removed = 0;
  rows.forEach((r, i) => {
    if (i >= 50 || now - r.m > 14 * 86_400_000) { try { rmSync(r.p, { recursive: true, force: true }); removed++; } catch {} }
  });
  return removed;
}
export const snapshotRuns = (id: string): SnapshotRun[] => load(id).runs;

/** Snapshot before a run; returns a function that snapshots after it. Never throws: a task must not fail
 *  because its safety net did. */
export async function beginRunSnapshot(id: string, cwd: string): Promise<() => Promise<void>> {
  let run: SnapshotRun | undefined;
  try {
    const s = await snapshotTree(id, cwd);
    if (s) {
      run = { at: new Date().toISOString(), cwd, pre: s.tree, skipped: s.skipped.length ? s.skipped : undefined, truncated: s.truncated || undefined };
      const m = load(id); m.runs = [...m.runs, run].slice(-20); save(id, m);
      try { pruneSnapshots(); } catch {}
    }
  } catch {}
  return async () => {
    if (!run) return;
    try {
      const s = await snapshotTree(id, cwd);
      if (!s) return;
      run!.post = s.tree;
      const m = load(id); const at = m.runs.findIndex((r) => r.at === run!.at); if (at >= 0) m.runs[at] = run!; save(id, m);
    } catch {}
  };
}

export interface RollbackResult { restored: string[]; removed: string[]; run: SnapshotRun; undoTree?: string }

/** Put the task's work tree back as it was before run `n` (1-based; default the latest). The tree as it is now is
 *  recorded first as a new run entry, so a rollback can itself be rolled back. Files that were skipped (too big,
 *  ignored) are not touched. */
export async function rollbackTask(id: string, opts: { run?: number; dryRun?: boolean } = {}): Promise<RollbackResult> {
  const m = load(id);
  const run = opts.run ? m.runs[opts.run - 1] : m.runs[m.runs.length - 1];
  if (!run?.pre) throw new Error(`no snapshot for ${id}${m.runs.length ? ` run ${opts.run}` : ""}: runs are snapshotted only in a git work tree`);
  const cwd = run.cwd;
  if (!existsSync(cwd)) throw new Error(`the workspace ${cwd} is gone`);
  const { env } = await shadow(id, cwd);
  const now = await snapshotTree(id, cwd);
  if (!now) throw new Error(`${cwd} is no longer a git work tree`);
  // diff-tree <now> <pre>: "D" = only in the tree as it is now (remove); anything else exists in pre (restore)
  const parts = ok(await git(["diff-tree", "-r", "--no-renames", "--name-status", "-z", now.tree, run.pre], env, cwd), "diff-tree", true).split("\0").filter(Boolean);
  const removed: string[] = [], restored: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) (parts[i] === "D" ? removed : restored).push(parts[i + 1]!);
  const toRemove = removed, toRestore = restored;
  if (opts.dryRun) return { restored, removed, run };
  const undo = { at: new Date().toISOString(), cwd, pre: now.tree, post: run.pre };
  m.runs = [...m.runs, undo]; save(id, m);
  for (const f of toRemove) {
    const p = join(cwd, f);
    rmSync(p, { force: true });
    for (let d = dirname(p); d !== cwd && d.startsWith(cwd); d = dirname(d)) { try { rmdirSync(d); } catch { break; } }
  }
  if (toRestore.length) await withIndex(async (index) => {
    const e = { ...env, GIT_INDEX_FILE: index };
    ok(await git(["read-tree", run.pre!], e, cwd), "read-tree");
    for (const f of toRestore) { // a file replacing a directory (or the reverse): clear what is in the way
      const p = join(cwd, f);
      try { if (lstatSync(p).isDirectory()) rmSync(p, { recursive: true, force: true }); } catch {}
    }
    ok(await git(["checkout-index", "-f", "-q", "-z", "--stdin"], e, cwd, toRestore.join("\0")), "checkout-index");
  });
  return { restored, removed, run, undoTree: now.tree };
}

export const hasSnapshots = (id: string) => existsSync(metaFile(id)) && readdirSync(taskDir(id)).length > 0;
