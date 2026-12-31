import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { HOME_DIR, P, now, readDoc, writeDoc } from "../src/core";
import { addFollowUp } from "../src/brain";
import { agentProcs } from "../src/runner";
import { cancelled, checkSteerRunning, processTask, runningBodyLen, steerRunningTask, steered } from "../src/cli";

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
// Keep the test offline and isolated: processTask's GitHub quota check reads this fresh cache instead of calling gh.
const GH_CACHE = join(HOME_DIR, "github-rate.json");
const ACCOUNT_STATE = join(HOME_DIR, "accounts", "state.json");
const seedGhCache = () => {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(GH_CACHE, JSON.stringify({ core: 5000, graphql: 5000, reset: Date.now() + 3_600_000, checked: Date.now() }));
};
const resetAccountState = () => {
  rmSync(ACCOUNT_STATE, { force: true });
};
const waitFor = async (cond: () => boolean, timeoutMs = 10_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await Bun.sleep(20);
  }
};
const resultBlock = (status: string, summary: string) => "```json\n" + JSON.stringify({ status, summary }) + "\n```";

function setupBin(dir: string, names: string[], script: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of names) {
    const f = join(bin, name);
    writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(f, 0o755);
  }
  const gh = join(bin, "gh");
  if (!existsSync(gh)) {
    writeFileSync(gh, "#!/bin/sh\nexit 1\n");
    chmodSync(gh, 0o755);
  }
  return bin;
}

function makeTask(id: string, title: string, body: string, extra: Record<string, string> = {}) {
  resetAccountState();
  const host = "primary";
  for (const d of ["tasks/active", "tasks/inbox", "tasks/waiting", "tasks/done", "tasks/failed", "logs/runs", "journal", "agents/lead"]) mkdirSync(P(d), { recursive: true });
  const path = P("tasks", "active", `${id}.md`);
  writeDoc(path, {
    id, title, agent: "lead", cli: "claude", host: "any", repo: "", priority: "normal", source: "owner",
    created: now(), planned: "yes", claimed_by: host, started: now(), ...extra,
  }, body);
  return { host, path };
}

function cleanupTask(id: string) {
  for (const d of ["active", "inbox", "waiting", "done", "failed"]) rmSync(P("tasks", d, `${id}.md`), { force: true });
  cancelled.delete(id); steered.delete(id); runningBodyLen.delete(id);
}

const waitingScript = (o: { counter: string; ready: string; argvs1: string; stdin1: string; summary: string; session?: boolean }) => `
  const fs = require("node:fs");
  const args = process.argv.slice(2);
  let input = "";
  process.stdin.on("data", (c) => input += c);
  process.stdin.on("end", () => {
    const p = ${JSON.stringify(o.counter)};
    const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;
    fs.writeFileSync(p, String(n + 1));
    if (n === 0) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-steer-1", model: "claude-sonnet" }) + "\\n");
      fs.writeFileSync(${JSON.stringify(o.ready)}, "ready");
      process.on("SIGTERM", () => process.exit(143));
      setInterval(() => {}, 1000);
    } else {
      fs.writeFileSync(${JSON.stringify(o.argvs1)}, JSON.stringify(args));
      fs.writeFileSync(${JSON.stringify(o.stdin1)}, input);
      const block = ${JSON.stringify(resultBlock("done", o.summary))};
      process.stdout.write(JSON.stringify({ type: "result", result: block, session_id: "sid-steer-1" }) + "\\n");
    }
  });
`;

