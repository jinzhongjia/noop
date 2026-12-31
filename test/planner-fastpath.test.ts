import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("deterministic tasks skip quickAsk while ambiguous tasks still call the planner", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { mkdirSync, writeFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const runner = { ...await import("./src/runner") };
    const notify = { ...await import("./src/notify") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    mock.module("./src/core", () => ({ ...core, hostName: () => "primary", heartbeat: () => {}, refreshHeartbeat: () => {},
      _pull: async () => true, _commitPush: async () => true }));
    mock.module("./src/resources", () => ({ ...resources, ensureDisk: async () => {}, allowedParallel: () => 0,
      sample: () => ({ load1: 0, cores: 4, memFreePct: 50, diskFreeGB: 100, loadRatio: 0 }) }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false, note: "" }) }));
    mock.module("./src/notify", () => ({ ...notify, pollReplies: async () => [], notify: async () => ["test"] }));
    let asks = 0;
    const prompts = [];
    mock.module("./src/runner", () => ({ ...runner, quickAsk: async (p) => { asks++; prompts.push(p); return null; }, ask: async () => null }));
    const { tick, canSkipPlan, planInbox } = await import("./src/cli");
    const { P, writeDoc, now, readDoc } = core;
    for (const d of ["tasks/inbox", "tasks/blocked", "decisions/open", "decisions/closed", "fleet/hosts", "journal", "memory", "logs/runs", "agents/lead"]) mkdirSync(P(d), { recursive: true });
    writeFileSync(P("fleet", "hosts", "worker2.json"), JSON.stringify({ host: "worker2", caps: [], seen: new Date().toISOString(), busy: 0, version: "1" }));
    const cfg = { fleet: { primary: "primary" }, clis: {}, resources: {} };
    writeDoc(P("tasks", "inbox", "T-9201.md"), { id: "T-9201", title: "fast", agent: "lead", cli: "claude", channels: "alpha", host: "primary", source: "owner", created: now() }, "fast work");
    writeDoc(P("tasks", "inbox", "T-9202.md"), { id: "T-9202", title: "ambiguous", agent: "lead", cli: "auto", host: "any", source: "owner", created: now() }, "needs routing");
    const fast = { id: "T-9201", agent: "lead", cli: "claude", channels: "alpha", host: "primary", source: "owner" };
    const ambiguous = { id: "T-9202", agent: "lead", cli: "auto", host: "any", source: "owner" };
    assert.equal(canSkipPlan(fast, cfg, 2), true);
    assert.equal(canSkipPlan({ ...fast, channels: "" }, cfg, 2), false);
    assert.equal(canSkipPlan(ambiguous, cfg, 2), false);
    assert.equal(canSkipPlan({ ...fast, host: "any", requires: "ios" }, cfg, 2), true);
    await tick(cfg, false);
    assert.ok(readDoc(P("tasks", "inbox", "T-9201.md")).meta.planned, "fast task must be stamped planned");
    assert.equal(asks, 1, "only the ambiguous task should call quickAsk");
    assert.ok(prompts[0].includes("T-9202"));
    assert.ok(!prompts[0].includes("T-9201"));
    // planner failure returns 0 (and must not wake the daemon in the tick)
    const failed = await planInbox(cfg, "primary");
    assert.equal(failed, 0);
    assert.equal(asks, 2);
    // idle background tick: no unplanned tasks -> planner is not called at all
    const t9202 = readDoc(P("tasks", "inbox", "T-9202.md"));
    writeDoc(P("tasks", "inbox", "T-9202.md"), { ...t9202.meta, planned: now() }, t9202.body);
    const idle = await planInbox(cfg, "primary");
    assert.equal(idle, 0);
    await tick(cfg, true);
    assert.equal(asks, 2, "idle background tick must not invoke the planner");
    process.exit(0);
  `], { cwd: resolve(import.meta.dir, ".."), env: process.env, stderr: "pipe", stdout: "pipe", timeout: 60_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 90_000);
