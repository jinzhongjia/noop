import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("background ticks claim work while a slow judge is pending and never judge the same card twice", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    const runner = { ...await import("./src/runner") };
    const notify = { ...await import("./src/notify") };
    mock.module("./src/core", () => ({ ...core, hostName: () => "primary", heartbeat: () => {}, refreshHeartbeat: () => {},
      _pull: async () => true, _commitPush: async () => true }));
    const acct = { cli: "claude", name: "one", dir: join(core.P(), "account") };
    mock.module("./src/accounts", () => ({ ...accounts, pickAccount: () => acct, taskAccount: () => acct, failoverAccount: () => null,
      reportFailure: async () => {}, reportNetworkBlock: async () => {}, pendingLoginIds: () => new Set(), retryLogins: async () => {},
      refreshIdentities: async () => {}, processLoginRequests: async () => {}, accountsStatus: () => [], accountsInfo: () => [] }));
    mock.module("./src/resources", () => ({ ...resources, ensureDisk: async () => {}, allowedParallel: () => 1, canRunHeavy: () => true,
      sample: () => ({ cores: 4, load1: 0, loadRatio: 0, cpuBusyPct: 0, memFreePct: 50, diskFreeGB: 100, memTotalGB: 16, ownerActive: false }) }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false, note: "" }) }));
    mock.module("./src/notify", () => ({ ...notify, pollReplies: async () => [], notify: async () => ["test"] }));
    let judgeCalls = 0;
    const ran = [];
    const fence = String.fromCharCode(96).repeat(3);
    const result = fence + 'json\\n{"status":"done","summary":"ran"}\\n' + fence;
    mock.module("./src/runner", () => ({ ...runner, quickAsk: async () => null,
      ask: () => { judgeCalls++; return new Promise(() => {}); },
      runAgent: async (_cli, prompt) => { ran.push(prompt); return result; } }));
    const bin = join(core.P(), "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude"), "#!/bin/sh\\nexit 0\\n");
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = bin + ":" + (process.env.PATH ?? "");
    const { P, writeDoc, now, readDoc } = core;
    for (const d of ["tasks/inbox", "tasks/active", "tasks/done", "tasks/blocked", "decisions/open", "decisions/closed", "fleet/hosts", "journal", "memory", "logs/runs", "agents/lead"]) mkdirSync(P(d), { recursive: true });
    const cfg = { fleet: { primary: "primary" }, clis: {}, resources: {} };
    writeDoc(P("tasks", "inbox", "T-9301.md"), { id: "T-9301", title: "queued", agent: "lead", cli: "claude", host: "any", repo: "",
      priority: "normal", source: "owner@chat", created: now(), planned: "yes" }, "run me");
    const { openDecision } = await import("./src/decisions");
    const id = openDecision({ id: "T-9302", agent: "lead" }, {
      status: "needs_decision", summary: "ctx", question: "Ship approach A?", recommendation: "A", options: ["A: go", "B: no"],
    }, "primary");
    const { tick } = await import("./src/cli");
    await tick(cfg, true);
    for (let i = 0; i < 200 && !ran.length; i++) await Bun.sleep(10);
    assert.equal(judgeCalls, 1, "the slow judge started once");
    assert.ok(ran.length >= 1, "the queued task was claimed and started while the judge was pending");
    assert.ok(ran[0].includes("T-9301"));
    await tick(cfg, true);
    assert.equal(judgeCalls, 1, "consecutive ticks must not judge the same in-flight card twice");
    assert.ok(existsSync(P("tasks", "done", "T-9301.md")) || existsSync(P("tasks", "active", "T-9301.md")));
    assert.equal(readDoc(P("decisions", "open", id + ".md")).meta.held, undefined);
    process.exit(0);
  `], { cwd: resolve(import.meta.dir, ".."), env: process.env, stderr: "pipe", stdout: "pipe", timeout: 60_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 90_000);
