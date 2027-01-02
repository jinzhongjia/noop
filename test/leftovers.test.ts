import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive } from "../src/bench";
import { describeLeftovers, leftovers, parseProcs, reapLeftovers, taskMarkEnv } from "../src/leftovers";

const mark = (id: string, data?: string) => `NOOP_TASK=${taskMarkEnv(id, data).NOOP_TASK}`;

test("ps lines give each process the task that started it, of this data folder only", () => {
  const procs = parseProcs([
    `  10  1  9 /usr/bin/cargo check HOME=/h ${mark("T-1")} LANG=C`,
    `  11  1  9 grep  ${mark("T-1")} HOME=/h ${mark("T-J2")}`, // arguments may quote another task's mark
    `  12  1  9 cargo build ${mark("T-1", "/other/data")}`,
    `  14  1  9 grep ${mark("T-1")} HOME=/h ${mark("T-9", "/other/data")}`, // foreign env wins over quoted local mark
    "  13  1  9 cargo build",
    "not a process",
  ].join("\n"));
  expect(procs.map((p) => [p.pid, p.group, p.task, p.foreign ?? false])).toEqual([
    [10, 9, "T-1", false],
    [11, 9, "T-J2", false],
    [12, 9, undefined, true],
    [14, 9, undefined, true],
    [13, 9, undefined, false],
  ]);
});

test("closed tasks' processes are picked with their hidden shells; the daemon, open tasks, foreign owners and shared servers are not", () => {
  const p = (pid: number, group: number, command: string, task?: string, parent = 1, foreign = false) => ({ pid, parent, group, command, task, ...(foreign ? { foreign: true } : {}) });
  const procs = [
    p(100, 1, "bun cli.ts daemon"), p(2, 1, "node mcp.js", "T-closed"), p(3, 1, "caffeinate"), // the daemon's own group
    p(4, 4, "/bin/bash check.sh"), p(5, 4, "/h/.cargo/bin/cargo check", "T-closed"),
    p(15, 4, `grep ${mark("T-closed")} ${mark("T-9", "/other/data")}`, undefined, 1, true), // foreign process in same pgid
    p(6, 6, "bash"), p(7, 6, "cargo check", "T-open"),
    p(8, 8, "/opt/sdk/platform-tools/adb -L tcp:5037 fork-server server", "T-closed"),
    p(9, 9, "java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.9", "T-closed"),
    p(10, 10, "/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless -avd a", "T-closed"),
    p(11, 11, "vim"),
    p(12, 12, "/sdk/emulator/netsimd --host-dns", "T-closed"),
    p(13, 1, "claude -p", "T-closed", 100), p(14, 14, "cargo check", "T-closed", 13), // under the daemon
  ];
  const got = leftovers(procs, (id) => id === "T-closed", 100);
  expect(got.map((x) => x.pid)).toEqual([2, 4, 5]);
  expect(describeLeftovers(got)).toBe("T-closed: node, bash, cargo");
  expect(leftovers([p(100, 1, "bun daemon", "T-closed")], () => true, 100)).toEqual([]);
});

const gone = async (pid: number) => { for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50); return !alive(pid); };

// Real processes: the shell that started them is gone, as after an agent's run
test.skipIf(process.platform === "win32")("processes left by a closed task end, one that ignores SIGTERM on the next pass; an open task keeps its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "leftovers-"));
  const leave = async (id: string, name: string, script: string) => {
    const file = join(dir, name);
    // bun, not sleep: macOS shows the environment of programs that are not its own
    const p = Bun.spawn(["bash", "-c", `"$BUN" -e "$SCRIPT" >/dev/null 2>&1 &`], { detached: true,
      env: { ...process.env, ...taskMarkEnv(id), BUN: process.execPath,
        SCRIPT: `${script}; require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)` } });
    await p.exited;
    for (let i = 0; i < 200 && !(existsSync(file) && readFileSync(file, "utf8")); i++) await Bun.sleep(50);
    return Number(readFileSync(file, "utf8"));
  };
  const closed = await leave("T-test-closed", "a", "0"), stubborn = await leave("T-test-closed", "b", "process.on('SIGTERM', () => {})");
  const open = await leave("T-test-open", "c", "0");
  // only this test's tasks: it may itself run inside a task of the real Noop
  const isClosed = (id: string) => id === "T-test-closed";
  const pass = (graceMs: number) => reapLeftovers(isClosed, { graceMs, everyMs: 0 });
  try {
    expect(await pass(60_000)).toEqual([]); // the grace period
    expect(alive(closed)).toBe(true);
    expect((await pass(0)).map((p) => p.pid).sort()).toEqual([closed, stubborn].sort());
    expect(await gone(closed)).toBe(true);
    expect(alive(stubborn)).toBe(true);
    expect(await pass(0)).toEqual([]); // already reported
    expect(await gone(stubborn)).toBe(true);
    expect(alive(open)).toBe(true);
  } finally {
    for (const pid of [closed, stubborn, open]) try { process.kill(pid, "SIGKILL"); } catch {}
  }
}, 30_000);
