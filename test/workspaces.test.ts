import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { workspaceNote } from "../src/runner";
import { cachedBareRepo, isOwnerRepo, localCheckout, prewarmWorktree, repoCacheRoot, resetLocalFetchCache, strayWorkspaces, taskWorkspace, workspaceName } from "../src/workspaces";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

async function repoIn(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await $`git -C ${dir} init -q -b main && git -C ${dir} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign --allow-empty -m init`.quiet();
  writeFileSync(join(dir, "README.md"), "x");
  await $`git -C ${dir} add README.md && git -C ${dir} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m readme`.quiet();
  return dir;
}

test("a repo task runs in its own worktree under the workspace root, never in the owner's checkout", async () => {
  const home = tmp("noop-ws-");
  const repo = await repoIn(join(home, "work", "nsh"));
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  const dir = await taskWorkspace({ id: "T-1", repo }, cfg, "/hub");
  expect(dir).toBe(join(home, ".noop", "work", "nsh-T-1"));
  expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("x");
  // the owner's checkout keeps its branch; the worktree is detached so the agent makes its own branch
  expect((await $`git -C ${repo} branch --show-current`.text()).trim()).toBe("main");
  expect((await $`git -C ${dir} branch --show-current`.text()).trim()).toBe("");
  // an empty folder left by an earlier failed attempt becomes the worktree
  mkdirSync(join(home, ".noop", "work", "nsh-T-5"));
  expect(existsSync(join(await taskWorkspace({ id: "T-5", repo }, cfg, "/hub"), "README.md"))).toBe(true);
  // a resumed task finds the same worktree
  writeFileSync(join(dir, "wip.txt"), "keep");
  expect(await taskWorkspace({ id: "T-1", repo }, cfg, "/hub")).toBe(dir);
  expect(existsSync(join(dir, "wip.txt"))).toBe(true);
  // tasks without a repo keep the fallback (the hub)
  expect(await taskWorkspace({ id: "T-2" }, cfg, "/hub")).toBe("/hub");
});

test("when no worktree can be made the task still runs under the workspace root", async () => {
  const home = tmp("noop-ws-");
  const notRepo = join(home, "work", "plain");
  mkdirSync(notRepo, { recursive: true });
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  const dir = await taskWorkspace({ id: "T-3", repo: notRepo }, cfg, "/hub");
  expect(dir).toBe(join(home, ".noop", "work", workspaceName(notRepo, "T-3")));
  expect(existsSync(dir)).toBe(true);
});

test("a repo given as owner/name resolves to the local main checkout with that origin", async () => {
  const home = tmp("noop-ws-");
  const work = join(home, "work");
  const cfg = { resources: { work_dirs: [work], workspace_dir: join(home, ".noop", "work") } };
  const add = async (path: string, url: string) => { const d = await repoIn(join(work, path)); await $`git -C ${d} remote add origin ${url}`.quiet(); return d; };
  await add("web", "git@github.com:other/web.git"); // same name, different owner
  const side = await add("acme/a-side-clone", "https://github.com/acme/web.git");
  const web = await add("acme/web", "https://github.com/Acme/web.git"); // one folder down
  await $`git -C ${web} worktree add -q --detach ${join(work, "acme", "web-wt")}`.quiet();
  expect(localCheckout("acme/web", cfg)).toBe(web); // not the side clone, the linked worktree or other/web
  expect(localCheckout(side, cfg)).toBe(side); // a path is used as is
});

test("a bare repo name resolves to the one main checkout in a folder of that name", async () => {
  const home = tmp("noop-ws-");
  const work = join(home, "work"), other = join(home, "src");
  const cfg = { resources: { work_dirs: [work, other], workspace_dir: join(home, ".noop", "work") } };
  const datum = await repoIn(join(work, "Datum"));
  await $`git -C ${datum} worktree add -q --detach ${join(other, "datum")}`.quiet(); // same name, but a linked worktree
  const nested = await repoIn(join(work, "org", "api"));
  await repoIn(join(work, "a", "web"));
  await repoIn(join(work, "b", "web"));
  expect(localCheckout("datum", cfg)).toBe(datum); // case-insensitive, not the linked worktree
  expect(localCheckout("api", cfg)).toBe(nested); // one folder down
  for (const r of ["web", "missing"]) expect(existsSync(localCheckout(r, cfg))).toBe(false); // ambiguous or unknown: the caller journals it
});

test("an owner/name without a local checkout is journaled and runs in an empty folder", async () => {
  const home = tmp("noop-ws-");
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work"), auto_clone: false } };
  const lines: string[] = [];
  const dir = await taskWorkspace({ id: "T-4", repo: "acme/core-api" }, cfg, "/hub", (l) => lines.push(l));
  expect(dir).toBe(join(home, ".noop", "work", "core-api-T-4"));
  expect(existsSync(dir)).toBe(true);
  expect(lines).toEqual(["no local checkout of acme/core-api; running in an empty folder"]);
});

