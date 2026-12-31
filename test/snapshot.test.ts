import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginRunSnapshot, rollbackTask, snapshotRuns } from "../src/snapshot";
import { parseResult, runAgent } from "../src/runner";

let root: string, repo: string;
const sh = (args: string[], cwd = repo) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};
const w = (f: string, c: string) => { mkdirSync(join(repo, f, ".."), { recursive: true }); writeFileSync(join(repo, f), c); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snaptest-"));
  process.env.NOOP_SNAPSHOT_DIR = join(root, "snaps");
  repo = join(root, "repo");
  mkdirSync(repo);
  sh(["init", "-q"]);
  w(".gitignore", "ignored.log\n");
  w("a.txt", "one\n"); w("dir/b.txt", "bee\n"); w("run.sh", "#!/bin/sh\n");
  Bun.spawnSync(["chmod", "+x", join(repo, "run.sh")]);
  sh(["add", "-A"]); sh(["commit", "-qm", "init"]);
  w("untracked.txt", "u\n"); // untracked before the run
  w("ignored.log", "keep me\n");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); delete process.env.NOOP_SNAPSHOT_DIR; });

const realState = () => ({
  index: readFileSync(join(repo, ".git", "index")).toString("hex"),
  stash: sh(["stash", "list"]), refs: sh(["for-each-ref"]), head: sh(["rev-parse", "HEAD"]),
});

test("an agent's edits, new files, deletions and mode changes are fully undone by rollback", async () => {
  sh(["stash", "list"]);
  const before = realState();
  const finish = await beginRunSnapshot("T-0001", repo);
  // the agent: edit, delete, add, replace a dir by a file, change a mode, make a symlink
  w("a.txt", "changed\n"); rmSync(join(repo, "dir"), { recursive: true }); w("dir", "now a file\n");
  w("new/deep/c.txt", "new\n"); rmSync(join(repo, "untracked.txt")); writeFileSync(join(repo, "ignored.log"), "agent touched\n");
  Bun.spawnSync(["chmod", "-x", join(repo, "run.sh")]); symlinkSync("a.txt", join(repo, "link"));
  sh(["add", "a.txt"]); // the agent stages something: rollback must not care about the real index
  await finish();
  const mid = realState();
  expect(snapshotRuns("T-0001")[0]!.post).not.toBe(snapshotRuns("T-0001")[0]!.pre);

  const dry = await rollbackTask("T-0001", { dryRun: true });
  expect(dry.removed.sort()).toEqual(["dir", "link", "new/deep/c.txt"].sort());
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("changed\n"); // dry run wrote nothing

  const r = await rollbackTask("T-0001");
  expect(r.restored).toContain("a.txt");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
  expect(readFileSync(join(repo, "dir/b.txt"), "utf8")).toBe("bee\n");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("u\n");
  expect(existsSync(join(repo, "new"))).toBe(false);
  expect(existsSync(join(repo, "link"))).toBe(false);
  expect(Bun.spawnSync(["test", "-x", join(repo, "run.sh")]).exitCode).toBe(0);
  expect(readFileSync(join(repo, "ignored.log"), "utf8")).toBe("agent touched\n"); // ignored paths are out of scope
  // snapshotting and rolling back never touched the real index, refs, HEAD or stash
  expect(realState()).toEqual(mid);
  expect(mid.stash).toBe(before.stash);
  expect(mid.refs).toBe(before.refs);
  expect(mid.head).toBe(before.head);

  // the rollback can itself be rolled back
  await rollbackTask("T-0001");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("changed\n");
  expect(existsSync(join(repo, "new/deep/c.txt"))).toBe(true);
});

test("a real stash and index survive a run snapshot byte for byte", async () => {
  w("a.txt", "stashed\n"); sh(["stash", "push", "-q"]);
  w("dir/b.txt", "staged\n"); sh(["add", "dir/b.txt"]);
  const before = realState();
  expect(before.stash).toContain("stash@{0}");
  const finish = await beginRunSnapshot("T-0002", repo);
  w("a.txt", "x\n");
  await finish();
  await rollbackTask("T-0002");
  expect(realState()).toEqual(before);
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
});

