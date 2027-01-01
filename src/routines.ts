import { existsSync, readFileSync, mkdirSync } from "node:fs";import { type Cfg, P, ROOT, hostCaps, journal, newTask, stripHubEnv } from "./core";import { join } from "node:path";
import { writeUsageReport } from "./usage-report";
import { collect, LEARN_PROMPT } from "./sessions";import { appendEvent } from "./server";import { noteStuckRoutine, retireUnrunnableCopy, retireUnrunnableProposed, routineParkedOnDecision, routineQueued, supersedeProposed } from "./autonomy";import { knownHostCaps, unrunnableReason } from "./core";
import { shellBash } from "./shell";
import { spawnBounded } from "./spawn";
import { writeFileAtomic } from "./integrity";
import * as discord from "./discord";

import { maybeProposeNext } from "./planner";

export const STATE = P("logs", "routine-state.json");

/** Interval schedules in minutes: "15m", "2h", "1d", "hourly"; undefined for clock schedules. */
function intervalMinutes(every: string): number | undefined {
  const s = every.trim();
  if (s === "hourly") return 60;
  const m = s.match(/^(\d+)(m|h|d)$/);
  return m ? parseInt(m[1]) * { m: 1, h: 60, d: 1440 }[m[2] as "m" | "h" | "d"] : undefined;
}

/** True when `due` understands the schedule. An unknown one (say "1hr") is never due, so the routine would stop
 *  silently; the scheduler reports it instead. "1h" and "1d" were set from settings on 2026-11-10 and were read
 *  as clock times, which stopped issue-triage, triage-inbound and focus-check for over two weeks. */
export function validEvery(every: string | undefined): boolean {
  if (!every) return false;
  if (intervalMinutes(every) !== undefined) return true;
  const parts = every.trim().split(/\s+/);
  const clock = /^([01]?\d|2[0-3]):[0-5]\d$/.test(parts.at(-1)!);
  if (parts.length === 2) return clock && (parts[0] === "daily" || parts[0] === "weekdays");
  if (parts.length === 3) return clock && parts[0] === "weekly" && /^(SUN|MON|TUE|WED|THU|FRI|SAT)/i.test(parts[1]);
  return false;
}

/** every: "15m" | "2h" | "1d" | "hourly" | "daily HH:MM" | "weekdays HH:MM" | "weekly MON HH:MM" */
export function due(every: string, last: string | undefined, t = new Date()): boolean {
  const parts = every.trim().split(/\s+/);
  const lastT = last ? new Date(last) : null;
  const mins = intervalMinutes(every);
  if (mins !== undefined) return !lastT || +t - +lastT >= mins * 60_000;
  if (!validEvery(every)) return false;
  const [h, m] = parts.at(-1)!.split(":").map(Number);
  // Most recent slot at or before t, stepping back over days the schedule excludes.
  // A machine asleep at 19:00 used to skip that day's routine entirely: `target` was
  // allowed to move forward with the clock, so the next tick (say 03:00) saw today's
  // 19:00 still in the future and returned false for the whole day. Catch up instead.
  let target = new Date(t); target.setHours(h, m, 0, 0);
  if (t < target) target = new Date(+target - 24 * 60 * 60_000);
  const onSchedule = (d: Date) => {
    if (parts[0] === "weekdays") return d.getDay() !== 0 && d.getDay() !== 6;
    if (parts[0] === "weekly") return ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"][d.getDay()] === parts[1].toUpperCase().slice(0, 3);
    return true;
  };
  for (let i = 0; i < 7 && !onSchedule(target); i++) target = new Date(+target - 24 * 60 * 60_000);
  if (!lastT) return +t - +target < 60 * 60_000; // first run ever: only fire near the scheduled time
  return lastT < target;
}

/** Cheap pre-check: run the routine's `signal` shell command; only an output change wakes an agent.
 * A failing command counts as changed (the agent then looks). Synchronous API (tests, simple callers); the daemon
 * precomputes signals asynchronously outside the data lock and passes the results to runRoutines. */