test("strayWorkspaces lists worktrees and task folders left next to or inside the owner's repos", async () => {
  const home = tmp("noop-ws-");
  const repo = await repoIn(join(home, "work", "nsh"));
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work"), scratch_dirs: [] } };
  await taskWorkspace({ id: "T-9", repo }, cfg, "/hub"); // managed: not stray
  await $`git -C ${repo} worktree add -q --detach ${join(home, "work", "nsh-T-11040")}`.quiet();
  await $`git -C ${repo} worktree add -q --detach ${join(repo, ".claude", "worktrees", "agent-a1")}`.quiet();
  await $`git -C ${repo} worktree add -q --detach ${join(home, "elsewhere")}`.quiet();
  const stray = await strayWorkspaces(cfg, home);
  const kinds = Object.fromEntries(stray.map((s) => [s.path, s.kind]));
  expect(kinds).toEqual({
    [join(home, "elsewhere")]: "worktree",
    [join(home, "work", "nsh-T-11040")]: "task-dir",
    [join(repo, ".claude", "worktrees", "agent-a1")]: "claude-worktree",
  });
  // listing removes nothing
  expect(existsSync(join(home, "work", "nsh-T-11040"))).toBe(true);
});

test("the prompt points the agent at its worktree and keeps it out of the owner's checkout", () => {
  const ws = tmp("noop-ws-");
  writeFileSync(join(ws, ".git"), "gitdir: x");
  const note = workspaceNote({ id: "T-7", repo: "~/work/nsh", workspace: ws }, "/h/.noop/data");
  expect(note).toContain(`${ws} — your own git worktree of ~/work/nsh`);
  expect(note).toContain("never switch its branch");
  expect(note).toContain("~/.noop/work");
  expect(note).not.toContain("agent-hub");
  // no checkout was found: the prompt does not claim there is one
  const bare = tmp("noop-ws-");
  const bareNote = () => workspaceNote({ id: "T-7", repo: "acme/core-api", workspace: bare }, "/h/.noop/data");
  expect(bareNote()).toContain("made no git worktree of acme/core-api");
  mkdirSync(join(bare, ".git")); // the agent cloned it there itself
  expect(bareNote()).not.toContain("your own git worktree");
  expect(workspaceNote({ id: "T-8" }, "/h/.noop/data").startsWith("/h/.noop/data")).toBe(true);
});

test("owner/repo auto-clones a shared bare mirror and makes detached worktrees without network", async () => {
  const home = tmp("noop-ws-");
  const src = await repoIn(join(home, "src"));
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work") } };
  let clones = 0;
  const clone = async (_repo: string, dest: string) => { clones++; await $`git clone --bare ${src} ${dest}`.quiet(); return true; };
  const opts = { home, clone };
  expect(repoCacheRoot(cfg, home)).toBe(join(home, ".noop", "repos"));
  expect(isOwnerRepo("acme/core-api")).toBe(true);
  expect(isOwnerRepo("~/work/nsh")).toBe(false);
  const bare = join(home, ".noop", "repos", "acme", "core-api.git");
  const d1 = await taskWorkspace({ id: "T-101", repo: "acme/core-api" }, cfg, "/hub", () => {}, opts);
  expect(existsSync(join(bare, "HEAD"))).toBe(true);
  expect(d1).toBe(join(home, ".noop", "work", "core-api-T-101"));
  expect(readFileSync(join(d1, "README.md"), "utf8")).toBe("x");
  expect((await $`git -C ${d1} branch --show-current`.text()).trim()).toBe("");
  const d2 = await taskWorkspace({ id: "T-102", repo: "acme/core-api" }, cfg, "/hub", () => {}, opts);
  expect(clones).toBe(1); // reused the bare mirror instead of cloning again
  expect(d2).toBe(join(home, ".noop", "work", "core-api-T-102"));
  expect(readFileSync(join(d2, "README.md"), "utf8")).toBe("x");
});

test("parallel tasks for the same repo serialize on the bare mirror lock and clone once", async () => {
  const home = tmp("noop-ws-");
  const src = await repoIn(join(home, "src"));
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work") } };
  let clones = 0;
  const clone = async (_repo: string, dest: string) => {
    clones++;
    await Bun.sleep(30);
    await $`git clone --bare ${src} ${dest}`.quiet();
    return true;
  };
  const [a, b] = await Promise.all([
    taskWorkspace({ id: "T-201", repo: "acme/concurrent" }, cfg, "/hub", () => {}, { home, clone }),
    taskWorkspace({ id: "T-202", repo: "acme/concurrent" }, cfg, "/hub", () => {}, { home, clone }),
  ]);
  expect(clones).toBe(1);
  expect(readFileSync(join(a, "README.md"), "utf8")).toBe("x");
  expect(readFileSync(join(b, "README.md"), "utf8")).toBe("x");
  expect(existsSync(join(home, ".noop", "repos", "acme", "concurrent.git", "HEAD"))).toBe(true);
});

