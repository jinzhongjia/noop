import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { HOME_DIR, P, now, readDoc, which, writeDoc } from "../src/core";
import { buildResumePrompt, canResumeSession, processTask } from "../src/cli";
import { cliCommand, runAgent, supportsResume } from "../src/runner";

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

async function captureSession(cli: string, lines: unknown[], commandArgs: string[]): Promise<string | undefined> {
  const dir = tmp("noop-session-cap-");
  const script = `for (const line of ${JSON.stringify(lines)}) console.log(JSON.stringify(line));`;
  const cfg = { clis: { [cli]: { command: [process.execPath, "-e", script, ...commandArgs] } } } as any;
  let seen: string | undefined;
  try {
    await runAgent(cli, "", dir, cfg, join(dir, "run.log"), false, {}, true, undefined, { onSessionId: (id) => { seen = id; } });
    return seen;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("session IDs are captured for Claude, OpenCode, Codex and ACP runs", async () => {
  expect(await captureSession("claude", [
    { type: "system", subtype: "init", session_id: "claude-session-1" },
    { type: "result", result: "ok", session_id: "claude-session-1" },
  ], ["stream-json"])).toBe("claude-session-1");
  expect(await captureSession("opencode", [
    { type: "text", sessionID: "opencode-session-1", part: { type: "text", text: "ok" } },
  ], ["--format", "json"])).toBe("opencode-session-1");
  expect(await captureSession("codex", [
    { type: "thread.started", thread_id: "codex-thread-1" },
    { type: "item.completed", item: { type: "agent_message", text: "ok" } },
  ], ["--json"])).toBe("codex-thread-1");
  expect(await captureSession("devin", [
    { type: "session", sessionId: "acp-session-1" },
    { type: "text", text: "ok" },
  ], ["acp-run.ts"])).toBe("acp-session-1");
});

test("resume argv is generated for Claude, OpenCode and Codex; codex exec resume omits sandbox/add-dir", () => {
  expect(supportsResume("claude")).toBe(true);
  expect(supportsResume("opencode")).toBe(true);
  expect(supportsResume("codex")).toBe(true);
  expect(supportsResume("devin")).toBe(false);
  expect(supportsResume("agy")).toBe(false);

  const claude = cliCommand("claude", {} as any, false, [], { resumeSessionId: "c1", systemPromptFile: "/tmp/rules.md" });
  expect(claude).toContain("--resume");
  expect(claude[claude.indexOf("--resume") + 1]).toBe("c1");
  expect(claude).not.toContain("--append-system-prompt-file");

  const opencode = cliCommand("opencode", {} as any, false, [], { resumeSessionId: "o1" });
  expect(opencode).toContain("--session");
  expect(opencode[opencode.indexOf("--session") + 1]).toBe("o1");

  const codex = cliCommand("codex", {} as any, false, ["--mcp-config", "x"], { resumeSessionId: "k1" });
  expect(codex).toEqual([
    "codex", "exec", "resume", "--json", "--skip-git-repo-check",
    "-c", 'approval_policy="never"', "-c", "sandbox_workspace_write.network_access=true",
    "--mcp-config", "x", "k1", "-",
  ]);
  expect(codex).not.toContain("--sandbox");
  expect(codex).not.toContain("--add-dir");
});

test("canResumeSession requires the exact same CLI, host, cwd and model", () => {
  const meta = { session_id: "s1", session_cli: "codex", session_host: "host-a", session_cwd: "/work/a", session_model: "gpt-5" };
  const ctx = { cli: "codex", host: "host-a", cwd: "/work/a", model: "gpt-5" };
  expect(canResumeSession(meta, ctx, {} as any)).toBe(true);
  expect(canResumeSession(meta, ctx, { clis: { session_resume: false } } as any)).toBe(false);
  expect(canResumeSession({ ...meta, session_id: "" }, ctx, {} as any)).toBe(false);
  expect(canResumeSession(meta, { ...ctx, cli: "claude" }, {} as any)).toBe(false);
  expect(canResumeSession(meta, { ...ctx, host: "host-b" }, {} as any)).toBe(false);
  expect(canResumeSession(meta, { ...ctx, cwd: "/work/b" }, {} as any)).toBe(false);
  expect(canResumeSession(meta, { ...ctx, model: "gpt-6" }, {} as any)).toBe(false);
  expect(canResumeSession({ ...meta, session_cli: "devin" }, { ...ctx, cli: "devin" }, {} as any)).toBe(false);
});

test("buildResumePrompt carries only the delta, budget, deadline and result reminder", () => {
  const limits = { totalMinutes: 30, workMinutes: 20, checkpointMinutes: 10, checkpointAt: "2026-01-01T00:20:00.000Z", hardAt: "2026-01-01T00:30:00.000Z" };
  const p = buildResumePrompt("Owner answered D-1: A", "RESOURCE-NOTE", limits, "EXTRA-NOTE");
  expect(p).toContain("Owner answered D-1: A");
  expect(p).toContain("EXTRA-NOTE");
  expect(p).toContain("# Resource budget\nRESOURCE-NOTE");
  expect(p).toContain("# Run deadline");
  expect(p).toContain("2026-01-01T00:20:00.000Z");
  expect(p).toContain("```json result block");
  expect(p).not.toContain("# Your profile");
  expect(p).not.toContain("# Fleet-wide policy");
});

test("a resumed run that fails with 0 steps falls back once to a cold-start prompt", async () => {
  const dir = tmp("noop-session-fallback-");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "gh"), 0o755);
  const counter = join(dir, "count");
  const promptLog = join(dir, "prompt.txt");
  const block = '```json\n{"status":"done","summary":"cold fallback ok"}\n```';
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, `
    const fs = require("node:fs");
    let input = "";
    process.stdin.on("data", (c) => input += c);
    process.stdin.on("end", () => {
      const p = ${JSON.stringify(counter)};
      const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;
      fs.writeFileSync(p, String(n + 1));
      if (n === 0) { process.stderr.write("No conversation found with session ID: old-session\\n"); process.exit(1); }
      fs.writeFileSync(${JSON.stringify(promptLog)}, input);
      process.stdout.write(JSON.stringify({ type: "result", result: ${JSON.stringify(block)}, session_id: "new-session" }) + "\\n");
    });
  `);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  rmSync(join(HOME_DIR, "accounts", "state.json"), { force: true });
  const host = "primary", id = "T-8501", body = "original request";
  for (const d of ["tasks/active", "tasks/inbox", "tasks/done", "tasks/failed", "logs/runs", "journal", "agents/lead"]) mkdirSync(P(d), { recursive: true });
  const path = P("tasks", "active", `${id}.md`);
  const cfg = { fleet: { primary: host }, clis: { claude: { command: [process.execPath, script, "stream-json"] } } } as any;
  writeDoc(path, {
    id, title: "resume fallback", agent: "lead", cli: "claude", host: "any", repo: "", priority: "normal", source: "owner",
    created: now(), planned: "yes", claimed_by: host, started: now(),
    session_id: "old-session", session_cli: "claude", session_host: host, session_cwd: P(), session_model: "claude-opus-5-5", session_body_len: String(body.length),
  }, body);
  try {
    await processTask(path, cfg, host);
    expect(Number(readFileSync(counter, "utf8"))).toBe(2);
    const done = readDoc(P("tasks", "done", `${id}.md`));
    expect(done.meta.status).toBe("done");
    expect(done.body).toContain("cold fallback ok");
    expect(done.meta.session_id).toBe("new-session");
    expect(readFileSync(promptLog, "utf8")).toContain("# Output contract");
    expect(readFileSync(promptLog, "utf8")).toContain("# Task T-8501");
  } finally {
    process.env.PATH = prevPath;
    rmSync(P("tasks", "done", `${id}.md`), { force: true });
    rmSync(P("tasks", "active", `${id}.md`), { force: true });
    rmSync(P("tasks", "inbox", `${id}.md`), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a resumed run receives only text appended after the previous run and includes approvalPrompt", async () => {
  const dir = tmp("noop-session-delta-");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "gh"), 0o755);
  const counter = join(dir, "count");
  const prompt1 = join(dir, "prompt-1.txt");
  const prompt2 = join(dir, "prompt-2.txt");
  const block1 = '```json\n{"status":"waiting","wait_kind":"ci","wait_reason":"time","wait_minutes":5,"wait_check":"true","waiting_on":"CI pending","summary":"first pass"}\n```';
  const block2 = '```json\n{"status":"done","summary":"second pass"}\n```';
  const script = join(dir, "fake-claude.cjs");
  writeFileSync(script, `
    const fs = require("node:fs");
    let input = "";
    process.stdin.on("data", (c) => input += c);
    process.stdin.on("end", () => {
      const p = ${JSON.stringify(counter)};
      const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;
      fs.writeFileSync(p, String(n + 1));
      fs.writeFileSync(n === 0 ? ${JSON.stringify(prompt1)} : ${JSON.stringify(prompt2)}, input);
      const block = n === 0 ? ${JSON.stringify(block1)} : ${JSON.stringify(block2)};
      process.stdout.write(JSON.stringify({ type: "result", result: block, session_id: "resume-session-1" }) + "\\n");
    });
  `);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  rmSync(join(HOME_DIR, "accounts", "state.json"), { force: true });
  const host = "primary", id = "T-8502";
  for (const d of ["tasks/active", "tasks/inbox", "tasks/waiting", "tasks/done", "tasks/failed", "logs/runs", "journal", "agents/lead"]) mkdirSync(P(d), { recursive: true });
  const cfg = { fleet: { primary: host }, clis: { claude: { command: [process.execPath, script, "stream-json"] } } } as any;
  const active = P("tasks", "active", `${id}.md`);
  const oldAttachment = "/tmp/noop-test/.noop/attachments/oldmsg/old.png";
  const body = `original request with old attachment ${oldAttachment}`;
  writeDoc(active, {
    id, title: "resume delta", agent: "lead", cli: "claude", host: "any", repo: "", priority: "normal", source: "owner",
    created: now(), planned: "yes", claimed_by: host, started: now(),
  }, body);
  try {
    await processTask(active, cfg, host);
    const waiting = P("tasks", "waiting", `${id}.md`);
    expect(existsSync(waiting)).toBe(true);
    const parked = readDoc(waiting);
    expect(parked.meta.session_id).toBe("resume-session-1");
    expect(parked.meta.session_body_len).toBe(String(parked.body.length));
    expect(parked.body).toContain("## Run ");
    expect(readFileSync(prompt1, "utf8")).toContain("could not be downloaded");

    const followUp = "\n\n## Owner follow-up 2026-01-01T00:00:00Z\n> please continue with the new plan\n";
    writeDoc(active, { ...parked.meta, gate_override: "D-0001", claimed_by: host, started: now() }, parked.body + followUp);
    rmSync(waiting);
    await processTask(active, cfg, host);
    const p2 = readFileSync(prompt2, "utf8");
    expect(p2).toContain("# Session resumed");
    expect(p2).toContain("## Owner follow-up 2026-01-01T00:00:00Z");
    expect(p2).toContain("> please continue with the new plan");
    expect(p2).not.toContain("## Run ");
    expect(p2).not.toContain("first pass");
    expect(p2).not.toContain("could not be downloaded");
    expect(p2).not.toContain("oldmsg/old.png");
    expect(p2).toContain("# Owner approval");
    expect(p2).toContain("D-0001");
    const done = readDoc(P("tasks", "done", `${id}.md`));
    expect(done.meta.status).toBe("done");
    expect(done.body).toContain("second pass");
    expect(done.meta.session_body_len).toBe(String(done.body.length));
  } finally {
    process.env.PATH = prevPath;
    for (const f of ["active", "inbox", "waiting", "done", "failed"].map((d) => P("tasks", d, `${id}.md`))) rmSync(f, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("which() honors runtime changes to process.env.PATH", () => {
  const dir = tmp("noop-which-path-");
  const name = `noop-fake-cli-${process.pid}-${Date.now()}`;
  const bin = join(dir, name);
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const prevPath = process.env.PATH;
  try {
    expect(which(name)).toBe(false);
    process.env.PATH = `${dir}${delimiter}${prevPath ?? ""}`;
    expect(which(name)).toBe(true);
    process.env.PATH = prevPath;
    expect(which(name)).toBe(false);
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
