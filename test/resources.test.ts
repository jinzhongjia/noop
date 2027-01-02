import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alertStatePath, allowedParallel, busyShare, canRunHeavy, cleanupLine, diskAlertDue, heldForOwner, pressureOf, readAlertState, settling, staleDerivedData, writeAlertState } from "../src/resources";

test("busyShare measures the busy fraction of a CPU tick delta", () => {
  expect(busyShare(null, { idle: 100, total: 200 })).toBeNull(); // no baseline
  expect(busyShare({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeNull(); // no time passed
  expect(busyShare({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(0.5);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 200, total: 300 })).toBe(0);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 100, total: 300 })).toBe(1);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 50, total: 100 })).toBeNull(); // counters went backwards
});

test("pressureOf prefers measured CPU utilisation and falls back to load/cores", () => {
  const mac = { cores: 8, load1: 12.4, loadRatio: 1.55, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  expect(pressureOf({ ...mac, cpuBusyPct: 33 })).toBe(0.33);
  expect(pressureOf({ ...mac, cpuBusyPct: null })).toBe(1.55);
  expect(pressureOf(mac)).toBe(1.55); // absent = unknown
});

// The regression the owner reported: this Mac is two thirds idle but loadavg counts every GUI thread, so
// loadRatio ~1.5-4 pinned the fleet to one agent while host.max_parallel was 4.
test("allowedParallel honours max_parallel when the CPU is idle even if loadavg says otherwise", () => {
  const idleMac = { cores: 8, load1: 12.4, loadRatio: 1.55, cpuBusyPct: 33, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  const cfg = { host: { max_parallel: 4 } } as any;
  expect(allowedParallel(idleMac, cfg, 0)).toBe(4);
  expect(allowedParallel(idleMac, cfg, 3)).toBe(4);
  // the throttle must still bite when the CPU is genuinely saturated
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 95 }, cfg, 0)).toBe(1);
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 95 }, cfg, 3)).toBe(3);
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 80 }, cfg, 0)).toBe(2);
});

