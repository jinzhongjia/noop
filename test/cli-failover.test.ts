import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";

// A CLI that dies before returning a task result (agy: "failed to construct executor: plan model not specified")
// used to break out of the run loop untreated: the task was retried on the same broken CLI and then failed, while
// the next CLI in the member's order (opencode/devin) was never tried. A child process isolates module mocks.
const setup = `
  import { mock } from "bun:test";
  import assert from "node:assert/strict";
  import { existsSync, mkdirSync, readFileSync } from "node:fs";
  const core = { ...await import("./src/core") };
  const accounts = { ...await import("./src/accounts") };
  const resources = { ...await import("./src/resources") };
  const github = { ...await import("./src/github") };
  const runner = { ...await import("./src/runner") };
  const { P, readDoc, writeDoc } = core;
  for (const d of ["agents", "journal", "tasks/inbox", "tasks/active", "tasks/failed", "tasks/done"]) mkdirSync(P(d), { recursive: true });
  mock.module("./src/core", () => ({ ...core, hostName: () => "worker" }));
  const order = ["claude", "agy", "opencode", "devin"];
  const acct = (cli) => ({ cli, name: "default", dir: P("account-" + cli) });
  let usable = new Set(order);
  mock.module("./src/accounts", () => ({
    ...accounts,
    pickAccount: (_cfg, clis) => { const cli = clis.find((c) => usable.has(c)); return cli ? acct(cli) : null; },
    taskAccount: (cfg, meta) => { const cli = core.allowedClis(meta, cfg).find((c) => usable.has(c)); return cli ? acct(cli) : null; },
    failoverAccount: (_cfg, failed, wanted, _installed, _crossOk, exclude = () => false) => {
      const clis = [...new Set([...wanted, ...order])].filter((c) => usable.has(c) && c !== failed.cli);
      for (const cli of clis) { const a = acct(cli); if (!exclude(a)) return a; }
      return null;
    },
    reportFailure: async (acct, failure) => { failures.push({ cli: acct.cli, name: acct.name, failure }); },
    pendingLoginIds: () => new Set(), retryLogins: async () => {},
  }));
  mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 1, canRunHeavy: () => true, ensureDisk: async () => {} }));
  mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
  let runs = [];
  const calls = [];
  const failures = [];
  mock.module("./src/runner", () => ({ ...runner, runAgent: async (cli, prompt) => {
    calls.push({ cli, prompt });
    assert.ok(runs.length, "one run too many");
    return runs.shift();
  } }));
  const { tick } = await import("./src/cli");
  const cfg = { fleet: { primary: "primary", max_attempts: 2 }, clis: { agents: { lead: ["claude", "agy", "opencode", "devin"] } } };
  const file = (dir, id) => P("tasks", dir, id + ".md");
  const result = (status, summary) => "\\\`\\\`\\\`json\\n" + JSON.stringify({ status, summary }) + "\\n\\\`\\\`\\\`";
  const journalText = () => readFileSync(P("journal", core.today() + ".md"), "utf8");
  const AGY_ERROR = "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n[exit 1] acp: ⚠ failed to construct executor: plan model not specified; you must specify a valid model";
  const run = async (id, outputs, extra = {}) => {
    runs = outputs; calls.length = 0; failures.length = 0;
    writeDoc(file("inbox", id), { id, title: "work", agent: "lead", cli: "auto", planned: "yes", created: core.now(), ...extra }, "the request");
    await tick(cfg, false);
  };
`;