test("a mid-run follow-up steers a resumable CLI and resumes with only the new delta", async () => {
  const dir = tmp("noop-steer-resume-");
  const id = "T-8601";
  const counter = join(dir, "count"), ready = join(dir, "ready");
  const argvs1 = join(dir, "argv-1.json"), stdin1 = join(dir, "stdin-1.txt");
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, waitingScript({ counter, ready, argvs1, stdin1, summary: "steered ok" }));
  const bin = setupBin(dir, ["claude"], script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  const { host, path } = makeTask(id, "steer resume", "original request alpha-0123456789");
  const cfg = { fleet: { primary: host }, clis: {} } as any;
  seedGhCache();
  try {
    const run = processTask(path, cfg, host);
    await waitFor(() => existsSync(ready));
    addFollowUp(path, "please also add tests for the new behavior", false);
    expect(steerRunningTask(id)).toBe(true);
    await run;

    const done = readDoc(P("tasks", "done", `${id}.md`));
    expect(done.meta.status).toBe("done");
    expect(done.body).toContain("steered ok");
    expect(Number(readFileSync(counter, "utf8"))).toBe(2);

    const argv = JSON.parse(readFileSync(argvs1, "utf8")) as string[];
    expect(argv).toContain("--resume");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sid-steer-1");
    const resumedInput = readFileSync(stdin1, "utf8");
    expect(resumedInput).toContain("## Owner follow-up");
    expect(resumedInput).toContain("please also add tests for the new behavior");
    expect(resumedInput).not.toContain("original request alpha-0123456789");
    expect(resumedInput).not.toContain("# Task ");

    const journal = existsSync(P("journal"))
      ? readFileSync(join(P("journal"), `${new Date().toLocaleDateString("sv-SE")}.md`), "utf8")
          .split("\n").filter((line) => line.includes(id)).join("\n")
      : "";
    expect(journal).toMatch(/steered mid-run|运行中收到老板纠偏/);
    expect(journal).not.toMatch(/\bstalled\b|failed before a result|没有动静/);
    const stateFile = join(HOME_DIR, "accounts", "state.json");
    if (existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(state.accounts?.["claude-default"]?.cooldown_until).toBeFalsy();
    }
  } finally {
    process.env.PATH = prevPath;
    cleanupTask(id);
    rmSync(GH_CACHE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a non-resumable CLI steered mid-run falls back to a cold restart with the redirect note", async () => {
  const dir = tmp("noop-steer-cold-");
  const id = "T-8602";
  const counter = join(dir, "count"), ready = join(dir, "ready");
  const argvs1 = join(dir, "argv-1.json"), stdin1 = join(dir, "stdin-1.txt");
  const script = join(dir, "fake-devin.cjs");
  writeFileSync(script, waitingScript({ counter, ready, argvs1, stdin1, summary: "cold redirect ok" }));
  const bin = setupBin(dir, ["devin"], script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  const { host, path } = makeTask(id, "steer cold", "original request beta-9876543210", { cli: "devin" });
  const cfg = { fleet: { primary: host }, clis: { devin: { command: [process.execPath, script, "stream-json"] } } } as any;
  seedGhCache();
  try {
    const run = processTask(path, cfg, host);
    await waitFor(() => existsSync(ready));
    addFollowUp(path, "change direction to gamma", false);
    expect(steerRunningTask(id)).toBe(true);
    await run;

    const done = readDoc(P("tasks", "done", `${id}.md`));
    expect(done.meta.status).toBe("done");
    expect(done.body).toContain("cold redirect ok");
    expect(Number(readFileSync(counter, "utf8"))).toBe(2);

    const argv = JSON.parse(readFileSync(argvs1, "utf8")) as string[];
    expect(argv).not.toContain("--resume");
    const coldInput = readFileSync(stdin1, "utf8");
    expect(coldInput).toContain("original request beta-9876543210");
    expect(coldInput).toContain("change direction to gamma");
    expect(coldInput).toContain("The owner redirected this task mid-run");
    expect(coldInput).toContain("git status");
  } finally {
    process.env.PATH = prevPath;
    cleanupTask(id);
    rmSync(GH_CACHE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("checkSteerRunning detects a synced follow-up on the active task file", async () => {
  const dir = tmp("noop-steer-sync-");
  const id = "T-8603";
  const counter = join(dir, "count"), ready = join(dir, "ready");
  const argvs1 = join(dir, "argv-1.json"), stdin1 = join(dir, "stdin-1.txt");
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, waitingScript({ counter, ready, argvs1, stdin1, summary: "synced steer ok" }));
  const bin = setupBin(dir, ["claude"], script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  const { host, path } = makeTask(id, "steer sync", "original request delta");
  const cfg = { fleet: { primary: host }, clis: {} } as any;
  seedGhCache();
  try {
    const run = processTask(path, cfg, host);
    await waitFor(() => existsSync(ready));
    const cur = readDoc(path);
    writeDoc(path, cur.meta, `${cur.body}\n\n## Owner follow-up 2026-01-01T00:00:00Z\n> synced from another host\n`);
    expect(checkSteerRunning()).toEqual([id]);
    await run;

    const done = readDoc(P("tasks", "done", `${id}.md`));
    expect(done.meta.status).toBe("done");
    expect(done.body).toContain("synced steer ok");
    expect(readFileSync(stdin1, "utf8")).toContain("synced from another host");
  } finally {
    process.env.PATH = prevPath;
    cleanupTask(id);
    rmSync(GH_CACHE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("cancellation takes precedence over a pending steer", async () => {
  const dir = tmp("noop-steer-cancel-");
  const id = "T-8604";
  const counter = join(dir, "count"), ready = join(dir, "ready");
  const argvs1 = join(dir, "argv-1.json"), stdin1 = join(dir, "stdin-1.txt");
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, waitingScript({ counter, ready, argvs1, stdin1, summary: "must not run" }));
  const bin = setupBin(dir, ["claude"], script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  const { host, path } = makeTask(id, "steer cancel", "original request epsilon");
  const cfg = { fleet: { primary: host }, clis: {} } as any;
  seedGhCache();
  try {
    const run = processTask(path, cfg, host);
    await waitFor(() => existsSync(ready));
    cancelled.add(id);
    steered.add(id);
    agentProcs.get(id)?.kill("SIGTERM");
    await run;

    expect(Number(readFileSync(counter, "utf8"))).toBe(1);
    expect(existsSync(P("tasks", "done", `${id}.md`))).toBe(false);
    expect(steered.has(id)).toBe(false);
    expect(cancelled.has(id)).toBe(false);
    expect(runningBodyLen.has(id)).toBe(false);
    const journal = existsSync(P("journal")) ? readFileSync(join(P("journal"), `${new Date().toLocaleDateString("sv-SE")}.md`), "utf8") : "";
    expect(journal).not.toContain(`⚡ ${id}`);
  } finally {
    process.env.PATH = prevPath;
    cleanupTask(id);
    rmSync(GH_CACHE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("steered and runningBodyLen are cleaned up in finally even when a run fails", async () => {
  const dir = tmp("noop-steer-fail-");
  const id = "T-8605";
  const counter = join(dir, "count"), ready = join(dir, "ready"), go = join(dir, "go");
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, `
    const fs = require("node:fs");
    let input = "";
    process.stdin.on("data", (c) => input += c);
    process.stdin.on("end", () => {
      const p = ${JSON.stringify(counter)};
      const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;
      fs.writeFileSync(p, String(n + 1));
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
      const wait = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(go)})) return;
        clearInterval(wait);
        const block = ${JSON.stringify(resultBlock("failed", "boom"))};
        process.stdout.write(JSON.stringify({ type: "result", result: block, session_id: "sid-fail" }) + "\\n");
      }, 10);
    });
  `);
  const bin = setupBin(dir, ["claude"], script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  const { host, path } = makeTask(id, "steer fail cleanup", "original request zeta", { source: "routine:test" });
  const cfg = { fleet: { primary: host, max_attempts: 1 }, notify: { on_failure: false }, clis: {} } as any;
  seedGhCache();
  try {
    const run = processTask(path, cfg, host);
    await waitFor(() => existsSync(ready));
    expect(runningBodyLen.has(id)).toBe(true);
    writeFileSync(go, "go");
    await run;

    expect(steered.has(id)).toBe(false);
    expect(runningBodyLen.has(id)).toBe(false);
    expect(steerRunningTask(id)).toBe(false);
    expect(checkSteerRunning()).toEqual([]);
    expect(existsSync(P("tasks", "failed", `${id}.md`))).toBe(true);
  } finally {
    process.env.PATH = prevPath;
    cleanupTask(id);
    rmSync(GH_CACHE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