test("allowedParallel still stops on low memory/disk and falls back to cores/3", () => {
  const s = { cores: 8, load1: 1, loadRatio: 0.12, cpuBusyPct: 20, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  expect(allowedParallel({ ...s, memFreePct: 8 }, { host: { max_parallel: 4 } } as any, 0)).toBe(0);
  expect(allowedParallel({ ...s, diskFreeGB: 3 }, { host: { max_parallel: 4 } } as any, 2)).toBe(1);
  expect(allowedParallel(s, {} as any, 0)).toBe(2); // max(2, floor(8/3))
});

// huacnlee-omarchy-lb, 2026-12-23: 24 cores and 33 GB started 8 and more agents; systemd-oomd killed the daemon 7 times.
test("allowedParallel fits the default number of agents to the machine's memory", () => {
  const s = { cores: 24, load1: 2, loadRatio: 0.08, cpuBusyPct: 10, memFreePct: 60, diskFreeGB: 1400, diskFreePct: 70 };
  expect(allowedParallel(s, {} as any, 0)).toBe(8); // memory unknown: cores/3
  expect(allowedParallel({ ...s, memTotalGB: 33 }, {} as any, 0)).toBe(5);
  expect(allowedParallel({ ...s, memTotalGB: 128 }, {} as any, 0)).toBe(8);
  expect(allowedParallel({ ...s, memTotalGB: 8 }, {} as any, 0)).toBe(2);
  expect(allowedParallel({ ...s, memTotalGB: 33 }, { host: { max_parallel: 9 } } as any, 0)).toBe(9); // the owner's number wins
  expect(allowedParallel({ ...s, memTotalGB: 33 }, { resources: { mem_per_agent_gb: 11 } } as any, 0)).toBe(3);
});

test("allowedParallel adds no agent while memory is low, and keeps those running", () => {
  const s = { cores: 24, load1: 2, loadRatio: 0.08, cpuBusyPct: 10, memFreePct: 18, diskFreeGB: 1400, diskFreePct: 70, memTotalGB: 33 };
  expect(allowedParallel(s, {} as any, 3)).toBe(3);
  expect(allowedParallel(s, {} as any, 0)).toBe(1);
  expect(allowedParallel({ ...s, memFreePct: 20 }, {} as any, 3)).toBe(5);
  expect(allowedParallel(s, { host: { max_parallel: 0 } } as any, 0)).toBe(0);
});

// 2026-12-29 12:22: a usage limit reset and 21 agents started within a minute, each seeing the same free memory.
test("a full queue starts no more agents at once than memory can take, and goes on once they have settled", () => {
  const s = { cores: 24, load1: 2, loadRatio: 0.08, cpuBusyPct: 10, memFreePct: 79, diskFreeGB: 1400, diskFreePct: 70, memTotalGB: 33 };
  const cfg = { host: { max_parallel: 20 } } as any;
  const burst = (settled: number, c = cfg) => {
    let running = settled;
    while (running < allowedParallel(s, c, running, running - settled)) running++;
    return running;
  };
  expect(burst(0)).toBe(5);
  expect(burst(5)).toBe(10); // the first five turned out light: max_parallel can still be reached
  expect(burst(18)).toBe(20);
  expect(burst(0, { ...cfg, resources: { mem_reserve_gb: 0 } })).toBe(20);
  expect(allowedParallel({ ...s, memFreePct: 25 }, cfg, 0, 0)).toBe(20); // an idle machine always starts one
  expect(allowedParallel({ ...s, memTotalGB: undefined }, cfg, 6, 6)).toBe(20); // memory unknown
});

test("settling counts the runs of the last 15 minutes, on Linux only", () => {
  const now = Date.parse("2026-12-29T04:30:00Z");
  const started = ["2026-12-29T04:29:00Z", "2026-12-29T04:16:00Z", "2026-12-29T04:14:00Z", undefined];
  expect(settling(started, now, "linux")).toBe(2);
  expect(settling(started, now, "darwin")).toBe(0);
});

test("allowedParallel honours max_parallel = 0 even under high CPU pressure", () => {
  const s = { cores: 2, load1: 0.2, loadRatio: 0.1, cpuBusyPct: 10, memFreePct: 70, diskFreeGB: 20, diskFreePct: 50 };
  const cfg = { host: { max_parallel: 0 } } as any;
  expect(allowedParallel(s, cfg, 0)).toBe(0);
  expect(allowedParallel({ ...s, cpuBusyPct: 80 }, cfg, 0)).toBe(0);
  expect(allowedParallel({ ...s, cpuBusyPct: 95 }, cfg, 0)).toBe(0);
  expect(allowedParallel({ ...s, cpuBusyPct: 95 }, { host: { max_parallel: -1 } } as any, 0)).toBe(0);
});

test("canRunHeavy reads the same pressure signal", () => {
  const s = { cores: 8, load1: 12, loadRatio: 1.5, cpuBusyPct: 33, memFreePct: 40, diskFreeGB: 100, diskFreePct: 30 };
  const cfg = { resources: { heavy_max_load: 0.5 } } as any;
  expect(canRunHeavy(s, cfg, 0)).toBe(true);
  expect(canRunHeavy({ ...s, cpuBusyPct: 70 }, cfg, 0)).toBe(false);
});

const plist = (date: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>LastAccessedDate</key><date>${date}</date>
<key>WorkspacePath</key><string>/x/App.xcworkspace</string></dict></plist>`;

test.skipIf(process.platform !== "darwin")("staleDerivedData picks idle and orphaned project folders only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dd-"));
  const now = Date.parse("2026-11-06T00:00:00Z");
  const mk = (name: string, date?: string) => {
    mkdirSync(join(root, name));
    if (date) writeFileSync(join(root, name, "info.plist"), plist(date));
  };
  mk("App-active", "2026-11-05T00:00:00Z");
  mk("App-idle", "2026-10-20T00:00:00Z");
  mk("App-orphan");
  utimesSync(join(root, "App-orphan"), new Date(now - 3 * 86400e3), new Date(now - 3 * 86400e3));
  for (const shared of ["ModuleCache.noindex", "SDKExplicitPrecompiledModules", "Files-abc"]) mk(shared);
  try {
    const got = (await staleDerivedData(root, 7, now)).map((p) => p.slice(root.length + 1)).sort();
    expect(got).toEqual(["App-idle", "App-orphan"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("diskAlertDue alerts once, then only after 6h or another 5GB drop", () => {
  const at = 1_800_000_000_000;
  expect(diskAlertDue({ at: 0, freeGB: Infinity }, at, 51)).toBe(true); // never alerted
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 51)).toBe(false); // the 30-min re-alert loop
  expect(diskAlertDue({ at, freeGB: 51 }, at + 5.9 * 3600_000, 50)).toBe(false);
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 46)).toBe(true); // worse by 5GB
  expect(diskAlertDue({ at, freeGB: 51 }, at + 6 * 3600_000, 51)).toBe(true); // reminder after 6h
});

test("the disk alert debounce survives a daemon restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-disk-alert-"));
  const p = join(dir, "disk-alert.json");
  try {
    expect(readAlertState(p).at).toBe(0); // no file yet: never alerted
    const alerted = { at: 1_800_000_000_000, freeGB: 21 };
    writeAlertState(alerted, p);
    expect(readAlertState(p)).toEqual(alerted);
    // a fresh daemon (self-update restart) must not page again until 6h have passed
    expect(diskAlertDue(readAlertState(p), alerted.at + 30 * 60_000, 21)).toBe(false);
    expect(diskAlertDue(readAlertState(p), alerted.at + 6.1 * 3600_000, 21)).toBe(true); // the 6h reminder still fires
    writeFileSync(p, "not json");
    expect(readAlertState(p).at).toBe(0); // a corrupt file degrades to "never alerted"
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The bug a reviewer caught on the first version of this fix: the state path was hardcoded to ~/.noop, which may
// not exist on a $NOOP_HOME or legacy ~/.agent-hub install (and two NOOP_HOMEs would share one file), so the write
// failed silently and every restart alerted again — the very bug the fix targets.
test("the disk alert state follows the machine-local home, not a hardcoded ~/.noop", () => {
  const prev = process.env.NOOP_HOME;
  const home = mkdtempSync(join(tmpdir(), "noop-home-"));
  try {
    process.env.NOOP_HOME = home;
    expect(alertStatePath()).toBe(join(home, "disk-alert.json"));
    const alerted = { at: 1_800_000_000_000, freeGB: 20 };
    writeAlertState(alerted); // no explicit path: must land under the machine-local home
    expect(existsSync(join(home, "disk-alert.json"))).toBe(true);
    expect(readAlertState()).toEqual(alerted);
  } finally {
    if (prev === undefined) delete process.env.NOOP_HOME; else process.env.NOOP_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

// The grandchild of the alert bug above: a pass that frees nothing used to journal "nothing big" anyway, 26 times in
// 8h while free space fell 23GB → 10GB, so the one line that mattered was buried.
test("cleanupLine stays silent when a pass freed nothing", () => {
  expect(cleanupLine(0, [], 10)).toBeNull();
  expect(cleanupLine(80e6, [], 10)).toBeNull(); // noise floor
  expect(cleanupLine(2.5e9, ["rust incremental caches: 2.5GB"], 43)).toBe("🧹 disk cleanup freed 2.5GB → 43GB free (rust incremental caches: 2.5GB)");
});

test("taskIdsInName finds the task a scratch dir was made for", () => {
  const { taskIdsInName } = require("../src/resources");
  expect(taskIdsInName("t10829-prof")).toEqual(["T-10829"]);
  expect(taskIdsInName("gf-10648")).toEqual(["T-10648"]);
  expect(taskIdsInName("nsh-T-H0057")).toEqual(["T-H0057"]);
  expect(taskIdsInName("allsum-nsh-T10105")).toEqual(["T-10105"]);
  expect(taskIdsInName("noop")).toEqual([]);
  expect(taskIdsInName("notes-2026-12-30")).toEqual([]);
  expect(taskIdsInName("app-T-10829-12-30")).toEqual(["T-10829"]);
  expect(taskIdsInName("T-H0320-2026-12-30.log")).toEqual(["T-H0320"]);
  expect(taskIdsInName("gf178")).toEqual([]); // a PR number, not a task id
});

test("judgeScratch keeps open-task, busy, recent and unpushed dirs and removes the rest", async () => {
  const { judgeScratch } = require("../src/resources");
  const base = { open: new Set(["T-10866"]), busy: new Set<string>(), minIdleDays: 7, closedIdleDays: 1, hasWork: async () => false, closed: (id: string) => id !== "T-8080" };
  expect(await judgeScratch("/w/noop-T-10866", { ...base, idleDays: 30 })).toBe("keep-open-task");
  expect(await judgeScratch("/w/nsh", { ...base, busy: new Set(["/w/nsh/sub"]), idleDays: 30 })).toBe("keep-busy");
  expect(await judgeScratch(join("/w", "nsh"), { ...base, busy: new Set(["/w/nsh/sub"]), idleDays: 30 })).toBe("keep-busy"); // native separators
  expect(await judgeScratch("/w/t10500-x", { ...base, idleDays: 0.5 })).toBe("keep-recent");
  expect(await judgeScratch("/w/t10500-x", { ...base, idleDays: 2, treeIdleDays: () => 2 })).toBe("remove");
  expect(await judgeScratch("/w/nsh", { ...base, idleDays: 2 })).toBe("keep-recent"); // shared checkout idles longer
  expect(await judgeScratch("/w/nsh", { ...base, idleDays: 8 })).toBe("remove");
  // a closed task's dir goes whatever it holds (unpushed work is archived first), unless its files are still being written
  const files = async () => "files" as const, commits = async () => "commits" as const;
  const stale = { treeIdleDays: () => 30 };
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 2, hasWork: files, ...stale })).toBe("remove");
  expect(await judgeScratch("/w/nsh-T-10500", { ...base, idleDays: 2, hasWork: commits, ...stale })).toBe("remove");
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 9, hasWork: files, treeIdleDays: () => 0.5 })).toBe("keep-recent"); // written deep inside
  expect(await judgeScratch("/w/scratch", { ...base, idleDays: 90, hasWork: files })).toBe("keep-work");
  expect(await judgeScratch("/w/port-8080", { ...base, idleDays: 90, hasWork: files, ...stale })).toBe("keep-work"); // no such task
  expect(await judgeScratch("/w/medic-x-logs", { ...base, idleDays: 2, hasWork: files, ...stale })).toBe("keep-recent");
  expect(await judgeScratch("/w/medic-x-logs", { ...base, idleDays: 8, hasWork: files, ...stale })).toBe("remove");
});

/** A bare origin with one pushed commit and a clone of it named `name`, plus a git runner. */
async function scratchRepo(root: string, name: string) {
  const { $ } = require("bun");
  const origin = join(root, "remote", "origin.git"), dir = join(root, "work", name);
  const git = (cwd: string, ...a: string[]) => $`git -C ${cwd} -c user.name=t -c user.email=t@t -c commit.gpgSign=false ${a}`.quiet();
  if (!existsSync(origin)) {
    mkdirSync(join(root, "remote"), { recursive: true });
    await $`git init -q --bare --initial-branch=main ${origin}`.quiet();
  }
  await $`git clone -q ${origin} ${dir}`.quiet();
  if ((await git(dir, "rev-parse", "--verify", "--quiet", "HEAD").nothrow()).exitCode) {
    writeFileSync(join(dir, "a.txt"), "base\n");
    await git(dir, "add", "a.txt");
    await git(dir, "commit", "-q", "-m", "base");
    await git(dir, "push", "-q", "origin", "HEAD:main");
  }
  return { dir, origin, git };
}
const old = new Date(Date.now() - 30 * 86400e3);
/** Backdates a dir, everything in it, and the git files whose times count as use. */
function ageAll(dir: string) {
  const { readdirSync, lstatSync } = require("node:fs");
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (n !== ".git" && lstatSync(p).isDirectory()) walk(p);
      utimesSync(p, old, old);
    }
    utimesSync(d, old, old);
  };
  if (existsSync(join(dir, ".git", "index"))) for (const f of ["index", "HEAD"]) utimesSync(join(dir, ".git", f), old, old);
  walk(dir);
}

/** Marks tasks as finished in the test hub. */
function closeTasks(...ids: string[]) {
  const { P, writeDoc } = require("../src/core");
  mkdirSync(P("tasks", "done"), { recursive: true });
  for (const id of ids) writeDoc(P("tasks", "done", `${id}.md`), { id, title: "closed" }, "");
}

test("reapScratch removes a closed task's dirs and archives the work no remote has", async () => {
  const { reapScratch, scratchArchive } = require("../src/resources");
  const { readdirSync } = require("node:fs");
  const { P, writeDoc } = require("../src/core");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-"));
  rmSync(scratchArchive(), { recursive: true, force: true });
  try {
    closeTasks("T-10500", "T-10501", "T-10502");
    mkdirSync(P("tasks", "rejected"), { recursive: true });
    writeDoc(P("tasks", "rejected", "T-10503.md"), { id: "T-10503", title: "cancelled" }, "");
    const { dir: clean, origin, git } = await scratchRepo(root, "app-T-10500");
    const { dir } = await scratchRepo(root, "app-T-10501");
    writeFileSync(join(dir, "a.txt"), "stashed\n");
    await git(dir, "stash");
    writeFileSync(join(dir, "a.txt"), "committed\n");
    await git(dir, "checkout", "-q", "-b", "fix");
    await git(dir, "commit", "-q", "-am", "local");
    writeFileSync(join(dir, "a.txt"), "edited\n");
    writeFileSync(join(dir, "new.txt"), "untracked\n");
    const work = join(root, "work");
    mkdirSync(join(work, "T-10502-logs"));
    writeFileSync(join(work, "T-10502-logs", "run.log"), "x");
    mkdirSync(join(work, "T-10503-cancelled"));
    writeFileSync(join(work, "T-10503-cancelled", "run.log"), "x");
    writeFileSync(join(work, "notes.txt"), "x"); // no task id
    for (const d of [clean, dir, join(work, "T-10502-logs"), join(work, "T-10503-cancelled")]) ageAll(d);
    utimesSync(join(work, "notes.txt"), old, old);
    const res = await reapScratch({ resources: { scratch_dirs: [work], scratch_stale_days: 60 } }, new Set(), true);
    expect(readdirSync(work)).toEqual(["notes.txt"]);
    expect(res.removed).toBe(4);
    const saved = readdirSync(scratchArchive());
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEndWith("-app-T-10501.bundle");
    // everything comes back into a fresh clone
    const back = join(root, "back");
    await git(root, "clone", "-q", origin, back);
    await git(back, "fetch", "-q", join(scratchArchive(), saved[0]), "refs/*:refs/restored/*");
    const restored = async (i: number) => (await git(back, "for-each-ref", "--format=%(refname)", `refs/restored/noop/uncommitted-${i}-*`)).stdout.toString().trim();
    const show = async (ref: string) => (await git(back, "show", ref)).stdout.toString();
    expect(await show("refs/restored/heads/fix:a.txt")).toBe("committed\n");
    expect(await show(`${await restored(0)}:a.txt`)).toBe("edited\n");
    expect(await show(`${await restored(0)}:new.txt`)).toBe("untracked\n");
    expect(await show(`${await restored(1)}:a.txt`)).toBe("stashed\n");
  } finally {
    rmSync(P("tasks", "rejected", "T-10503.md"), { force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(scratchArchive(), { recursive: true, force: true });
  }
}, 180_000); // dozens of git processes; a timed-out body also keeps running and shares the next test's reap pass

test("reapScratch keeps what an open task owns, names or has a worktree of, and what cannot be archived", async () => {
  const { reapScratch, scratchArchive } = require("../src/resources");
  const { P, writeDoc } = require("../src/core");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-")), work = join(root, "work");
  const task = P("tasks", "waiting", "T-10600.md");
  mkdirSync(P("tasks", "waiting"), { recursive: true });
  writeDoc(task, { id: "T-10600", title: "open" }, "Reuse the build in T-10601-build.\n");
  const reap = () => reapScratch({ resources: { scratch_dirs: [work] } }, new Set(), true);
  try {
    closeTasks("T-10601", "T-10602", "T-10603", "T-10604");
    const { dir: main, git } = await scratchRepo(root, "app-T-10602");
    await git(main, "worktree", "add", "-q", join(work, "app-T-10600"));
    const { dir: local } = await scratchRepo(root, "app-T-10603");
    await git(local, "commit", "-q", "--allow-empty", "-m", "local");
    mkdirSync(join(work, "T-10601-build"));
    for (const f of ["T-10600-check.log", "T-10604-check.log"]) { writeFileSync(join(work, f), "x"); utimesSync(join(work, f), old, old); }
    for (const d of ["app-T-10602", "app-T-10603", "T-10601-build"]) ageAll(join(work, d));
    rmSync(scratchArchive(), { recursive: true, force: true });
    writeFileSync(scratchArchive(), "in the way"); // nothing can be archived
    await reap();
    expect(existsSync(join(work, "app-T-10600"))).toBe(true);
    expect(existsSync(main)).toBe(true); // main repo of the open task's worktree
    expect(existsSync(local)).toBe(true);
    expect(existsSync(join(work, "T-10601-build"))).toBe(true);
    expect(existsSync(join(work, "T-10600-check.log"))).toBe(true);
    expect(existsSync(join(work, "T-10604-check.log"))).toBe(false);
    // the kept clone was only looked at: a later pass must not take that for use
    rmSync(scratchArchive());
    await reap();
    expect(existsSync(local)).toBe(false);
    rmSync(task);
    rmSync(join(work, "app-T-10600"), { recursive: true });
    await reap();
    expect(existsSync(main)).toBe(false);
    expect(existsSync(join(work, "T-10601-build"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(task, { force: true }); rmSync(scratchArchive(), { recursive: true, force: true }); }
}, 180_000);

test("archiveWork saves nested repos of every kind, each restorable, or throws and leaves nothing", async () => {
  const { archiveWork } = require("../src/resources");
  const { readdirSync } = require("node:fs");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-")), to = join(root, "archive"), none = async () => [];
  try {
    const { dir: seed, origin, git } = await scratchRepo(root, "seed");
    const wrap = join(root, "work", "my wrap"); // a space must not end up in a ref name
    const clone = async (path: string, ...o: string[]) => { await $`git clone -q ${o} ${o.length ? `file://${origin}` : origin} ${join(wrap, path)}`.quiet(); return join(wrap, path); };
    const commit = async (d: string, text: string, branch?: string) => {
      if (branch) await git(d, "checkout", "-q", "-b", branch);
      writeFileSync(join(d, "a.txt"), text);
      await git(d, "commit", "-q", "-am", text);
    };
    for (const n of ["前端", "后端"]) await commit(await clone(n), n, "fix"); // names that sanitize alike
    await commit(await clone("build/x"), "in build", "fix");
    await $`git clone -q --bare ${origin} ${join(wrap, "hub.git")}`.quiet();
    await git(join(wrap, "hub.git"), "worktree", "add", "-q", join(wrap, "hub-tree"), "main");
    writeFileSync(join(wrap, "hub-tree", "a.txt"), "hub stash");
    await git(join(wrap, "hub-tree"), "stash");
    // a folder that only looks like a repo
    for (const d of ["objects", "refs", "HEAD"]) mkdirSync(join(wrap, "fixture", d), { recursive: true });
    // the remote branch it was pushed to is gone
    const gone = await clone("gone");
    await commit(gone, "pushed", "topic");
    await git(gone, "push", "-q", "origin", "topic");
    await git(seed, "push", "-q", "origin", ":topic");
    await commit(gone, "after");
    // a branch and a stash of a submodule live in the parent's .git
    const parent = await clone("parent");
    await git(parent, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", origin, "sub");
    await commit(join(parent, "sub"), "sub branch", "side");
    writeFileSync(join(parent, "sub", "a.txt"), "sub stash");
    await git(join(parent, "sub"), "stash");
    await git(join(parent, "sub"), "checkout", "-q", "--detach", "origin/main");
    // no commit yet, a tag named like the branch, and a source file in a folder called build
    await git(root, "init", "-q", join(wrap, "unborn"));
    writeFileSync(join(wrap, "unborn", "n.txt"), "unborn");
    const tag = await clone("tag");
    await commit(tag, "tagged", "v1");
    await git(tag, "tag", "v1", "HEAD~1");
    mkdirSync(join(tag, "src", "build"), { recursive: true });
    writeFileSync(join(tag, "src", "build", "mod.rs"), "mod");
    const files: string[] = await archiveWork(wrap, to, none);
    expect(new Set(files).size).toBe(files.length);
    expect(readdirSync(to).length).toBe(files.length);
    // restore every bundle into a fresh clone and collect what came back
    const texts = new Set<string>();
    for (const [i, f] of files.entries()) {
      const back = join(root, `back${i}`);
      await $`git clone -q ${origin} ${back}`.quiet();
      await git(back, "fetch", "-q", f, "refs/*:refs/restored/*");
      for (const ref of (await git(back, "for-each-ref", "--format=%(refname)", "refs/restored")).stdout.toString().trim().split("\n"))
        for (const p of ["a.txt", "n.txt", "src/build/mod.rs"]) {
          const r = await git(back, "show", `${ref}:${p}`).nothrow();
          if (r.exitCode === 0) texts.add(r.stdout.toString());
        }
    }
    for (const t of ["前端", "后端", "in build", "after", "sub branch", "sub stash", "unborn", "tagged", "mod", "hub stash"]) expect([...texts]).toContain(t);
    // one repo that cannot be saved: no bundle of the others stays behind
    rmSync(to, { recursive: true });
    const bad = await clone("zz-bad");
    await commit(bad, "lost", "fix");
    writeFileSync(join(bad, ".git", "refs", "heads", "fix"), `${"1".repeat(40)}\n`);
    await expect(archiveWork(wrap, to, none)).rejects.toThrow();
    expect(existsSync(to) ? readdirSync(to) : []).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000);

test("archiveWork bundles a shallow checkout on top of the commit it was cut at", async () => {
  const { archiveWork, usedElsewhere } = require("../src/resources");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-")), work = join(root, "work");
  try {
    const { dir: seed, origin, git } = await scratchRepo(root, "seed");
    await git(seed, "checkout", "-q", "-b", "pr");
    for (const n of ["1", "2"]) { writeFileSync(join(seed, "a.txt"), n); await git(seed, "commit", "-q", "-am", n); }
    await git(seed, "push", "-q", "origin", "pr:refs/pull/1/head");
    const pr = join(work, "pr");
    await git(root, "init", "-q", pr);
    await git(pr, "remote", "add", "origin", `file://${origin}`);
    await git(pr, "fetch", "-q", "--depth", "1", "origin", "refs/pull/1/head");
    await git(pr, "checkout", "-q", "-b", "mine", "FETCH_HEAD");
    writeFileSync(join(pr, "a.txt"), "mine");
    await git(pr, "commit", "-q", "-am", "mine");
    const [file] = await archiveWork(pr, join(root, "archive"), async () => []);
    const back = join(root, "back");
    await $`git clone -q ${origin} ${back}`.quiet();
    await git(back, "fetch", "-q", "origin", "refs/pull/1/head");
    await git(back, "fetch", "-q", file, "refs/*:refs/restored/*");
    expect((await git(back, "show", "refs/restored/heads/mine:a.txt")).stdout.toString()).toBe("mine");
    // a clone that borrows objects, and a worktree of a bare repo, need their source
    expect(await usedElsewhere(seed)).toBe(false);
    mkdirSync(join(work, "T-1"));
    await $`git clone -q --shared ${seed} ${join(work, "T-1", "borrower")}`.quiet();
    expect(await usedElsewhere(seed)).toBe(true);
    mkdirSync(join(work, "wrap"));
    await $`git clone -q --bare ${origin} ${join(work, "wrap", "hub.git")}`.quiet();
    expect(await usedElsewhere(join(work, "wrap"))).toBe(false);
    await git(join(work, "wrap", "hub.git"), "worktree", "add", "-q", join(work, "tree"), "main");
    expect(await usedElsewhere(join(work, "wrap"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000);

test("gitWork leaves a clone's files untouched, and trusts a submodule on its recorded commit", async () => {
  const { gitWork } = require("../src/resources");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-"));
  try {
    const { dir, origin, git } = await scratchRepo(root, "app");
    utimesSync(join(dir, "a.txt"), new Date(), new Date()); // stat differs from the index: a plain status would rewrite it
    ageAll(dir);
    await gitWork(dir, async () => []);
    expect(statSync(join(dir, ".git")).mtimeMs).toBe(old.getTime());
    // a commit only a tag has
    await git(dir, "commit", "-q", "--allow-empty", "-m", "release");
    await git(dir, "tag", "v1");
    await git(dir, "push", "-q", "origin", "v1");
    const parent = join(root, "parent");
    await git(root, "init", "-q", parent);
    await git(parent, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", origin, "sub");
    await git(join(parent, "sub"), "checkout", "-q", "v1");
    expect(await gitWork(join(parent, "sub"), async () => [])).toBe("commits"); // not recorded yet
    await git(parent, "add", "sub");
    await git(parent, "commit", "-q", "-m", "sub");
    expect(await gitWork(join(parent, "sub"), async () => [])).toBe("commits"); // recorded, but only in an unpushed commit
    await git(root, "init", "-q", "--bare", join(root, "parent.git"));
    await git(parent, "remote", "add", "origin", join(root, "parent.git"));
    await git(parent, "push", "-q", "origin", "HEAD:main");
    expect(await gitWork(join(parent, "sub"), async () => [])).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000);

test("reapScratch spreads a pass over ticks by its time budget and reports the totals once", async () => {
  const { reapScratch } = require("../src/resources");
  const root = mkdtempSync(join(tmpdir(), "noop-reap-budget-"));
  const old = new Date(Date.now() - 30 * 86400e3);
  try {
    for (const n of ["a.log", "b.log", "c.log"]) { writeFileSync(join(root, n), "x"); utimesSync(join(root, n), old, old); }
    const cfg = { resources: { scratch_dirs: [root] } };
    // a zero budget still judges one entry per tick, so the pass always ends
    expect(await reapScratch(cfg, new Set(), false, 0, 0)).toEqual({ removed: 0, bytes: 0, kept: 0 });
    expect(await reapScratch(cfg, new Set(), false, 6 * 3600_000, 0)).toEqual({ removed: 0, bytes: 0, kept: 0 }); // continues within the interval
    expect(await reapScratch(cfg, new Set(), false, 6 * 3600_000, 0)).toEqual({ removed: 3, bytes: 3, kept: 0 });
    expect(await reapScratch(cfg, new Set(), false, 6 * 3600_000, 0)).toEqual({ removed: 0, bytes: 0, kept: 0 }); // next pass waits
    for (const n of ["d.log", "e.log"]) { writeFileSync(join(root, n), "x"); utimesSync(join(root, n), old, old); }
    expect(await reapScratch(cfg, new Set(), false, 0, 0)).toEqual({ removed: 0, bytes: 0, kept: 0 });
    expect(await reapScratch(cfg, new Set(), true, 0, 0)).toEqual({ removed: 2, bytes: 2, kept: 0 }); // force finishes, keeping the totals
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("gitWork reaps checkouts that only ever moved HEAD, such as reviews of a pull or merge request head", async () => {
  const { gitWork } = require("../src/resources");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-review-"));
  try {
    const remote = join(root, "remote.git"), author = join(root, "author");
    const g = (dir: string, ...a: string[]) => $`git -C ${dir} -c user.name=t -c user.email=t@t -c commit.gpgSign=false ${a}`.quiet();
    await $`git init -q --bare --initial-branch=main ${remote}`.quiet(); // runners differ on the default branch; clones must check main out
    await $`git clone -q ${remote} ${author}`.quiet();
    await g(author, "commit", "-q", "--allow-empty", "-m", "base");
    await g(author, "push", "-q", "origin", "HEAD:main");
    await g(author, "commit", "-q", "--allow-empty", "-m", "pr");
    await g(author, "push", "-q", "origin", "HEAD:refs/merge-requests/7/head"); // server-side only, no branch has it
    const review = async (name: string) => {
      const d = join(root, name);
      await $`git clone -q ${remote} ${d}`.quiet();
      await g(d, "fetch", "-q", "origin", "refs/merge-requests/7/head");
      return d;
    };
    const none = async () => [];

    const detached = await review("detached");
    await g(detached, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(detached, none)).toBe(false); // was "commits" forever: no remote-tracking branch has the head
    await g(detached, "checkout", "-q", "main");
    await g(detached, "checkout", "-q", "--detach", "FETCH_HEAD");
    expect(await gitWork(detached, none)).toBe(false); // moving around is still only moving

    const branch = await review("branch");
    await g(branch, "checkout", "-q", "-b", "review-7", "FETCH_HEAD");
    expect(await gitWork(branch, none)).toBe(false);
    await g(branch, "commit", "-q", "--allow-empty", "-m", "fixup");
    expect(await gitWork(branch, none)).toBe("commits"); // a commit on top exists nowhere else
    await g(branch, "checkout", "-q", "--detach", "FETCH_HEAD");
    expect(await gitWork(branch, none)).toBe("commits"); // ...even after HEAD moves off it

    const stashed = await review("stashed");
    await g(stashed, "checkout", "-q", "FETCH_HEAD");
    writeFileSync(join(stashed, "edit.txt"), "x");
    await g(stashed, "add", "edit.txt");
    await g(stashed, "stash", "-q");
    expect(await gitWork(stashed, none)).toBe("commits"); // a stash is work too

    const fetched = await review("fetched");
    await g(fetched, "fetch", "-q", "origin", "refs/merge-requests/7/head:mr-7");
    expect(await gitWork(fetched, none)).toBe("commits"); // HEAD never stood on it: no proof either way

    const expired = await review("expired");
    await g(expired, "checkout", "-q", "FETCH_HEAD");
    const log = join(expired, ".git", "logs", "HEAD");
    writeFileSync(log, readFileSync(log, "utf8").split("\n").slice(1).join("\n")); // gc expired the first entries
    expect(await gitWork(expired, none)).toBe("commits");

    // moving HEAD onto a commit proves nothing about where it was made: these were made here, so they stay
    const stashReset = await review("stash-reset");
    writeFileSync(join(stashReset, "wip.txt"), "x");
    await g(stashReset, "add", "wip.txt");
    await g(stashReset, "stash", "-q");
    await g(stashReset, "reset", "-q", "--hard", "stash@{0}");
    await g(stashReset, "stash", "drop", "-q");
    expect(await gitWork(stashReset, none)).toBe("commits");

    const plumbed = await review("plumbed");
    const tree = (await g(plumbed, "rev-parse", "HEAD^{tree}")).stdout.toString().trim();
    const made = (await g(plumbed, "commit-tree", tree, "-p", "HEAD", "-m", "made here")).stdout.toString().trim();
    await g(plumbed, "reset", "-q", "--hard", made);
    expect(await gitWork(plumbed, none)).toBe("commits");

    const ff = await review("ff");
    const gone = join(root, "gone");
    await g(ff, "worktree", "add", "-q", "-b", "feat", gone);
    await g(gone, "commit", "-q", "--allow-empty", "-m", "real work");
    await g(ff, "worktree", "remove", gone);
    await g(ff, "merge", "-q", "--ff-only", "feat");
    expect(await gitWork(ff, none)).toBe("commits"); // made in a worktree that is gone now

    const local = await review("local");
    const ltree = (await g(local, "rev-parse", "HEAD^{tree}")).stdout.toString().trim();
    const lmade = (await g(local, "commit-tree", ltree, "-p", "HEAD", "-m", "made here")).stdout.toString().trim();
    await g(local, "fetch", "-q", ".", lmade); // FETCH_HEAD lists it, but "of ." is no remote
    await g(local, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(local, none)).toBe("commits");

    const bySha = await review("by-sha");
    const stree = (await g(bySha, "rev-parse", "HEAD^{tree}")).stdout.toString().trim();
    const smade = (await g(bySha, "commit-tree", stree, "-p", "HEAD", "-m", "made here")).stdout.toString().trim();
    await g(bySha, "fetch", "-q", "origin", smade); // already here: nothing transferred, FETCH_HEAD still lists it
    await g(bySha, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(bySha, none)).toBe("commits");

    const selfRemote = await review("self-remote");
    const rtree = (await g(selfRemote, "rev-parse", "HEAD^{tree}")).stdout.toString().trim();
    const rmade = (await g(selfRemote, "commit-tree", rtree, "-p", "HEAD", "-m", "made here")).stdout.toString().trim();
    await g(selfRemote, "update-ref", "refs/heads/side", rmade);
    await g(selfRemote, "remote", "add", "self", ".");
    await g(selfRemote, "fetch", "-q", "--refmap=", "self", "refs/heads/side"); // no refs/remotes/self/side, which would count as pushed
    await g(selfRemote, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(selfRemote, none)).toBe("commits"); // "fetched" from itself

    const main = await review("main");
    const wt = join(root, "wt");
    await g(main, "worktree", "add", "-q", "--detach", wt, "FETCH_HEAD");
    expect(await gitWork(wt, none)).toBe(false); // removing a linked worktree keeps the shared objects
    await g(main, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(main, none)).toBe("commits"); // another worktree may have made commits in these objects
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000); // dozens of git spawns: ~5 s idle, but over 60 s on this suite's self-update runs at load 20-40/8 cores with swap full

test("gitWork only trusts heads FETCH_HEAD lists as fetched from a configured remote", async () => {
  const { gitWork, fetchUrl } = require("../src/resources");
  // as git writes them into FETCH_HEAD (seen with git 2.50)
  expect(fetchUrl("git@github.com:longbridge/nsh.git")).toBe("github.com:longbridge/nsh");
  expect(fetchUrl("https://oauth2:tok@gitlab.example.com/whale/app.git/")).toBe("https://gitlab.example.com/whale/app");
  expect(fetchUrl("ssh://git@host:22/a/b.git")).toBe("ssh://host:22/a/b");
  expect(fetchUrl("/srv/repos/a.git")).toBe("/srv/repos/a");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-fetched-"));
  try {
    const remote = join(root, "remote.git"), author = join(root, "author"), other = join(root, "other.git");
    const g = (dir: string, ...a: string[]) => $`git -C ${dir} -c user.name=t -c user.email=t@t -c commit.gpgSign=false ${a}`.quiet();
    await $`git init -q --bare --initial-branch=main ${remote}`.quiet(); // runners differ on the default branch; clones must check main out
    await $`git init -q --bare ${other}`.quiet();
    await $`git clone -q ${remote} ${author}`.quiet();
    await g(author, "commit", "-q", "--allow-empty", "-m", "base");
    await g(author, "push", "-q", "origin", "HEAD:main");
    await g(author, "commit", "-q", "--allow-empty", "-m", "pr");
    await g(author, "push", "-q", other, "HEAD:refs/heads/pr"); // only on a repo that is not this checkout's remote
    const d = join(root, "d");
    await $`git clone -q ${remote} ${d}`.quiet();
    await g(d, "fetch", "-q", other, "pr");
    await g(d, "checkout", "-q", "FETCH_HEAD");
    expect(await gitWork(d, async () => [])).toBe("commits");
    await g(d, "remote", "add", "fork", `file://${other}/`); // FETCH_HEAD wrote the path, the remote is a file:// URL
    expect(await gitWork(d, async () => [])).toBe("commits");
    await g(d, "remote", "set-url", "fork", other);
    expect(await gitWork(d, async () => [])).toBe(false); // ".git" and trailing slashes compare like FETCH_HEAD writes them
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("gitWork treats broken worktrees as files and merged or closed PR branches as pushed", async () => {
  const { gitWork, brokenWorktree } = require("../src/resources");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-gitwork-"));
  try {
    const remote = join(root, "remote.git"), clone = join(root, "clone");
    await $`git init -q --bare --initial-branch=main ${remote}`.quiet(); // runners differ on the default branch; clones must check main out
    await $`git clone -q ${remote} ${clone}`.quiet();
    const git = (...a: string[]) => $`git -C ${clone} -c user.name=t -c user.email=t@t -c commit.gpgSign=false ${a}`.quiet();
    await git("commit", "-q", "--allow-empty", "-m", "base");
    await git("push", "-q", "origin", "HEAD:main");
    await git("fetch", "-q");
    expect(await gitWork(clone, async () => [])).toBe(false);
    await git("checkout", "-q", "-b", "agent/T-1-x");
    await git("commit", "-q", "--allow-empty", "-m", "work");
    const tip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    expect(await gitWork(clone, async () => [])).toBe("commits"); // no PR
    expect(await gitWork(clone, async (_d: string, b: string) => b === "agent/T-1-x" ? [["MERGED", tip]] : [])).toBe(false);
    expect(await gitWork(clone, async () => [["CLOSED", tip]])).toBe(false);
    expect(await gitWork(clone, async () => [["MERGED", "f".repeat(40)]])).toBe("commits"); // another PR's head
    await git("commit", "-q", "--allow-empty", "-m", "after merge");
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("commits"); // commits made after the PR closed
    await git("reset", "-q", "--hard", tip);
    writeFileSync(join(clone, "edit.txt"), "x");
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("files"); // uncommitted edits still count
    await git("checkout", "-q", "--detach");
    rmSync(join(clone, "edit.txt"));
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("commits"); // detached HEAD has no PR to ask about

    const orphan = join(root, "orphan");
    mkdirSync(orphan);
    writeFileSync(join(orphan, ".git"), `gitdir: ${join(root, "gone", ".git", "worktrees", "orphan")}\n`);
    expect(brokenWorktree(orphan)).toBe(true);
    expect(brokenWorktree(clone)).toBe(false);
    expect(await gitWork(orphan, async () => [])).toBe("files");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000); // dozens of git spawns: ~5 s idle, but over 60 s on this suite's self-update runs at load 20-40/8 cores with swap full

test("owner_parallel = 0 holds even under CPU or memory pressure", () => {
  const s = { cores: 8, load1: 1, loadRatio: 0.1, cpuBusyPct: 85, memFreePct: 15, diskFreeGB: 500, diskFreePct: 50, ownerActive: true };
  const cfg = { resources: { owner_parallel: 0 } } as any;
  expect(allowedParallel(s, cfg, 0)).toBe(0);
  expect(allowedParallel({ ...s, cpuBusyPct: 10, memFreePct: 60 }, cfg, 0)).toBe(0);
});

test("owner_hold matches each alternative of a requirement", () => {
  const s = { ownerActive: true } as any, cfg = { resources: { owner_hold: ["ios"] } } as any;
  expect(heldForOwner(s, cfg, { requires: "ios" })).toBe(true);
  expect(heldForOwner(s, cfg, { requires: "ios|android" })).toBe(true);
  expect(heldForOwner(s, cfg, { requires: "os:macos, android|ios" })).toBe(true);
  expect(heldForOwner(s, cfg, { requires: "android|os:macos" })).toBe(false);
  expect(heldForOwner({ ownerActive: false } as any, cfg, { requires: "ios" })).toBe(false);
});