test("oversized files and node_modules are skipped and left alone", async () => {
  w("node_modules/pkg/index.js", "x\n");
  writeFileSync(join(repo, "big.bin"), Buffer.alloc(8 * 1024 * 1024 + 1));
  const finish = await beginRunSnapshot("T-0003", repo);
  const run = snapshotRuns("T-0003")[0]!;
  expect(run.skipped).toEqual(["big.bin"]);
  w("a.txt", "changed\n"); w("node_modules/pkg/index.js", "agent\n"); writeFileSync(join(repo, "big.bin"), Buffer.alloc(9 * 1024 * 1024));
  await finish();
  await rollbackTask("T-0003");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
  expect(readFileSync(join(repo, "node_modules/pkg/index.js"), "utf8")).toBe("agent\n");
  expect(Bun.file(join(repo, "big.bin")).size).toBe(9 * 1024 * 1024);
  // the oversize file never entered the shadow object store
  const shadow = join(root, "snaps", "T-0003", "git");
  const tree = Bun.spawnSync(["git", "--git-dir", shadow, "ls-tree", "-r", "--name-only", run.pre!], { stdout: "pipe" }).stdout.toString();
  expect(tree).not.toContain("big.bin"); expect(tree).not.toContain("node_modules");
});

test("a folder that is not a git work tree is not snapshotted and does not break the run", async () => {
  const plain = join(root, "plain"); mkdirSync(plain);
  const finish = await beginRunSnapshot("T-0004", plain);
  await finish();
  expect(snapshotRuns("T-0004")).toEqual([]);
  await expect(rollbackTask("T-0004")).rejects.toThrow(/no snapshot/);
});

test("a clean repo uses the HEAD tree without creating the shadow repo", async () => {
  sh(["add", "-A"]); sh(["commit", "-qm", "clean"]);
  const finish = await beginRunSnapshot("T-0101", repo);
  const run = snapshotRuns("T-0101")[0]!;
  expect(run.pre).toBe(sh(["rev-parse", "HEAD^{tree}"]).trim());
  expect(existsSync(join(root, "snaps", "T-0101", "git"))).toBe(false);
  w("a.txt", "changed\n");
  w("new.txt", "added\n");
  await finish();
  expect(snapshotRuns("T-0101")[0]!.post).not.toBe(run.pre);
  await rollbackTask("T-0101");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
  expect(existsSync(join(repo, "new.txt"))).toBe(false);
});

test("a committed file over MAX_FILE_BYTES falls back to the slow path and is skipped", async () => {
  writeFileSync(join(repo, "big.bin"), Buffer.alloc(8 * 1024 * 1024 + 1));
  sh(["add", "-A"]); sh(["commit", "-qm", "big"]);
  const finish = await beginRunSnapshot("T-0102", repo);
  const run = snapshotRuns("T-0102")[0]!;
  expect(run.skipped).toEqual(["big.bin"]);
  expect(run.pre).not.toBe(sh(["rev-parse", "HEAD^{tree}"]).trim());
  await finish();
  await rollbackTask("T-0102");
  expect(Bun.file(join(repo, "big.bin")).size).toBe(8 * 1024 * 1024 + 1);
});

test("skipSnapshot leaves no run snapshot behind", async () => {
  const block = '```json\n{"status":"done","summary":"read only"}\n```';
  const cfg = { clis: { fake: { command: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(block)})`] } } } as any;
  const log = join(root, "T-0005-1234567890123.log");
  const out = await runAgent("fake", "prompt", repo, cfg, log, false, {}, true, undefined, { skipSnapshot: true });
  expect(parseResult(out).status).toBe("done");
  expect(snapshotRuns("T-0005")).toEqual([]);
  expect(existsSync(join(root, "snaps", "T-0005"))).toBe(false);
});
