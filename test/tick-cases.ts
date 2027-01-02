// Runs whole ticks in a child process with a fake agent, account and machine: each case sets what the agent returns and
// reads the task files afterwards.
import { expect, test } from "bun:test";
import { resolve } from "node:path";

const setup = `
  import { mock } from "bun:test";
  import assert from "node:assert/strict";
  import { existsSync, mkdirSync, writeFileSync } from "node:fs";
  const core = { ...await import("./src/core") };
  const accounts = { ...await import("./src/accounts") };
  const resources = { ...await import("./src/resources") };
  const github = { ...await import("./src/github") };
  const runner = { ...await import("./src/runner") };
  const { claudeDisallowed } = await import("./src/gates");
  const { P, readDoc, writeDoc, list } = core;
  for (const d of ["agents", "journal", "fleet/hosts", "tasks/inbox", "tasks/active", "decisions/closed"]) mkdirSync(P(d), { recursive: true });
  let here = "worker", onPush = () => true;
  mock.module("./src/core", () => ({ ...core, _commitPush: async (msg) => onPush(msg), hostName: () => here, hostCaps: () => ["host:" + here, "cli:bun"] }));
  const account = { cli: "bun", name: "one", dir: P("account") };
  mock.module("./src/accounts", () => ({ ...accounts, pickAccount: () => account, taskAccount: () => account, failoverAccount: () => null,
    reportFailure: async () => {}, reportNetworkBlock: async () => {}, pendingLoginIds: () => new Set(), retryLogins: async () => {} }));
  mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 1, canRunHeavy: () => true, ensureDisk: async () => {} }));
  mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
  let reply;
  const prompts = [], refused = [];
  mock.module("./src/runner", () => ({ ...runner, runAgent: async (_cli, prompt, _cwd, _cfg, _log, gate) => {
    prompts.push(prompt); refused.push(claudeDisallowed({}, gate).includes("Bash(cargo publish:*)"));
    if (reply === "") return "\\n[exit 66] "; // the agent broke before it said anything
    return "\`\`\`json\\n" + JSON.stringify(reply) + "\\n\`\`\`";
  } }));
  const notes = [];
  const notify = { ...await import("./src/notify") };
  mock.module("./src/notify", () => ({ ...notify, notify: async (text) => { notes.push(text); } }));
  const { tick } = await import("./src/cli");
  const cfg = { fleet: { primary: "primary" }, clis: { bun: {} } };
  const file = (dir, id) => P("tasks", dir, id + ".md");
  const beat = (host) => writeFileSync(P("fleet/hosts", host + ".json"), JSON.stringify({ host, caps: ["host:" + host, "cli:bun"], seen: core.now(), busy: 0, version: "1" }));
  beat("worker"); beat("macbook");
  const put = (id, extra, body) => writeDoc(file("inbox", id), { id, title: "Publish foo", agent: "lead", cli: "bun", planned: "yes", created: core.now(), origin: "owner", ...extra }, body);
  const run = async (r) => { reply = r; await tick(cfg, false); };
`;

export function tickCases(cases: Record<string, string>) {
  for (const [name, body] of Object.entries(cases)) test.concurrent(name, async () => {
    const proc = Bun.spawn([process.execPath, "--preload", "./test/preload.ts", "--eval", `${setup}${body}\n    process.exit(0);`],
      { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
    expect(await new Response(proc.stderr).text()).toBe("");
    expect(await proc.exited).toBe(0);
  }, 120_000);
}
