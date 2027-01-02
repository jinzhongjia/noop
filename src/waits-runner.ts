import { existsSync } from "node:fs";import { P, _commitPush, list, locked, now, readDoc, stripHubEnv, writeDoc } from "./core";import { taskTmpEnv } from "./tasktmp";import { backoffMinutes } from "./waits";
import { homedir } from "node:os";import { checkUnrunnable } from "./supervisor";
import { shellBash } from "./shell";
import { spawnBounded } from "./spawn";

/** Waits with a wait_check: the daemon runs it itself (no agent) with backoff 2 → 3 → 5 → 10 → 20 minutes; once its exit
 * code differs from the first run, the wait is over. Human waits are checked too: that is how an event (PR merged) wakes them. */
const waitChecks = new Map<string, { cmd: string; next: number; n: number }>();
/** The host that parked a wait (it ran there), from the host_caps it recorded. */
export const waitHost = (meta: Record<string, string | undefined>) => (meta.host_caps ?? "").split(",").find((c) => c.startsWith("host:"))?.slice(5);
/** Which host runs a wait's check: the host that parked it always does (its local paths, Xcode, files only exist there);
 * the primary runs every other check it can run itself, except one that names another host's work or temp folder: those
 * are never synced, and a missing script or log exits like a changed check (`python gone.py` is 2, T-18154). A non-primary host marks its finished waits wait_ready for the primary. */
export function runsCheckHere(meta: Record<string, string | undefined>, host?: string, primary = true, primaryOs = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"): boolean {
  const owner = waitHost(meta);
  if (host && owner === host) return true;
  if (host && owner && /\.(?:noop|agent-hub)\/work\/|\$\{?TMPDIR\b|\/tmp\//.test(meta.wait_check ?? "")) return false;
  return primary && !checkUnrunnable(meta.wait_check, primaryOs);
}
/** Non-primary hosts hand a finished wait to the primary through the synced task file. */
export function markWaitsReady(ids: Set<string>) {
  for (const id of ids) {
    const p = P("tasks", "waiting", `${id}.md`);
    if (!existsSync(p)) continue;
    const { meta, body } = readDoc(p);
    if (meta.wait_ready !== "yes") writeDoc(p, { ...meta, wait_ready: "yes" }, body);
  }
}
/** Run a wait_check once: its exit code, or undefined when it timed out. */
export async function runWaitCheck(cmd: string, timeoutMs = 60_000, id?: string): Promise<number | undefined> {
  // Non-login: the service already carries the user's PATH, and sourcing their profile can cost seconds (conda, etc.).
  const p = await spawnBounded([shellBash(), "-c", cmd], {
    cwd: homedir(),
    env: { ...stripHubEnv(), ...(id ? taskTmpEnv(id) : {}) }, // `$TMPDIR` means what it meant to the agent that wrote the check
    timeoutMs,
  });
  return p.timedOut || p.code == null ? undefined : p.code;
}
/** The baseline a parked wait is compared against, taken when it parks: the agent has just seen the condition unmet.
 * Taking it at the daemon's first check instead lost a wait whose condition came true in between: T-11872 parked at
 * 16:10:47 on `test -f …/done/T-11867.md`, T-11867 finished at 16:11:25, the first check recorded 0 as the baseline,
 * and the check never "changed" again (T-J0186, 2026-11-29). Undefined (timed out) leaves it to the first check. */
export async function parkedWaitBase(cmd: string | undefined, timeoutMs = 20_000, id?: string): Promise<string | undefined> {
  if (!cmd) return undefined;
  const code = await runWaitCheck(cmd, timeoutMs, id);
  return code === undefined ? undefined : `${code} ${cmd}`;
}
export async function checkWaits(now = Date.now(), everyMs?: number, host?: string, primary = true): Promise<Set<string>> {
  const ready = new Set<string>();
  const due: [string, string, string][] = [];
  const waiting = new Set<string>();
  for (const p of list(P("tasks", "waiting"), /^T-.*\.md$/)) {
    const { meta } = readDoc(p);
    if (meta.wait_ready === "yes") { ready.add(meta.id); continue; } // another host saw its check change
    if (!(meta.wake_at || meta.wait_kind) || !meta.wait_check) continue;
    if (host !== undefined && !runsCheckHere(meta, host, primary)) continue;
    waiting.add(meta.id);
    const c = waitChecks.get(meta.id);
    if (c && c.cmd === meta.wait_check && c.next > now) continue;
    due.push([meta.id, meta.wait_check, p]);
  }
  await Promise.all(due.map(async ([id, cmd, path]) => {
    const code = await runWaitCheck(cmd, undefined, id);
    if (code === undefined) return; // timed out: no answer this round
    const prev = waitChecks.get(id);
    const same = prev && prev.cmd === cmd;
    const n = same ? prev.n + 1 : 0;
    // The baseline lives in the task file only: parking writes it (parkedWaitBase), so neither a daemon restart nor an
    // in-memory baseline left from an earlier park of the same check can stand in for it.
    const doc = existsSync(path) ? readDoc(path) : undefined;
    const saved = doc?.meta.wait_check_base?.match(/^(-?\d+) ([\s\S]*)$/);
    const base = saved && saved[2] === cmd ? Number(saved[1]) : undefined;
    if (base === undefined && doc) {
      await locked(async () => {
        const cur = existsSync(path) ? readDoc(path) : undefined;
        if (cur && !cur.meta.wait_check_base) {
          writeDoc(path, { ...cur.meta, wait_check_base: `${code} ${cmd}` }, cur.body);
          await _commitPush(`wait baseline ${id}`).catch(() => {});
        }
      });
    }
    waitChecks.set(id, { cmd, next: now + (everyMs ?? backoffMinutes(n) * 60_000), n });
    // 127 on a host that did not park the wait: it lacks the command, which says nothing about the wait
    if (base !== undefined && code !== base && !(code === 127 && waitHost(doc!.meta) !== host)) {
      ready.add(id); waitChecks.delete(id);
    }
  }));
  for (const id of waitChecks.keys()) if (!waiting.has(id)) waitChecks.delete(id);
  return ready;
}
