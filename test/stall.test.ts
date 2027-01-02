import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify } from "../src/accounts";
import type { Cfg } from "../src/core";
import { STALLED, runAgent } from "../src/runner";
import { pickBash, shellBash } from "../src/shell";
import { WakeWatch, accountSpent, quietLimitMinutes, stallCheck, suspendedMs } from "../src/stall";

const TICK = 30_000, STALL = 20 * 60_000;

test("a genuinely quiet run is still stopped", () => {
  const s = { lastActivity: 0, lastTick: 0 };
  let stalled = false;
  for (let t = TICK; t <= STALL + TICK; t += TICK) stalled = stallCheck(s, t, TICK, STALL);
  expect(stalled).toBe(true);
});

test("host sleep is not counted as agent silence", () => {
  const s = { lastActivity: 0, lastTick: 0 };
  expect(stallCheck(s, TICK, TICK, STALL)).toBe(false);
  // laptop suspended for an hour: the next tick arrives 60 minutes late
  expect(stallCheck(s, TICK + 60 * 60_000, TICK, STALL)).toBe(false);
  // quiet for 20 more real minutes after waking: now it is a stall
  let stalled = false;
  for (let t = TICK + 60 * 60_000; t <= TICK + 60 * 60_000 + STALL + TICK; t += TICK) stalled = stallCheck(s, t, TICK, STALL);
  expect(stalled).toBe(true);
});

const MIN = 60_000;

test("a run waiting for its background command gets longer, but not forever", () => {
  expect(quietLimitMinutes(undefined, 0)).toBe(20);
  expect(quietLimitMinutes(undefined, 1)).toBe(45);
  expect(quietLimitMinutes({ stall_minutes: 60 }, 1)).toBe(60); // never shorter than the plain limit
  expect(quietLimitMinutes({ stall_minutes: 5, stall_background_minutes: 30 }, 2)).toBe(30);
});

test("a late tick is not a sleep, a missing hour is", () => {
  expect(suspendedMs(0, 80_000, TICK)).toBe(0);
  expect(suspendedMs(0, 60 * MIN, TICK)).toBe(60 * MIN - TICK);
});

test("a machine that wakes for a few minutes every hour starts nothing", () => {
  const w = new WakeWatch(0);
  const queued = { created: new Date(0).toISOString(), source: "owner@chat" };
  expect(w.mayStart(queued, MIN)).toBe(true);
  for (let hour = 1; hour <= 3; hour++) for (let m = 0; m < 6; m++) expect(w.mayStart(queued, (hour * 60 + m) * MIN)).toBe(false);
});

test("it takes queued work again once it stays awake, and a new request from the owner at once", () => {
  const w = new WakeWatch(0);
  const woke = 8 * 60 * MIN;
  const old = { created: new Date(MIN).toISOString(), source: "owner@chat" };
  expect(w.mayStart(old, woke)).toBe(false);
  expect(w.mayStart({ created: new Date(woke + MIN).toISOString(), source: "owner@chat" }, woke + MIN)).toBe(true);
  // a follow-up the fleet made from the owner's task is not a request from the owner
  expect(w.mayStart({ created: new Date(woke + MIN).toISOString(), source: "followup:T-1", origin: "owner" }, woke + MIN)).toBe(false);
  for (let m = 2; m < 10; m++) expect(w.mayStart(old, woke + m * MIN)).toBe(false);
  expect(w.mayStart(old, woke + 10 * MIN)).toBe(true);
});

test("a daemon held up for a few minutes did not sleep", () => {
  const w = new WakeWatch(0);
  expect(w.mayStart({ created: new Date(0).toISOString() }, 5 * MIN)).toBe(true);
});

test("an owner request made in the second of the wake is not held back", () => {
  const w = new WakeWatch(0);
  const woke = 8 * 60 * MIN + 800; // detected 800 ms into the second; `created` keeps whole seconds
  w.beat(woke);
  const created = new Date(Math.floor(woke / 1000) * 1000).toISOString();
  expect(w.mayStart({ created, source: "owner@chat" }, woke + 900)).toBe(true);
});

// the events of T-J1356 (jason-macmini-sg, 2026-12-31), shortened
const LIMIT = "You've hit your monthly spend limit · raise it at clau.de/usage-credits · your 5-hour limit resets 2:30am (Asia/Singapore)";
const spentResult = { type: "result", subtype: "success", is_error: true, api_error_status: 429, terminal_reason: "api_error", stop_reason: "stop_sequence", result: LIMIT };
const openBuild = { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash" }] };

// Git\bin\bash.exe starts the real bash as a child, which a kill of the launcher alone leaves running: prefer it on Windows
const installed = pickBash({ path: "" });
const bash = installed === "bash" ? shellBash() : installed;

/** Print the events, then stay open for `seconds` as Claude does while a background command runs. */
async function replay(events: object[], seconds: number) {
  const dir = mkdtempSync(join(tmpdir(), "noop-spent-"));
  const lines = events.map((e) => JSON.stringify(e)).join("\n");
  const cfg = { clis: { claude: { command: [bash, "-c", `printf "%s\\n" "$1"; exec sleep ${seconds}`, "stream-json", lines] } } } as unknown as Cfg;
  const from = Date.now();
  try { return { out: await runAgent("claude", "", dir, cfg, join(dir, "run.log")), ms: Date.now() - from }; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a run whose account is used up does not wait for its background command", async () => {
  const { out, ms } = await replay([openBuild, spentResult], 20);
  expect(ms).toBeLessThan(10_000);
  expect(out).not.toContain(STALLED); // a stall reruns on the same account
  expect(classify(out)).toBe("quota"); // this moves it to the next one
}, 30_000);

test("any other end of a turn still waits for the background command", async () => {
  const { out, ms } = await replay([openBuild, { type: "result", subtype: "success", is_error: false, result: "waiting for the build" }], 2);
  expect(ms).toBeGreaterThan(1_900);
  expect(out).toContain("waiting for the build");
}, 30_000);

test("only a limit counts as a used-up account", () => {
  expect(accountSpent(spentResult)).toBe(true);
  expect(accountSpent({ ...spentResult, api_error_status: 500 })).toBe(false);
  expect(accountSpent({ ...spentResult, result: "Server is temporarily limiting requests (not your usage limit)" })).toBe(false);
  expect(accountSpent({ type: "result", is_error: false })).toBe(false);
  expect(accountSpent({ type: "assistant" })).toBe(false);
});