test("local checkout fetches respect the cooldown and deduplicate parallel worktrees", async () => {
  const home = tmp("noop-ws-");
  const repo = await repoIn(join(home, "work", "nsh"));
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  let calls = 0;
  const localFetch = async () => { calls++; return true; };
  resetLocalFetchCache();
  expect(await taskWorkspace({ id: "T-401", repo }, cfg, "/hub", () => {}, { localFetch })).toBe(join(home, ".noop", "work", "nsh-T-401"));
  expect(await taskWorkspace({ id: "T-402", repo }, cfg, "/hub", () => {}, { localFetch })).toBe(join(home, ".noop", "work", "nsh-T-402"));
  expect(calls).toBe(1);
  resetLocalFetchCache();
  const slowFetch = async () => { calls++; await Bun.sleep(50); return true; };
  const [a, b] = await Promise.all([
    taskWorkspace({ id: "T-403", repo }, cfg, "/hub", () => {}, { localFetch: slowFetch }),
    taskWorkspace({ id: "T-404", repo }, cfg, "/hub", () => {}, { localFetch: slowFetch }),
  ]);
  expect(calls).toBe(2); // one more total: the two parallel worktrees shared one fetch
  expect(readFileSync(join(a, "README.md"), "utf8")).toBe("x");
  expect(readFileSync(join(b, "README.md"), "utf8")).toBe("x");
});

test("prewarm runs only for a fresh JS/TS worktree and can be turned off", async () => {
  const home = tmp("noop-ws-");
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  const withLock = await repoIn(join(home, "work", "jsrepo"));
  writeFileSync(join(withLock, "package.json"), "{}\n");
  writeFileSync(join(withLock, "bun.lock"), "lock\n");
  await $`git -C ${withLock} add package.json bun.lock && git -C ${withLock} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m deps`.quiet();
  let warmed: string[] = [];
  const prewarm = async (dir: string) => { warmed.push(dir); };
  const fresh = await taskWorkspace({ id: "T-501", repo: withLock }, cfg, "/hub", () => {}, { prewarm });
  expect(warmed).toEqual([fresh]);
  // resuming an existing non-empty worktree does not prewarm again
  writeFileSync(join(fresh, "wip.txt"), "keep");
  warmed = [];
  expect(await taskWorkspace({ id: "T-501", repo: withLock }, cfg, "/hub", () => {}, { prewarm })).toBe(fresh);
  expect(warmed).toEqual([]);
  // resources.prewarm_js = false turns it off
  const offCfg = { resources: { workspace_dir: join(home, ".noop", "work"), prewarm_js: false } };
  await taskWorkspace({ id: "T-502", repo: withLock }, offCfg, "/hub", () => {}, { prewarm });
  expect(warmed).toEqual([]);
  // without a Bun lockfile there is nothing to prewarm with
  const noLock = await repoIn(join(home, "work", "nolock"));
  writeFileSync(join(noLock, "package.json"), "{}\n");
  await $`git -C ${noLock} add package.json && git -C ${noLock} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m pkg`.quiet();
  await taskWorkspace({ id: "T-503", repo: noLock }, cfg, "/hub", () => {}, { prewarm });
  expect(warmed).toEqual([]);
});

test("prewarmWorktree skips node_modules that already exist", async () => {
  const dir = tmp("noop-prewarm-");
  writeFileSync(join(dir, "package.json"), "{}\n");
  writeFileSync(join(dir, "bun.lockb"), "lock\n");
  mkdirSync(join(dir, "node_modules"));
  let calls = 0;
  await prewarmWorktree(dir, {}, { prewarm: async () => { calls++; } });
  expect(calls).toBe(0);
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  await prewarmWorktree(dir, {}, { prewarm: async () => { calls++; } });
  expect(calls).toBe(1);
});

test("a failed auto-clone falls back to an empty folder and says so", async () => {
  const home = tmp("noop-ws-");
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work") } };
  const lines: string[] = [];
  const dir = await taskWorkspace({ id: "T-301", repo: "acme/missing" }, cfg, "/hub", (l) => lines.push(l),
    { home, clone: async () => false });
  expect(dir).toBe(join(home, ".noop", "work", "missing-T-301"));
  expect(existsSync(dir)).toBe(true);
  expect(lines).toEqual(["auto-clone of acme/missing failed; running in an empty folder"]);
  // direct helper also returns null on failure
  expect(await cachedBareRepo("acme/other", cfg, { home, clone: async () => false })).toBeNull();
});
