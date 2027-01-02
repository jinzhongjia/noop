import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accounts, classify, failoverAccount, loginHint, pendingLoginIds } from "../src/accounts";
import { allowedClis, cliHintPatch, fleetClis, type Cfg, type PlanItem } from "../src/core";
import { guestCommand, guestEnv } from "../src/guest";
import { opencodeDenies } from "../src/gates";
import { OPENCODE_AGENTS, opencodeMessage, opencodeMessages, opencodeStep, opencodeTurnError } from "../src/opencode-output";
import { cliCommand, mcpLaunch, opencodeEnv, parseResult, planOf, runAgent, startModel } from "../src/runner";
import { shellBash } from "../src/shell";

const lines = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");
const sample = {
  stepStart: { type: "step_start", timestamp: 1, sessionID: "ses_abc", part: { type: "step-start" } },
  text: { type: "text", sessionID: "ses_abc", part: { type: "text", text: "DONE", time: { start: 1, end: 2 } } },
  tool: { type: "tool_use", sessionID: "ses_abc", part: { type: "tool", id: "call_1", tool: "shell", state: { status: "completed", input: { command: "echo hi > x.txt" }, output: "hi" } } },
  finish: { type: "step_finish", sessionID: "ses_abc", part: { type: "step-finish", reason: "stop", cost: 0, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } } },
  error: { type: "error", sessionID: "ses_abc", error: { type: "provider.no-route", message: "Model unavailable: nope/bad" } },
};
const result = '```json\n{"status":"done","summary":"ok"}\n```';

test("opencode output: assistant text, error events and tool steps", () => {
  expect(opencodeMessage(sample.text)).toBe("DONE");
  expect(opencodeMessage(sample.tool)).toBeUndefined();
  expect(opencodeMessage(sample.error)).toBeUndefined();
  expect(opencodeTurnError(sample.error)).toBe("provider.no-route: Model unavailable: nope/bad");
  expect(opencodeTurnError({ type: "error", error: "boom" })).toBe("boom");
  expect(opencodeTurnError({ type: "error", error: { type: "provider.auth" } })).toBe("provider.auth");
  expect(opencodeTurnError(sample.text)).toBeUndefined();
  expect(opencodeStep(sample.tool)).toEqual({ name: "shell", input: { command: "echo hi > x.txt" }, id: "call_1" });
  expect(opencodeStep(sample.text)).toBeUndefined();
});

test("opencodeMessages joins text events, keeps tool output out, dedupes repeated errors", () => {
  const raw = lines([sample.stepStart, sample.tool, sample.finish, { ...sample.text, part: { ...sample.text.part, text: result } }]);
  expect(opencodeMessages(raw)).toBe(result);
  expect(parseResult(opencodeMessages(raw))).toEqual({ status: "done", summary: "ok" });
  const err = JSON.stringify(sample.error);
  expect(opencodeMessages(`${err}\n${err}`)).toBe("ERROR: provider.no-route: Model unavailable: nope/bad");
  expect(opencodeMessages("not json\n" + lines([sample.tool]))).toBe("");
});

