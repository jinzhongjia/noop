import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("the owner's answer is handled while the judge still reads another card", () => {
  // Isolate module mocks and daemon state from the rest of the suite.
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { existsSync, mkdirSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const runner = { ...await import("./src/runner") };
    const notify = { ...await import("./src/notify") };
    const resources = { ...await import("./src/resources") };
    mock.module("./src/core", () => ({ ...core, hostName: () => "primary", heartbeat: () => {},
      _pull: async () => { if (offline) throw new Error("hub unreachable"); return true; },
      _commitPush: async () => { if (offline) throw new Error("hub unreachable"); return true; } }));
    mock.module("./src/resources", () => ({ ...resources, ensureDisk: async () => {}, allowedParallel: () => 0 }));
    let offline = false;
    const sent = [];
    mock.module("./src/notify", () => ({ ...notify, pollReplies: async () => [], notify: async (t) => { sent.push(t); return ["test"]; } }));
    let judging, rule, renew = () => {};
    const started = new Promise((r) => { judging = r; });
    const verdict = new Promise((r) => { rule = r; });
    // the planner is out of quota (no plan), the judge does not come back until told to
    mock.module("./src/runner", () => ({ ...runner, quickAsk: async () => null, ask: (prompt) => { judging(); if (prompt.includes("(task T-9006)")) renew(); return verdict; } }));
    const { openDecision } = await import("./src/decisions");
    const { answerFromChat, onAnswer, pendingInbound } = await import("./src/server");
    const { handleReplies, tick } = await import("./src/cli");
    for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox", "journal", "memory", "logs/runs"]) mkdirSync(core.P(d), { recursive: true });
    const cfg = { fleet: { primary: "primary" }, judge: { enabled: true } };
    const card = (task) => {
      const id = openDecision({ id: task, agent: "reviewer" }, { status: "needs_decision", summary: "ctx", question: "Take it?", recommendation: "A", options: ["A: yes", "B: no"] }, "primary");
      core.writeDoc(core.P("tasks", "blocked", task + ".md"), { id: task, agent: "reviewer", decision: id, planned: "yes" }, "work");
      return id;
    };
    const open = (id) => existsSync(core.P("decisions", "open", id + ".md"));
    const answered = card("T-9001"), twice = card("T-9002");
    const hold = (id) => { // the card is with the owner already
      const f = core.P("decisions", "open", id + ".md"), { meta, body } = core.readDoc(f);
      core.writeDoc(f, { ...meta, held: core.now() }, body);
    };
    for (const id of [answered, twice]) hold(id);
    const slow = card("T-9003"), noSync = card("T-9004"), afterIt = card("T-9005"), renewed = card("T-9006");
    for (const id of [noSync, afterIt]) hold(id);
    const ticking = tick(cfg);
    await started;

    let handled;
    onAnswer(() => { handled = handleReplies(cfg, "primary"); });
    answerFromChat(answered, "B", false);
    const late = Symbol("still waiting for the judge");
    assert.notEqual(await Promise.race([handled, Bun.sleep(5000).then(() => late)]), late);
    assert.equal(core.readDoc(core.P("decisions", "closed", answered + ".md")).meta.answer, "B");
    assert.ok(existsSync(core.P("tasks", "inbox", "T-9001.md")), "the task goes on at once");
    assert.ok(sent.some((t) => t.includes(answered)), "the owner gets a receipt");
    assert.deepEqual(pendingInbound(), []);

    // the same answer twice at once: one receipt, the second is a duplicate
    sent.length = 0;
    answerFromChat(twice, "A", false);
    answerFromChat(twice, "A", false);
    await handled;
    assert.equal(sent.filter((t) => t.includes(twice)).length, 1);

    // the hub does not answer: both answers still count
    offline = true;
    const errors = console.error;
    console.error = () => {};
    answerFromChat(noSync, "A", false);
    answerFromChat(afterIt, "B", false);
    await handled;
    console.error = errors;
    offline = false;
    assert.ok(!open(noSync) && !open(afterIt));

    // the task asks something else while the judge reads its first question: the old verdict is not applied to it
    renew = () => {
      const f = core.P("decisions", "open", renewed + ".md"), { meta, body } = core.readDoc(f);
      core.writeDoc(f, { ...meta, question: "Take the new one?" }, body);
    };
    assert.ok(open(slow));
    rule({ verdict: "hold", answer: "A", reason: "new" });
    await ticking;
    const m = core.readDoc(core.P("decisions", "open", slow + ".md")).meta;
    assert.equal(m.shadow_answer, "A");
    assert.ok(m.held, "the judged card still reaches the owner");
    const changed = core.readDoc(core.P("decisions", "open", renewed + ".md")).meta;
    assert.equal(changed.question, "Take the new one?");
    assert.ok(!changed.held && !changed.shadow_answer, "judged again on the next tick");
    process.exit(0);
  `], { cwd: resolve(import.meta.dir, ".."), env: process.env, stderr: "pipe", stdout: "pipe", timeout: 60_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 90_000);
