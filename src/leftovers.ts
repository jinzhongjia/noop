// Processes that outlive their task. A command an agent leaves in the background keeps running after its run ends: on
// 2026-12-31 two `cargo clippy` of a finished task waited for each other for three hours on huacnlee-omarchy-lb, with
// their checkouts gone and their locks on the shared build folder held, and other tasks' builds waited behind them.
// Every run marks its processes through the environment, so they are found whatever became of their parents. A task that
// waits keeps its processes (its wait_check may watch them); they are ended once it closes.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DATA, P } from "./core";
import { spawnBounded } from "./spawn";

const MARK = "NOOP_TASK";
const ANY_MARK = / NOOP_TASK=([\w-]+)@([0-9a-f]{8})(?= |$)/g;
/** Of this data folder only: a second Noop on the machine must never end this one's processes. */
const owner = (data: string) => createHash("sha1").update(data).digest("hex").slice(0, 8);

export const taskMarkEnv = (id: string, data = DATA): Record<string, string> => ({ [MARK]: `${id}@${owner(data)}` });

export interface Proc { pid: number; parent: number; group: number; command: string; task?: string; foreign?: boolean }

/** Lines of `ps` with pid, parent, process group, and the command line followed by the environment. */
export function parseProcs(out: string, data = DATA): Proc[] {
  const me = owner(data);
  return out.split("\n").flatMap((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) return [];
    // the last one across all owners: the environment comes after the arguments, which may quote another marker
    const last = [...m[4].matchAll(ANY_MARK)].at(-1);
    const local = last && last[2] === me ? last[1] : undefined;
    const foreign = !!last && last[2] !== me;
    return [{ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), command: m[4], task: local, ...(foreign ? { foreign: true } : {}) }];
  });
}

async function listProcs(): Promise<Proc[]> {
  const args = process.platform === "darwin" ? ["-A", "-E", "-ww"] : ["axeww"];
  const p = await spawnBounded(["ps", ...args, "-o", "pid=,ppid=,pgid=,command="], { env: { ...process.env, LC_ALL: "C" }, timeoutMs: 10_000 });
  return p.timedOut || p.code !== 0 ? [] : parseProcs(p.out);
}

/** The hub has the task as finished, failed or cancelled. Not just "not open": a hub folder may be missing for a moment. */
export const taskClosed = (id: string): boolean => ["done", "failed", "rejected"].some((st) => existsSync(P("tasks", st, `${id}.md`)));

/** Servers one task starts and others then use: they stop by themselves or are stopped by whoever is done with them. */
const SHARED = /^(?:\S*\/)?(?:adb|emulator|qemu-system-\S+|netsimd)(?: |$)|\bGradleDaemon\b|\bKotlinCompileDaemon\b/;

/** What closed tasks left behind. macOS hides the environment of its own programs (/bin/bash), so an unmarked process in
 *  the process group of a marked one belongs to that task too, except in the daemon's own group (a group of only such
 *  programs is missed). What the daemon runs now is never a leftover: a finished run's processes have lost their parent,
 *  and a daemon that an agent started has that task's mark itself. Pure. */
export function leftovers(procs: Proc[], closed: (id: string) => boolean, self = process.pid): Proc[] {
  const own = procs.find((p) => p.pid === self)?.group;
  const groups = new Map<number, string>();
  for (const p of procs) if (p.task && p.group !== own) groups.set(p.group, p.task);
  const parents = new Map(procs.map((p) => [p.pid, p.parent]));
  const ours = (pid: number) => {
    for (let p: number | undefined = pid, n = 0; p && n < 100; p = parents.get(p), n++) if (p === self) return true;
    return false;
  };
  return procs.flatMap((p) => {
    if (p.foreign) return [];
    const task = p.task ?? groups.get(p.group);
    return task && closed(task) && !SHARED.test(p.command) && !ours(p.pid) ? [{ ...p, task }] : [];
  });
}

/** When each task was first seen closed with processes left, and the processes asked to stop so far. */
const closedAt = new Map<string, number>();
let asked = new Set<string>();
const key = (p: Proc) => `${p.pid} ${p.task} ${p.command}`;
let last = 0;

/** Ends the processes of tasks that are `closed`, once they stayed closed for the grace period: SIGTERM, and
 *  SIGKILL on the next pass for those still there. Returns the ones asked to stop in this pass. */
export async function reapLeftovers(closed: (id: string) => boolean, o: { graceMs?: number; everyMs?: number; list?: () => Promise<Proc[]> } = {}): Promise<Proc[]> {
  if (process.platform === "win32" || Date.now() - last < (o.everyMs ?? 60_000)) return [];
  last = Date.now();
  const left = leftovers(await (o.list ?? listProcs)().catch(() => []), closed);
  const tasks = new Set(left.map((p) => p.task!));
  for (const id of closedAt.keys()) if (!tasks.has(id)) closedAt.delete(id);
  for (const id of tasks) if (!closedAt.has(id)) closedAt.set(id, Date.now());
  const due = left.filter((p) => Date.now() - closedAt.get(p.task!)! >= (o.graceMs ?? 2 * 60_000));
  const ended = due.filter((p) => {
    try { process.kill(p.pid, asked.has(key(p)) ? "SIGKILL" : "SIGTERM"); } catch { return false; }
    return !asked.has(key(p));
  });
  asked = new Set(due.map(key));
  return ended;
}

/** "T-1: cargo, bash" for the journal. */
export const describeLeftovers = (ended: Proc[]): string =>
  [...Map.groupBy(ended, (p) => p.task!)].map(([task, ps]) =>
    `${task}: ${[...new Set(ps.map((p) => p.command.split(" ")[0].split("/").pop()))].join(", ")}`).join("; ");