test("opencode errors reach classify (auth by type, quota by message)", () => {
  expect(classify(opencodeMessages(lines([{ type: "error", error: { type: "provider.auth" } }])))).toBe("auth");
  expect(classify(opencodeMessages(lines([{ type: "error", error: { type: "provider.quota", message: "rate limit exceeded" } }])))).toBe("quota");
  expect(classify(opencodeMessages(lines([{ type: "error", error: { type: "provider.no-route", message: "Model unavailable: nope/bad" } }])))).toBeNull();
  // the type is kept beside a message that says nothing about signing in
  expect(classify(opencodeMessages(lines([{ type: "error", error: { type: "provider.auth", message: "Request failed" } }])))).toBe("auth");
  // OpenCode Go errors carry resetsAt / retryAfterMs so cooldown waits until reset
  expect(opencodeTurnError({
    type: "error",
    error: { type: "provider.go-limit", message: "OpenCode Go 5 hour usage limit reached", response: { body: '{"resetsAt":"2030-01-01T12:00:00Z"}' } },
  })).toBe("provider.go-limit: OpenCode Go 5 hour usage limit reached (resets 2030-01-01T12:00:00.000Z)");
  const withRetry = opencodeTurnError({ type: "error", error: { type: "provider.go-limit", message: "Wait", retryAfterMs: 120_000 } });
  expect(withRetry).toMatch(/^provider\.go-limit: Wait \(resets \d{4}-\d{2}-\d{2}T/);
  expect(classify(withRetry!)).toBe("quota");
});

test("cliCommand for opencode is standalone, archived, auto-approved JSON output on stdin", () => {
  const base = ["opencode", "run", "--standalone", "--archived", "--auto", "--format", "json"];
  expect(cliCommand("opencode", {} as Cfg)).toEqual(base);
  expect(cliCommand("opencode", { clis: { opencode: { model: "anthropic/claude-sonnet-5-5" } } } as unknown as Cfg))
    .toEqual([...base, "-m", "anthropic/claude-sonnet-5-5"]);
});

test("startModel reads opencode.json(c), stripping JSONC comments, and the explicit -m wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-opencode-"));
  try {
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ model: "old/model" }));
    writeFileSync(join(dir, "opencode.jsonc"), `{\n  // default model\n  "model": "anthropic/claude-sonnet-5-5", // trailing comma below\n}\n`);
    expect(startModel("opencode", ["opencode", "run"], undefined, dir)).toBe("anthropic/claude-sonnet-5-5");
    expect(startModel("opencode", ["opencode", "run"], dir)).toBe("anthropic/claude-sonnet-5-5");
    expect(startModel("opencode", ["opencode", "run", "-m", "explicit/model"], undefined, dir)).toBe("explicit/model");
    const prev = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    try { expect(startModel("opencode", ["opencode", "run"])).toBe("anthropic/claude-sonnet-5-5"); }
    finally { if (prev === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = prev; }
    const jsonOnly = mkdtempSync(join(tmpdir(), "noop-opencode-"));
    try {
      writeFileSync(join(jsonOnly, "opencode.json"), `{\n // comment\n "model": "provider/model"\n}\n`);
      expect(startModel("opencode", ["opencode", "run"], undefined, jsonOnly)).toBe("provider/model");
    } finally { rmSync(jsonOnly, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("opencode is an allowed CLI and planner hint, and fleetClis sees its cap", () => {
  const cfg = { clis: {} } as unknown as Cfg;
  expect(allowedClis({ agent: "lead", cli: "auto" }, cfg)).toEqual(["claude", "codex", "agy", "opencode", "devin"]);
  expect(allowedClis({ agent: "lead", cli: "auto", cli_hint: "opencode" }, cfg)).toEqual(["opencode"]);
  expect(cliHintPatch({ agent: "lead", cli: "auto" }, undefined, "opencode", ["opencode"])).toEqual({ cli_hint: "opencode" });
  expect(fleetClis([["os:macos", "cli:opencode"]])).toEqual(["opencode"]);
});

test("opencode account is the default account and failovers to claude", async () => {
  expect(accounts({} as unknown as Cfg, "opencode").map((a) => a.name)).toEqual(["default"]);
  const cfg = {} as unknown as Cfg;
  const failed = { cli: "opencode", name: "default", dir: "" };
  expect(failoverAccount(cfg, failed, ["opencode"], () => true)?.cli).toBe("claude");
  expect(failoverAccount(cfg, failed, ["opencode"], () => true, () => false)).toBeNull();
  expect(loginHint("opencode")).toBe("opencode auth login");
  expect(pendingLoginIds().size).toBe(0);
});

test("mcpLaunch for opencode hands servers over OPENCODE_CONFIG_CONTENT with secrets only in env", async () => {
  const cfg = {
    mcp_servers: [
      { name: "github", type: "stdio", command: "npx", args: ["-y", "srv"], env: { TOKEN: "${SHARED_T}", LOG: "warn" } },
      { name: "docs", type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${DOCS_T}", "X-Team": "noop" } },
    ],
  } as unknown as Cfg;
  const r = await mcpLaunch("opencode", cfg, { SHARED_T: "secret-value", DOCS_T: "doc-secret" });
  expect(r.args).toEqual([]);
  expect(r.env).toMatchObject({ SHARED_T: "secret-value", DOCS_T: "doc-secret" });
  const conf = JSON.parse(r.env.OPENCODE_CONFIG_CONTENT);
  expect(conf.mcp.github).toEqual({ type: "local", command: ["npx", "-y", "srv"], environment: { TOKEN: "{env:SHARED_T}", LOG: "warn" } });
  expect(conf.mcp.docs).toEqual({ type: "remote", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer {env:DOCS_T}", "X-Team": "noop" } });
  expect(r.env.OPENCODE_CONFIG_CONTENT).not.toContain("secret-value");
  expect(r.env.OPENCODE_CONFIG_CONTENT).not.toContain("doc-secret");
  expect((await mcpLaunch("opencode", { mcp_servers: [] } as unknown as Cfg, {})).env).toEqual({});
});

test("runAgent parses opencode JSON lines and keeps error events in the result text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-opencode-run-"));
  try {
    const ok = lines([sample.stepStart, sample.tool, sample.finish, { ...sample.text, part: { ...sample.text.part, text: result } }]);
    const cfg = { clis: { opencode: { command: [shellBash(), "-c", 'printf "%s\\n" "$2"', "--format", "json", ok] } } } as unknown as Cfg;
    const log = join(dir, "run.log");
    expect(parseResult(await runAgent("opencode", "", dir, cfg, log))).toEqual({ status: "done", summary: "ok" });

    const bad = lines([sample.error]);
    const badCfg = { clis: { opencode: { command: [shellBash(), "-c", 'printf "%s\\n" "$2"', "--format", "json", bad] } } } as unknown as Cfg;
    const out = await runAgent("opencode", "", dir, badCfg, join(dir, "bad.log"));
    expect(out).toContain("ERROR: provider.no-route: Model unavailable: nope/bad");
    expect(classify(out)).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("guest opencode command is standalone, archived, auto-approved JSON output", () => {
  expect(guestCommand("opencode")).toEqual(["opencode", "run", "--standalone", "--archived", "--auto", "--format", "json"]);
});

test("plan items still parse from todo tool input", () => {
  const plan: PlanItem[] = planOf({ todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] })!;
  expect(plan).toEqual([{ text: "a", state: "done" }, { text: "b", state: "active" }]);
});

test("gates become OpenCode deny rules: bare tools, patterns, other tools and MCP servers", () => {
  expect(opencodeDenies(["Bash(gh pr merge:*)", "Bash(git push * main)", "WebFetch", "Edit(/etc/**)", "mcp__github", "mcp__slack__post", "not a rule!"])).toEqual({
    shell: { "gh pr merge*": "deny", "git push * main": "deny" }, webfetch: "deny", edit: { "/etc/**": "deny" }, "github_*": "deny", slack_post: "deny",
  });
  // a bare Bash in the owner's list blocks the whole shell, whatever patterns came before or after it
  expect(opencodeDenies(["Bash(gh secret:*)", "Bash", "Bash(rm -rf /:*)"]).shell).toBe("deny");
  // only denies: an allow would lift the owner's own OpenCode rules
  expect(JSON.stringify(opencodeDenies(["Bash(x:*)", "Read"]))).not.toContain("allow");
});

test("opencodeEnv keeps the MCP servers and adds the gates; an approved decision relaxes approvable ones", () => {
  const mcp = { TOK: "s3cret", OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { gh: { type: "remote", url: "https://x" } } }) };
  const env = opencodeEnv({} as Cfg, false, mcp);
  expect(env.TOK).toBe("s3cret");
  const doc = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  expect(doc.mcp.gh.url).toBe("https://x");
  expect(doc.permission.shell["gh pr merge*"]).toBe("deny");
  expect(doc.permission.shell["gh secret*"]).toBe("deny");
  // on every agent too, including ones only this machine defines: an agent's own permission beats the top level
  expect(Object.keys(doc.agent)).toEqual([...OPENCODE_AGENTS]);
  expect(doc.agent.build.permission).toEqual(doc.permission);
  expect(Object.keys(JSON.parse(opencodeEnv({} as Cfg, false, {}, ["build", "reviewer"]).OPENCODE_CONFIG_CONTENT!).agent)).toEqual([...OPENCODE_AGENTS, "reviewer"]);
  const relaxed = JSON.parse(opencodeEnv({} as Cfg, true).OPENCODE_CONFIG_CONTENT!).permission.shell;
  expect(relaxed["gh pr merge*"]).toBeUndefined();
  expect(relaxed["gh secret*"]).toBe("deny");
  expect(opencodeEnv({ clis: { opencode: { command: ["my-opencode"] } } } as Cfg, false, {})).toEqual({});
});

test("guest opencode runs without project config, shell, web or MCP tools", () => {
  expect(guestEnv("claude")).toEqual({});
  const env = guestEnv("opencode");
  expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  const p = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;
  expect(p["*"]).toBe("deny");
  expect(p.edit).toBe("allow");
  expect(p.shell).toBeUndefined();
  expect(p.webfetch).toBeUndefined();
  const doc = JSON.parse(guestEnv("opencode", ["build", "mine"]).OPENCODE_CONFIG_CONTENT!);
  expect(doc.agent.mine.permission).toEqual(p);
  expect(doc.agent.general.permission["*"]).toBe("deny");
});

test("opencodeCredentials reads OpenCode v2's credential rows: newest write and signed-in providers, no secrets", async () => {
  const { opencodeCredentials } = await import("../src/accounts");
  const { Database } = await import("bun:sqlite");
  const db = join(mkdtempSync(join(tmpdir(), "noop-oc-cred-")), "opencode.db");
  const d = new Database(db);
  d.run("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)");
  for (const [id, integ, active, at] of [["a", "opencode", 1, 100], ["b", "anthropic", 1, 300], ["c", "opencode", 0, 200], ["d", "mcp_abc", 1, 400], ["e", "openai", 0, 50]] as const)
    d.run("INSERT INTO credential VALUES (?, ?, 'Default', 'sk-secret-value', ?, 0, ?)", [id, integ, active, at]);
  d.close();
  const c = opencodeCredentials(db);
  expect(c).toEqual({ stamp: 400, providers: ["anthropic", "opencode"] });
  expect(JSON.stringify(c)).not.toContain("secret");
  expect(opencodeCredentials("/nonexistent/opencode.db")).toEqual({ stamp: 0, providers: [] });
});

test("when OpenCode's agents cannot be listed, the run is pinned to build with no hand-off, the rules still on every built-in", async () => {
  const { opencodeAgents, opencodePermissionDoc } = await import("../src/opencode-output");
  expect(await opencodeAgents(tmpdir(), { PATH: "/nonexistent" })).toBeNull();
  const doc = opencodePermissionDoc({ shell: { "git push*": "deny" } }, null) as any;
  expect(doc.default_agent).toBe("build");
  expect(doc.permission).toEqual({ shell: { "git push*": "deny" }, subagent: "deny" });
  expect(Object.keys(doc.agent)).toEqual(OPENCODE_AGENTS);
  expect(doc.agent.build.permission.subagent).toBe("deny");
  const known = opencodePermissionDoc({ shell: "deny" }, [...OPENCODE_AGENTS, "mine"]) as any;
  expect(known.default_agent).toBeUndefined();
  expect(known.agent.mine.permission).toEqual({ shell: "deny" });
});

test("provider.no-route retries once on the same CLI and succeeds on the second attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-no-route-"));
  const counter = join(dir, "n");
  const errorLine = JSON.stringify(sample.error);
  const okLine = JSON.stringify({ ...sample.text, part: { ...sample.text.part, text: result } });
  const script = `const fs = require("node:fs");`
    + `const p = ${JSON.stringify(counter)};`
    + `const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;`
    + `fs.writeFileSync(p, String(n + 1));`
    + `if (n === 0) process.stdout.write(${JSON.stringify(errorLine + "\n")});`
    + `else process.stdout.write(${JSON.stringify(okLine + "\n")});`;
  const cfg = { clis: { opencode: { command: [process.execPath, "-e", script, "--format", "json"] }, route_retry_ms: 0 } } as unknown as Cfg;
  const log = join(dir, "run.log");
  try {
    const res = parseResult(await runAgent("opencode", "", dir, cfg, log));
    expect(res).toEqual({ status: "done", summary: "ok" });
    expect(Number(readFileSync(counter, "utf8"))).toBe(2);
    expect(readFileSync(log, "utf8")).toContain("[retried after transient provider routing error]");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("provider.no-route does not loop forever when the second attempt also fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-no-route-fail-"));
  const counter = join(dir, "n");
  const errorLine = JSON.stringify(sample.error);
  const script = `const fs = require("node:fs");`
    + `const p = ${JSON.stringify(counter)};`
    + `const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;`
    + `fs.writeFileSync(p, String(n + 1));`
    + `process.stdout.write(${JSON.stringify(errorLine + "\n")});`;
  const cfg = { clis: { opencode: { command: [process.execPath, "-e", script, "--format", "json"] }, route_retry_ms: 0 } } as unknown as Cfg;
  const log = join(dir, "run.log");
  try {
    const out = await runAgent("opencode", "", dir, cfg, log);
    expect(out).toContain("ERROR: provider.no-route: Model unavailable: nope/bad");
    expect(Number(readFileSync(counter, "utf8"))).toBe(2);
    expect(readFileSync(log, "utf8").split("[retried after transient provider routing error]").length - 1).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