const cases: Record<string, string> = {
  "an unclassified CLI failure switches to the next CLI in the same run": `
    usable = new Set(["agy", "opencode", "devin"]);
    await run("T-9701", [AGY_ERROR, result("done", "finished on opencode")]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy", "opencode"]);
    assert.ok(existsSync(file("done", "T-9701")));
    assert.match(readDoc(file("done", "T-9701")).body, /finished on opencode/);
    assert.match(journalText(), /T-9701 agy\\/default failed before a result, rerunning here with opencode\\/default|T-9701 agy\\/default 未返回结果，立即改用 opencode\\/default/);
    assert.match(calls[1].prompt, /stopped without a task result \\(CLI error\\)/);
    assert.equal(failures.length, 0); // not a quota/auth wall: the agy account is not parked
  `,
  "a network refused by the model API does not switch CLI (same network for every CLI)": `
    usable = new Set(["agy", "opencode"]);
    const blocked = "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network · signing in again won't change this · check your VPN or network and retry";
    await run("T-9705", [blocked]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy"]);
    assert.ok(existsSync(file("inbox", "T-9705")) && !existsSync(file("done", "T-9705")));
    assert.match(journalText(), /retry 2 \\(network refused by the model API\\)/);
    assert.doesNotMatch(journalText(), /T-9705 .*switch to/);
  `,
  "a gateway 5xx does not switch CLI": `
    usable = new Set(["agy", "opencode"]);
    const out = "API Error: 503 No available accounts: no available accounts. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway.";
    await run("T-9706", [out]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy"]);
    assert.ok(existsSync(file("inbox", "T-9706")) && !existsSync(file("done", "T-9706")));
    assert.match(journalText(), /retry 2 \\(model API outage\\)/);
    assert.doesNotMatch(journalText(), /T-9706 .*switch to/);
  `,
  "each allowed CLI is tried once, then the normal retry path takes over": `
    usable = new Set(["agy", "opencode"]);
    await run("T-9702", [AGY_ERROR, AGY_ERROR]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy", "opencode"]);
    assert.ok(existsSync(file("inbox", "T-9702")) && !existsSync(file("active", "T-9702")) && !existsSync(file("failed", "T-9702")));
    const requeued = readDoc(file("inbox", "T-9702"));
    assert.equal(requeued.meta.attempt, "2");
    assert.match(requeued.body, /Attempt 1 failed/);
    assert.match(journalText(), /retry 2 \\(agent CLI unavailable\\)/);
    assert.match(journalText(), /could not start or reach its API|无法启动或连不上其 API/);
  `,
  "a task the agent itself reports failed is not a CLI failure and does not switch CLI": `
    usable = new Set(["agy", "opencode"]);
    await run("T-9703", [result("failed", "the branch does not build")]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy"]);
    assert.ok(existsSync(file("inbox", "T-9703")));
    assert.match(journalText(), /retry 2 \\(task failure\\)/);
  `,
  "a failed task result with an error marker is not rerun on another CLI": `
    usable = new Set(["agy", "opencode"]);
    await run("T-9707", ["ERROR: the branch does not build\\n" + result("failed", "the branch does not build")]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy"]);
    assert.equal(readDoc(file("inbox", "T-9707")).meta.attempt, "2");
    assert.match(journalText(), /retry 2 \\(task failure\\)/);
  `,
  "a quota wall still parks the account and switches CLI as before": `
    usable = new Set(["agy", "opencode"]);
    await run("T-9704", ["You've hit your usage limit. Try again at 3:05 PM.", result("done", "on opencode")]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy", "opencode"]);
    assert.ok(existsSync(file("done", "T-9704")));
    assert.deepEqual(failures, [{ cli: "agy", name: "default", failure: "quota" }]);
    assert.match(journalText(), /T-9704 agy\\/default out of quota, rerunning here with opencode\\/default|T-9704 agy\\/default 额度用完，立即改用 opencode\\/default/);
  `,
  "an earlier CLI failure still counts toward attempts when the next CLI hits quota": `
    usable = new Set(["agy", "opencode"]);
    await run("T-9708", [AGY_ERROR, "You've hit your usage limit. Try again at 3:05 PM."]);
    assert.deepEqual(calls.map((c) => c.cli), ["agy", "opencode"]);
    assert.ok(existsSync(file("inbox", "T-9708")) && !existsSync(file("failed", "T-9708")));
    const requeued = readDoc(file("inbox", "T-9708"));
    assert.equal(requeued.meta.attempt, "2");
    assert.match(requeued.body, /Attempt 1 failed/);
    assert.match(journalText(), /retry 2 \\(agent CLI unavailable\\)/);
    assert.deepEqual(failures, [{ cli: "opencode", name: "default", failure: "quota" }]);
  `,
};

for (const [name, body] of Object.entries(cases)) test(name, () => {
  // pickTask's CLI gate (chooseCli) only lets tasks through for CLIs found on PATH; CI runners have none installed.
  const bin = resolve(process.env.NOOP_HOME!, "bin");
  mkdirSync(bin, { recursive: true });
  for (const cli of ["claude", "agy", "opencode", "devin"]) {
    const f = resolve(bin, cli);
    if (!existsSync(f)) writeFileSync(f, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `${setup}${body}\n    process.exit(0);`],
    { cwd: resolve(import.meta.dir, ".."), env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }, stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 120_000);