export function signalChanged(r: { name: string; signal?: string }, state: Record<string, string>): boolean {
  const key = `${r.name}#signal`;
  // Non-login: the service already carries the user's PATH, and sourcing their profile can cost seconds (conda, etc.).
  const res = Bun.spawnSync([shellBash(), "-c", r.signal!], { cwd: existsSync(ROOT) ? ROOT : undefined, env: stripHubEnv(), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (res.exitCode !== 0) return true;
  const hash = new Bun.CryptoHasher("sha1").update(res.stdout).digest("hex");
  if (state[key] === hash) return false;
  state[key] = hash;
  return true;
}
/** Async signal probe for the daemon: bounded, in its own process group, run outside locked(). */
export async function probeSignal(r: { name: string; signal?: string }): Promise<{ ok: boolean; hash?: string }> {
  if (!r.signal) return { ok: true, hash: "" };
  const p = await spawnBounded([shellBash(), "-c", r.signal], { cwd: existsSync(ROOT) ? ROOT : undefined, env: stripHubEnv(), timeoutMs: 60_000 });
  if (p.code !== 0 || p.timedOut) return { ok: false };
  return { ok: true, hash: new Bun.CryptoHasher("sha1").update(p.out).digest("hex") };
}
function signalVerdict(r: { name: string; signal?: string }, state: Record<string, string>, probe?: { ok: boolean; hash?: string }): boolean {
  const key = `${r.name}#signal`;
  if (!probe) return signalChanged(r, state);
  if (!probe.ok) return true;
  const hash = probe.hash ?? "";
  if (state[key] === hash) return false;
  state[key] = hash;
  return true;
}

export { unrunnableReason } from "./core";

export function runRoutines(cfg: Cfg, host: string, primary: boolean, probes?: Map<string, { ok: boolean; hash?: string }>, collected?: ReturnType<typeof collect>) {
  const state: Record<string, string> = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
  maybeProposeNext(cfg, host, state);
  for (const r of cfg.routine ?? []) {
    if (r.enabled === false) continue;
    const owner = r.scheduler ?? (r.kind === "learn" ? "each" : "primary"); // which host generates the task
    if (owner === "primary" ? !primary : owner !== "each" && owner !== host) continue;
    if (!validEvery(r.every)) { // never due; say so once per bad value instead of staying silent
      const key = `${r.name}#invalid`;
      if (state[key] !== r.every) {
        state[key] = r.every;
        journal(host, `⚠️ routine \`${r.name}\` has an unknown schedule "${r.every}" and will not run; use 15m, 2h, 1d, hourly, daily HH:MM, weekdays HH:MM or weekly MON HH:MM`);
      }
      continue;
    }
    delete state[`${r.name}#invalid`];
    if (!due(r.every, state[r.name])) continue;
    if (r.kind === "learn") { // local session history → digest → task pinned to this host
      state[r.name] = new Date().toISOString();
      const d = collected ?? collect(cfg);
      if (!d.file) { journal(host, `📚 learn: no new sessions`); continue; }
      const id = newTask(`learn the CEO · ${host} · ${d.sessions} sessions`, LEARN_PROMPT(d.file),
        { agent: "apprentice", host, source: `routine:learn`, priority: "normal" });
      journal(host, `📚 learn: ${d.turns} owner turns from ${d.sessions} sessions → ${id}`);
      continue;
    }
    if (r.kind === "usage-report") { // computed by code, posted to the main chat; no task, no model cost
      state[r.name] = new Date().toISOString();
      try {
        const rep = writeUsageReport();
        appendEvent({ from: "hub", kind: "notice", text: rep.markdown });
        journal(host, `📊 usage report → ${rep.file}`);
      } catch (e) { journal(host, `📊 usage report failed: ${(e as Error).message}`); }
      continue;
    }
    // scheduler "each": every machine runs its own copy, pinned to it (e.g. the weekly security check of this computer)
    // the Discord digest reads the primary's local spool (src/discord.ts): it must run there
    const pin = owner === "each" || r.only_if === "discord" ? host : undefined;
    let queued = routineQueued(r.name, pin); // a copy queued or running → this run is redundant
    // a copy whose own requirements no host meets would hold every later run back forever, config edits included
    const gone = queued && retireUnrunnableCopy(queued, (reqs) => unrunnableReason(reqs, [hostCaps(cfg), ...knownHostCaps()]));
    if (gone) { journal(host, `⏰ routine \`${r.name}\`: retired ${queued}, no known host has ${gone}`); queued = ""; }
    if (queued) {
      state[r.name] = new Date().toISOString();
      journal(host, `⏰ routine \`${r.name}\` skipped: ${queued} still queued/running`);
      noteStuckRoutine(cfg, r.name, queued, state);
      continue;
    }
    // opt-in: a copy already parked on an unanswered decision would only be repeated by every later run
    const parked = r.skip_while_decision_open ? routineParkedOnDecision(r.name, pin) : "";
    if (parked) {
      state[r.name] = new Date().toISOString();
      // once per parked copy, not once per skipped tick: a 10m routine would otherwise fill the journal with the same line
      const key = `${r.name}#parked`;
      if (state[key] !== parked) {
        state[key] = parked;
        journal(host, `⏰ routine \`${r.name}\` skipped: ${parked} waits on the owner's answer`);
      }
      continue;
    }
    // A routine no machine can run must not manufacture copies: say it once, then stay quiet until the fleet changes.
    const fit = unrunnableReason([r.requires ?? "", pin ? `host:${pin}` : ""].join(",").split(",").map((s) => s.trim()).filter(Boolean), [hostCaps(cfg), ...knownHostCaps()]);
    if (fit) {
      // copies queued for approval before #288 stay in tasks/proposed for good unless they are retired here
      const dead = retireUnrunnableProposed(r.name, (reqs) => unrunnableReason(reqs, [hostCaps(cfg), ...knownHostCaps()]));
      if (dead.length) journal(host, `⏰ routine \`${r.name}\`: retired ${dead.map((d) => d.id).join(", ")} from proposed, no known host has ${dead[0].why}`);
      state[r.name] = new Date().toISOString();
      const key = `${r.name}#unrunnable`;
      if (state[key] !== fit) {
        state[key] = fit;
        journal(host, `⏰ routine \`${r.name}\` skipped: no known host has ${fit}`);
      }
      continue;
    }
    if (r.only_if === "discord" && cfg.discord?.enabled !== true) { state[r.name] = new Date().toISOString(); continue; } // Settings → Discord off
    if (r.signal && !signalVerdict(r, state, probes?.get(r.name))) { state[r.name] = new Date().toISOString(); continue; } // nothing new → no AI run
    const prompt = r.readonly ? `${r.prompt}\n\nRead-only routine: observe and report only. Do not change code, PRs, issues or settings; propose any change as a follow-up.` : r.prompt;
    const id = newTask(`${r.name}${pin ? ` · ${pin}` : ""} · ${new Date().toLocaleString("sv-SE").slice(0, 16)}`, prompt, {
      agent: r.agent, cli: r.cli, requires: r.requires, prefer: r.prefer, weight: r.weight, repo: r.repo, priority: r.priority, source: `routine:${r.name}`,
      ...(pin ? { host: pin } : {}),
    });
    const old = supersedeProposed(r.name, id, pin); // a newer run replaces older unapproved copies
    if (old.length) journal(host, `⏰ routine \`${r.name}\`: ${id} supersedes ${old.join(", ")}`);
    state[r.name] = new Date().toISOString();
    journal(host, `⏰ routine \`${r.name}\` → ${id} (${r.agent})`);
  }
  mkdirSync(P("logs"), { recursive: true });
  writeFileAtomic(STATE, JSON.stringify(state, null, 2));
}
