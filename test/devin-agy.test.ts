import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, failoverAccount, loginHint } from "../src/accounts";
import { agyDenies, agyEvent, agyInput, agyMessages, agySettings } from "../src/agy-output";
import { allowedClis, cliName, type Cfg } from "../src/core";
import { acpMessages, acpUpdate, parseArgs, permissionBlocked } from "../src/acp-run";
import { devinRunConfig } from "../src/devin-config";
import { agyGuestRefusal, guestRefusal } from "../src/devin-gate";
import { AGY_GUEST_SETTINGS, GUEST_CLIS, agyGuestAgent, guestCommand, holdAgentConfig } from "../src/guest";
import { acpMcpServers } from "../app/mcp-servers";
import { readAgy, readAgyConversations, readDevin } from "../src/sessions";
import { blockedBy, bashRulePattern, subcommands, wholeCommandRegex } from "../src/gate-match";
import { DEFAULT_GATES, claudeDisallowed, devinDenies } from "../src/gates";
import { acpRunIndex, AGY_NO_TOOLS, acpLaunch, agyPrintCommand, cliCommand, mcpLaunch, parseResult, runAgent, startModel } from "../src/runner";
import { shellBash } from "../src/shell";
import { selfCommand } from "../src/self";

const SRC = join(import.meta.dir, "..", "src");
const ACP_RUN = join(SRC, "acp-run.ts");
const result = '```json\n{"status":"done","summary":"ok"}\n```';
const jsRe = (re: string) => new RegExp(`^${re.replace(/^\(\?s\)/, "")}$`, "s"); // agy's RE2 regexes are anchored

test("gate rules become regexes over one subcommand", () => {
  expect(bashRulePattern("Bash(gh pr merge:*)")).toBe("gh pr merge.*");
  expect(bashRulePattern("Bash(git push * main)")).toBe("git push .* main");
  expect(bashRulePattern("Bash(rm -rf ~:*)")).toBe("rm -rf ~.*");
  expect(bashRulePattern("WebFetch")).toBeNull();
  expect(subcommands("cd x && FOO=1 git push origin main 2>&1 | tee log; echo ok")).toEqual(["cd x", "git push origin main", "tee log", "echo ok"]);
});

test("blockedBy checks every subcommand against the default gates, wildcards included", () => {
  const gates = claudeDisallowed({} as Cfg);
  expect(blockedBy("gh pr merge 12 --squash", gates)).toBe("Bash(gh pr merge:*)");
  expect(blockedBy("cd /w && git push origin main", gates)).toBe("Bash(git push * main)");
  expect(blockedBy("git -C repo push -u origin HEAD:main", gates)).not.toBeNull();
  expect(blockedBy("git push origin agent/fix-main", gates)).toBeNull();
  expect(blockedBy("git push origin main-docs", gates)).toBeNull();
  expect(blockedBy("echo hi && pkill -f node", gates)).toBe("Bash(pkill:*)");
  expect(blockedBy("gh pr view 12 && echo done", gates)).toBeNull();
});

test("agy deny regexes match a gated command anywhere in a compound line, anchored", () => {
  const push = jsRe(wholeCommandRegex("Bash(git push * main)")!);
  expect(push.test("git push origin main")).toBe(true);
  expect(push.test("cd /w && git push origin main")).toBe(true);
  expect(jsRe(wholeCommandRegex("Bash(git push * main *)")!).test("cd /w && git push origin main 2>&1 | tail")).toBe(true);
  expect(push.test("git push origin agent/fix-main")).toBe(false);
  const merge = jsRe(wholeCommandRegex("Bash(gh pr merge:*)")!);
  expect(merge.test("gh pr merge 1")).toBe(true);
  expect(merge.test("echo x; gh pr merge 1")).toBe(true);
  expect(merge.test("echo gh pr merge")).toBe(false);
  const denies = agyDenies([...DEFAULT_GATES, "mcp__github__merge_pull_request", "mcp__slack", "WebFetch"]);
  expect(denies.every((d) => d.startsWith("command(regex:(?s)") || d.startsWith("mcp("))).toBe(true);
  expect(denies).toContain("mcp(github/merge_pull_request)");
  expect(denies).toContain("mcp(slack/*)");
});

test("agy settings keep the user's own permission lists", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-agy-"));
  try {
    const f = join(dir, "settings.json");
    writeFileSync(f, JSON.stringify({ model: "m", permissions: { allow: ["command(ls)"], deny: ["command(regex:curl.*)"] } }));
    expect(agySettings(["command(regex:x)"], f)).toEqual({ permissions: { allow: ["command(ls)"], deny: ["command(regex:curl.*)", "command(regex:x)"] } });
    expect(agySettings(["d"], join(dir, "missing.json"))).toEqual({ permissions: { deny: ["d"] } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const agyLines = [
  { event: "init", init: { cwd: "/w", permission_mode: "always-proceed", tools: [] } },
  { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } } } },
  { event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "partial " } },
  { event: "result", result: { status: "SUCCESS", response: result, num_turns: 1 } },
];

test("agy stream-json input and output", () => {
  expect(JSON.parse(agyInput("hi"))).toEqual({ event: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  expect(agyEvent(agyLines[1])).toEqual({ tool: { name: "run_command", input: { CommandLine: "echo hi" } } });
  expect(agyEvent(agyLines[2])).toEqual({ text: "partial " });
  expect(agyEvent({ event: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED: quota" } }).error).toBe("RESOURCE_EXHAUSTED: quota");
  expect(agyMessages(agyLines.map((l) => JSON.stringify(l)).join("\n"))).toBe(result);
});

const denies = (deny: string[], command: string) => deny.some((d) => {
  const re = d.match(/^command\(regex:(.*)\)$/s)?.[1];
  return !!re && new RegExp(`^${re.replace("(?s)", "")}$`, "s").test(command);
});

test("agy tasks run over ACP in accept-edits mode with no allow rules and the gates as denies", () => {
  const cmd = cliCommand("agy", { clis: { agy: { model: "gemini-4-pro" } } } as Cfg, false, ["--gates", "/g.json", "--"]);
  const acp = selfCommand("acp-run");
  expect(cmd.slice(0, acp.length)).toEqual(acp);
  expect(cmd.slice(acp.length, acp.length + 5)).toEqual(["--mode", "accept-edits", "--gates", "/g.json", "--"]);
  expect(cmd.slice(acp.length + 5, acp.length + 8)).toEqual(["agy", "--model", "gemini-4-pro"]);
  expect(cmd.at(-1)).toBe("acp");
  expect(startModel("agy", cmd)).toBe("gemini-4-pro");
  const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  expect(settings.permissions.allow).toEqual([]);
  expect(denies(settings.permissions.deny, "gh pr merge 1")).toBe(true);
  // an approved decision relaxes the approvable gates but never the always-denied ones
  const relaxed = JSON.parse((cmd2 => cmd2[cmd2.indexOf("--settings") + 1]!)(cliCommand("agy", {} as Cfg, true)));
  expect(denies(relaxed.permissions.deny, "gh pr merge 1")).toBe(false);
  expect(denies(relaxed.permissions.deny, "gh repo delete o/r")).toBe(true);
  // medic and one-shot answers: headless stream-json; without rules no tool that needs a permission runs
  expect(agyPrintCommand(null, "m")).toEqual(["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--settings", JSON.stringify(AGY_NO_TOOLS), "--model", "m", "-p", ""]);
  expect(agyPrintCommand(["Bash(pkill:*)"])).toContain("--dangerously-skip-permissions");
});

test("runAgent wraps the prompt for agy and reads its result and error events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-agy-run-"));
  try {
    const ok = agyLines.map((l) => JSON.stringify(l)).join("\n");
    // the fake agy echoes its stdin into a file so the prompt line can be checked
    const script = `cat > "${dir}/stdin"; printf "%s\\n" "$3"`;
    const cfg = { clis: { agy: { command: [shellBash(), "-c", script, "--input-format", "--output-format", "stream-json", ok] } } } as unknown as Cfg;
    expect(parseResult(await runAgent("agy", "do it", dir, cfg, join(dir, "run.log")))).toEqual({ status: "done", summary: "ok" });
    expect(JSON.parse(readFileSync(join(dir, "stdin"), "utf8")).message.content[0].text).toBe("do it");

    const bad = JSON.stringify({ event: "result", result: { status: "ERROR", error: "quota exceeded for this model" } });
    const badCfg = { clis: { agy: { command: [shellBash(), "-c", `cat >/dev/null; printf "%s\\n" "$3"; echo "error: quota" >&2; exit 1`, "--input-format", "--output-format", "stream-json", bad] } } } as unknown as Cfg;
    const out = await runAgent("agy", "x", dir, badCfg, join(dir, "bad.log"));
    expect(out).toContain("ERROR: quota exceeded for this model");
    expect(classify(out)).toBe("quota");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ACP updates from Devin and Antigravity become Noop events", () => {
  expect(acpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual({ type: "text", text: "hi" });
  expect(acpUpdate({ sessionUpdate: "tool_call", title: "echo hi", kind: "execute", rawInput: { command: "echo hi" } })).toEqual({ type: "tool", name: "echo hi", input: { command: "echo hi" } });
  expect(acpUpdate({ sessionUpdate: "tool_call", name: "run_command", title: "Run", args: { CommandLine: "ls" } })).toEqual({ type: "tool", name: "run_command", input: { CommandLine: "ls" } });
  expect(acpUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "…" } })).toEqual({ type: "thought" });
  expect(acpUpdate({ sessionUpdate: "usage_update" })).toBeNull();
  expect(acpMessages('{"type":"text","text":"a"}\n{"type":"thought"}\n{"type":"text","text":"b"}')).toBe("ab");
  expect(parseArgs(["--mode", "bypass", "--mcp", "/m", "--gates", "/g", "--", "devin", "acp"])).toEqual({ mode: "bypass", mcp: "/m", gates: "/g", denyAll: false, cmd: ["devin", "acp"] });
  expect(parseArgs(["--deny-all", "--", "x"]).denyAll).toBe(true);
});

test("permission requests are answered against the gates: shell commands and MCP tools", () => {
  const gates = [...claudeDisallowed({} as Cfg), "mcp__github__merge_pull_request", "mcp__slack"];
  expect(permissionBlocked({ args: { CommandLine: "cd . && git push origin main" } }, gates)).toBe("Bash(git push * main)");
  expect(permissionBlocked({ rawInput: { command: "gh pr merge 3" } }, gates)).toBe("Bash(gh pr merge:*)");
  expect(permissionBlocked({ args: { CommandLine: "echo ok > ok.txt" } }, gates)).toBeNull();
  expect(permissionBlocked({ args: { ServerName: "github", ToolName: "merge_pull_request" } }, gates)).toBe("mcp__github__merge_pull_request");
  expect(permissionBlocked({ args: { ServerName: "slack", ToolName: "post" } }, gates)).toBe("mcp__slack");
  expect(permissionBlocked({ args: { ServerName: "github", ToolName: "get_issue" } }, gates)).toBeNull();
});

test("devin run configs: gates, guest and no-tools policies in a private copy of the user's config", () => {
  expect(devinDenies(["Bash(gh pr merge:*)", "Bash(git push * main)", "mcp__github__merge", "WebFetch"])).toEqual(["Exec(gh pr merge)", "mcp__github__merge"]);
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-"));
  try {
    const user = join(dir, "config.json");
    writeFileSync(user, JSON.stringify({ agent: { model: "swe-2-1-max" }, permissions: { deny: ["Exec(curl)"] }, hooks: { PreToolUse: [{ matcher: "read", hooks: [] }] } }));
    const args = devinRunConfig({ kind: "gates", rules: ["Bash(gh pr merge:*)"] }, join(dir, "run"), user);
    expect(args[0]).toBe("--config");
    expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
    expect(statSync(args[1]!).mode & 0o777).toBe(0o600);
    const doc = JSON.parse(readFileSync(args[1]!, "utf8"));
    expect(doc.agent.model).toBe("swe-2-1-max");
    expect(doc.permissions.deny).toEqual(["Exec(curl)", "Exec(gh pr merge)"]);
    expect(doc.hooks.PreToolUse).toHaveLength(2);
    expect(doc.hooks.PreToolUse[1].matcher).toBe("exec");
    expect(doc.hooks.PreToolUse[1].hooks[0].command).toContain("devin-gate gates");
    // a guest keeps none of the machine's hooks and checks every tool
    const guest = JSON.parse(readFileSync(devinRunConfig({ kind: "guest", root: "/w" }, join(dir, "guest"), user)[1]!, "utf8"));
    expect(guest.hooks.PreToolUse).toHaveLength(1);
    expect(guest.hooks.PreToolUse[0].matcher).toBe("*");
    expect(guest.hooks.PreToolUse[0].hooks[0].command).toEndWith("guest /w");

    const run = acpLaunch("devin", {} as Cfg);
    try {
      expect(run.args.slice(0, 1)).toEqual(["--gates"]);
      expect(run.args.slice(2, 4)).toEqual(["--", "--config"]);
      expect(acpRunIndex(cliCommand("devin", {} as Cfg, false, run.args))).toBe(selfCommand("acp-run").length - 1);
      expect(cliCommand("devin", {} as Cfg, false, run.args).slice(selfCommand("acp-run").length))
        .toEqual(["--mode", "bypass", "--gates", run.args[1]!, "--", "devin", "--config", run.args[4]!, "acp"]);
    } finally { rmSync(run.dir!, { recursive: true, force: true }); }
    const none = acpLaunch("devin", {} as Cfg, false, { kind: "none" });
    try { expect(none.args[0]).toBe("--deny-all"); } finally { rmSync(none.dir!, { recursive: true, force: true }); }
    expect(acpLaunch("devin", { clis: { devin: { command: ["x"] } } } as unknown as Cfg).args).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("shared MCP servers reach Devin and Antigravity as ACP servers in a private file", async () => {
  expect(acpMcpServers([
    { name: "gh", type: "stdio", command: "gh-mcp", args: ["--token", "${T}"], env: { TOKEN: "${T}" } },
    { name: "docs", type: "http", url: "https://d.example/mcp", headers: { Authorization: "Bearer ${T}" } },
  ], { T: "s3cret" })).toEqual([
    { name: "gh", command: "gh-mcp", args: ["--token", "s3cret"], env: [{ name: "TOKEN", value: "s3cret" }] },
    { type: "http", name: "docs", url: "https://d.example/mcp", headers: [{ name: "Authorization", value: "Bearer s3cret" }] },
  ]);
  const cfg = { mcp_servers: [{ name: "gh", type: "stdio", command: "gh-mcp", env: { TOKEN: "${NOOP_TEST_MCP_T}" } }] } as unknown as Cfg;
  const launch = await mcpLaunch("agy", cfg, { NOOP_TEST_MCP_T: "v" });
  try {
    expect(launch.args).toEqual(["--mcp", launch.file!]);
    expect(statSync(launch.file!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(launch.file!, "utf8"))[0].env).toEqual([{ name: "TOKEN", value: "v" }]);
  } finally { rmSync(launch.file!, { force: true }); }
});

test("devin guest policy: read and edit inside the task folder, never an agent config file", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-guest-policy-"));
  try {
    expect(guestRefusal("read", { file_path: join(root, "a.txt") }, root)).toBeNull();
    expect(guestRefusal("grep", { pattern: "x" }, root)).toBeNull();
    expect(guestRefusal("edit", { file_path: "src/new/a.ts" }, root)).toBeNull();
    expect(guestRefusal("write", { file_path: join(root, "notes.md") }, root)).toBeNull();
    expect(guestRefusal("read", { file_path: "/etc/hosts" }, root)).toContain("outside");
    expect(guestRefusal("write", { file_path: join(root, "..", "x") }, root)).toContain("outside");
    expect(guestRefusal("write", { file_path: join(root, ".devin", "config.json") }, root)).toContain("agent config");
    expect(guestRefusal("edit", { file_path: join(root, ".claude", "settings.json") }, root)).toContain("agent config");
    for (const t of ["exec", "webfetch", "web_search", "mcp__gh__x"]) expect(guestRefusal(t, {}, root)).toContain("not allowed");
    expect(GUEST_CLIS).toEqual(["claude", "codex", "opencode", "devin", "agy"]);
    expect(guestCommand("devin", ["--config", "/c"]).slice(-8)).toEqual(["--mode", "bypass", "--deny-all", "--", "devin", "--config", "/c", "acp"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a devin guest moves the clone's agent config out for the run and back before the diff", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-guest-hold-"));
  try {
    const cwd = join(dir, "repo");
    mkdirSync(join(cwd, ".devin"), { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });
    writeFileSync(join(cwd, ".devin", "config.json"), "{}");
    writeFileSync(join(cwd, ".mcp.json"), "{}");
    writeFileSync(join(cwd, "a.txt"), "a");
    const held = holdAgentConfig(cwd, join(dir, "held"));
    expect(existsSync(join(cwd, ".devin"))).toBe(false);
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
    expect(existsSync(join(cwd, ".git"))).toBe(true);
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
    held.restore();
    expect(readFileSync(join(cwd, ".devin", "config.json"), "utf8")).toBe("{}");
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("devin gate hook: gates, guest and no-tools policies", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-hook2-"));
  try {
    const run = (args: string[], tool: string, input: unknown) => Bun.spawnSync([process.execPath, join(SRC, "devin-gate.ts"), ...args], {
      stdin: new Blob([JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input })]), stdout: "pipe", stderr: "pipe",
    }).exitCode;
    expect(run(["guest", dir], "write", { file_path: join(dir, "a.md") })).toBe(0);
    expect(run(["guest", dir], "exec", { command: "echo hi" })).toBe(2);
    expect(run(["guest", dir], "webfetch", { url: "https://example.com" })).toBe(2);
    expect(run(["none"], "read", { file_path: join(dir, "a.md") })).toBe(2);
    expect(run(["bogus"], "read", {})).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("learn reads Devin's sessions database and Antigravity's prompt history", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-learn-dv-"));
  try {
    const db = join(dir, "sessions.db");
    const d = new Database(db);
    d.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, last_activity_at INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0)");
    d.run("CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL)");
    const old = Math.floor(Date.now() / 1000) - 3600;
    const msg = (role: string, content: string, typed?: boolean) => JSON.stringify({ role, content, metadata: { is_user_input: typed ?? null } });
    d.run("INSERT INTO sessions VALUES ('s1', '/Users/x/code/proj', ?, 0), ('s2', '/w', ?, 0), ('s3', '/w', ?, 1), ('s4', '/w', ?, 0), ('live', '/w', ?, 0)", [old, old, old, old, Math.floor(Date.now() / 1000)]);
    const add = (s: string, m: string, at = old) => d.run("INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES (?, ?, ?)", [s, m, at]);
    add("s1", msg("system", "rules")); add("s1", msg("user", "fix the flaky login test please", true)); add("s1", msg("assistant", "Done, it was a race."));
    add("s1", msg("user", "tool output", null as any)); add("s1", msg("user", "no, don't skip the test, find the race", true));
    add("s2", msg("user", "You are **maintainer**, a permanent member of the fleet", true)); add("s2", msg("user", "later text", true));
    add("s4", msg("user", "You are Noop: the front of the owner's AI agent team, answering in the team chat channel\n\nthe owner's first chat words", true));
    add("s3", msg("user", "hidden session words", true)); add("live", msg("user", "still typing", true));
    d.close();
    const got = readDevin(db, () => 0);
    expect(got.map((s) => s.id).sort()).toEqual(["s1", "s2", "s4"]);
    const s1 = got.find((s) => s.id === "s1")!;
    expect(s1.turns.map((t) => t.text)).toEqual(["fix the flaky login test please", "no, don't skip the test, find the race"]);
    expect(s1.turns[1]!.prev).toBe("Done, it was a race.");
    expect(s1.turns[0]!.project).toBe("proj");
    expect(s1.turns[0]!.tool).toBe("devin");
    expect(got.find((s) => s.id === "s2")!.turns).toEqual([]); // a Noop task run
    expect(got.find((s) => s.id === "s4")!.turns).toEqual([]); // a Noop chat-brain run
    expect(readDevin(db, () => old).every((s) => !s.turns.length)).toBe(true);
    expect(readDevin(join(dir, "missing.db"), () => 0)).toEqual([]);

    const hist = join(dir, "history.jsonl");
    writeFileSync(hist, [
      { display: "make the sidebar collapsible", timestamp: 1000, workspace: "/Users/x/code/app", conversationId: "c" },
      { display: "/model", timestamp: 2000, workspace: "/w", type: "slash_command" },
      { display: "no, keep the old icons", timestamp: 3000, workspace: "/Users/x/code/app" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect(readAgy(hist, 0, (id) => (id === "c" ? "collected" : "missing")).turns.map((t) => t.text)).toEqual(["no, keep the old icons"]); // its conversation file has it
    // a live conversation holds the cursor before its prompt until it is collected or gone
    const held = readAgy(hist, 0, (id) => (id === "c" ? "pending" : "missing"));
    expect(held).toEqual({ turns: [], last: 0 });
    expect(readAgy(hist, held.last, () => "missing").turns.map((t) => t.text)).toEqual(["make the sidebar collapsible", "no, keep the old icons"]);
    const a = readAgy(hist, 0);
    expect(a.turns.map((t) => [t.text, t.project, t.tool])).toEqual([["make the sidebar collapsible", "app", "agy"], ["no, keep the old icons", "app", "agy"]]);
    expect(a.last).toBe(3000);
    expect(readAgy(hist, 3000).turns).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("devin gate hook blocks a gated subcommand with exit 2 and lets others run", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-hook-"));
  try {
    const rules = join(dir, "gates.json");
    writeFileSync(rules, JSON.stringify(DEFAULT_GATES));
    const hook = (command: string, file = rules) => Bun.spawnSync([process.execPath, join(SRC, "devin-gate.ts"), "gates", file], {
      stdin: new Blob([JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "exec", tool_input: { command } })]), stdout: "pipe", stderr: "pipe",
    });
    const blocked = hook("cd /w && git push -u origin main");
    expect(blocked.exitCode).toBe(2);
    expect(blocked.stderr.toString()).toContain("Noop gate");
    expect(hook("git push -u origin agent/x").exitCode).toBe(0);
    expect(hook("echo hi", join(dir, "missing.json")).exitCode).toBe(2); // no gate list: fail closed
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runAgent drives the devin ACP adapter against a fake ACP server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-run-"));
  try {
    const server = join(dir, "fake-acp.ts");
    writeFileSync(server, `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const dec = new TextDecoder(); let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true }); const lines = buf.split("\\n"); buf = lines.pop();
  for (const l of lines) {
    const m = JSON.parse(l);
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
    else if (m.method === "session/set_mode") out({ jsonrpc: "2.0", id: m.id, result: m.params.modeId === "bypass" ? {} : null });
    else if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text;
      const update = (u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "echo hi", kind: "execute", rawInput: { command: "echo hi" } });
      update({ sessionUpdate: "plan", entries: [{ content: "step one", status: "in_progress", priority: "high" }] });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text === "fail" ? "" : ${JSON.stringify(result.slice(0, 10))} } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text === "fail" ? "" : ${JSON.stringify(result.slice(10))} } });
      out(text === "fail" ? { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Not authenticated: run devin auth login" } } : { jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
}`);
    const cfg = { clis: { devin: { command: [process.execPath, join(SRC, "acp-run.ts"), "--mode", "bypass", "--", process.execPath, server] } } } as unknown as Cfg;
    expect(parseResult(await runAgent("devin", "go", dir, cfg, join(dir, "run.log")))).toEqual({ status: "done", summary: "ok" });
    const out = await runAgent("devin", "fail", dir, cfg, join(dir, "bad.log"));
    expect(out).toContain("ERROR: Not authenticated: run devin auth login");
    expect(classify(out)).toBe("auth");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Devin and Antigravity are agent CLIs with names, login hints and failover", () => {
  expect(cliName("devin")).toBe("Devin");
  expect(cliName("agy")).toBe("Antigravity");
  expect(loginHint("devin")).toBe("devin auth login");
  expect(loginHint("agy")).toBe("agy login");
  expect(allowedClis({}, {} as Cfg)).toEqual(["claude", "codex", "agy", "opencode", "devin"]);
  expect(allowedClis({ cli_hint: "agy" }, {} as Cfg)).toEqual(["agy"]);
  const claude = { cli: "claude", name: "default", default: true, dir: "" } as any;
  expect(failoverAccount({} as Cfg, claude, ["claude"], (c) => c === "claude" || c === "devin")?.cli).toBe("devin");
  // with every CLI installed, spent Claude and Codex go to Antigravity before OpenCode and Devin
  expect(failoverAccount({} as Cfg, claude, ["claude"], () => true, (c) => c !== "codex")?.cli).toBe("agy");
  expect(existsSync(join(SRC, "devin-gate.ts"))).toBe(true);
});

test("the ACP adapter rejects a gated permission request and allows the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-acp-perm-"));
  try {
    const server = join(dir, "fake-acp.ts");
    writeFileSync(server, `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const dec = new TextDecoder(); let buf = ""; const asked = new Map(); let promptId = 0, mcp = [];
const options = [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }];
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true }); const lines = buf.split("\\n"); buf = lines.pop();
  for (const l of lines) {
    const m = JSON.parse(l);
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") { mcp = m.params.mcpServers; out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } }); }
    else if (m.method === "session/set_mode") out({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/prompt" && promptId) {
      // the adapter's note about the refusal: answer it, then end
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: m.params.prompt[0].text.includes("git push") ? "|noted" : "|?" } } } });
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    } else if (m.method === "session/prompt") {
      promptId = m.id;
      out({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s1", options, toolCall: { name: "run_command", args: { CommandLine: "cd . && git push origin main" } } } });
      out({ jsonrpc: "2.0", id: 901, method: "session/request_permission", params: { sessionId: "s1", options, toolCall: { name: "run_command", args: { CommandLine: "echo ok" } } } });
    } else if (m.id === 900 || m.id === 901) {
      asked.set(m.id, m.result.outcome.optionId);
      if (asked.size === 2) {
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ push: asked.get(900), echo: asked.get(901), mcp: mcp.map((s) => s.name) }) } } } });
        out({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
    }
  }
}`);
    writeFileSync(join(dir, "gates.json"), JSON.stringify(claudeDisallowed({} as Cfg)));
    writeFileSync(join(dir, "mcp.json"), JSON.stringify([{ name: "gh", command: "x", args: [], env: [] }]));
    const p = Bun.spawn([process.execPath, join(SRC, "acp-run.ts"), "--mode", "accept-edits", "--gates", join(dir, "gates.json"), "--mcp", join(dir, "mcp.json"), "--", process.execPath, server],
      { cwd: dir, stdin: new Blob(["go"]), stdout: "pipe", stderr: "pipe" });
    const raw = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    const [first, note] = acpMessages(raw).split("|");
    expect(JSON.parse(first!)).toEqual({ push: "no", echo: "yes", mcp: ["gh"] });
    expect(note).toBe("noted"); // the refusal went back to the agent as the next prompt
    expect(raw).toContain("blocked by Noop gate Bash(git push * main)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("agy guest: a noop-guest agent with file tools only, under a hook that keeps paths in the folder", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-agy-guest-"));
  try {
    expect(agyGuestRefusal({ name: "read_file", args: { Path: join(root, "a.txt") } }, root)).toBeNull();
    expect(agyGuestRefusal({ name: "write_file", args: { Path: join(root, "n.md"), Content: "x" } }, root)).toBeNull();
    expect(agyGuestRefusal({ name: "edit_file", args: { Path: join(root, "a.txt") } }, root)).toBeNull();
    expect(agyGuestRefusal({ name: "read_file", args: { Path: "/etc/hosts" } }, root)).toContain("outside");
    expect(agyGuestRefusal({ name: "write_file", args: { Path: join(root, ".agents", "hooks.json") } }, root)).toContain("agent config");
    for (const name of ["search_web", "run_command", "read_url_content", "call_mcp_tool", "open_browser_url", ""])
      expect(agyGuestRefusal({ name, args: {} }, root)).toContain("not allowed");
    agyGuestAgent(root, "/bin/bun", "/src/devin-gate.ts");
    const md = readFileSync(join(root, ".agents", "agents", "noop-guest", "agent.md"), "utf8");
    expect(md).toContain("excludeDefaultComponents: true");
    expect(md).toContain("hooks: [hooks.json]");
    expect(md).not.toContain("search_web");
    expect(md).not.toContain("run_command");
    const hooks = JSON.parse(readFileSync(join(root, ".agents", "agents", "noop-guest", "hooks.json"), "utf8"));
    expect(hooks["noop-guest-policy"].PreToolUse[0].matcher).toBe(".*");
    expect(hooks["noop-guest-policy"].PreToolUse[0].hooks[0].command).toBe(`/bin/bun /src/devin-gate.ts agy-guest ${root}`);
    const cmd = guestCommand("agy");
    expect(cmd.slice(0, 3)).toEqual(["agy", "--agent", "noop-guest"]);
    expect(JSON.parse(cmd[cmd.indexOf("--settings") + 1]!)).toEqual(AGY_GUEST_SETTINGS);
    // the hook process: a deny decision on stdout with exit 0, and a deny for input it cannot read
    const hook = (input: string) => Bun.spawnSync([process.execPath, join(SRC, "devin-gate.ts"), "agy-guest", root], { stdin: new Blob([input]), stdout: "pipe" });
    const allowed = hook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: join(root, "a.txt") } } }));
    expect([allowed.exitCode, allowed.stdout.toString()]).toEqual([0, "{}"]);
    const denied = hook(JSON.stringify({ toolCall: { name: "search_web", args: { query: "x" } } }));
    expect(denied.exitCode).toBe(0);
    expect(JSON.parse(denied.stdout.toString()).decision).toBe("deny");
    expect(JSON.parse(hook("not json").stdout.toString()).decision).toBe("deny");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Minimal protobuf writer for Antigravity's conversation steps (field numbers as the 1.6 CLI writes them).
const pbVar = (n: number) => { const o: number[] = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
const pbLen = (f: number, v: number[] | string) => { const b = typeof v === "string" ? [...new TextEncoder().encode(v)] : v; return [...pbVar(f * 8 + 2), ...pbVar(b.length), ...b]; };
const pbNum = (f: number, n: number) => [...pbVar(f * 8), ...pbVar(n)];
const agyUser = (text: string, secs: number, ws = "file:///Users/x/code/my%20app") =>
  [...pbNum(1, 14), ...pbLen(5, pbLen(1, pbNum(1, secs))), ...pbLen(19, [...pbLen(2, text), ...pbLen(12, pbLen(12, ws))])];
const agyReply = (text: string) => [...pbNum(1, 15), ...pbLen(20, [...pbLen(3, "thinking"), ...pbLen(1, text)])];

test("learn reads Antigravity conversations: the owner's prompts with the reply before each, not Noop's or subagents'", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-agy-conv-"));
  try {
    const conv = join(dir, "conversations");
    mkdirSync(conv);
    const write = (id: string, steps: [number, number[]][]) => {
      const d = new Database(join(conv, `${id}.db`));
      d.run("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob)");
      steps.forEach(([t, p], i) => d.run("INSERT INTO steps VALUES (?, ?, ?)", [i, t, new Uint8Array(p)]));
      d.close();
    };
    write("own", [[14, agyUser("make the sidebar collapsible", 1000)], [15, agyReply("Done, it collapses now.")], [132, [8, 132]], [14, agyUser("no, keep the old icons", 2000)], [14, [1, 2, 3]]]);
    write("fleet", [[14, agyUser("You are running on a shared test machine as a low-trust guest worker. Task T-1", 1000)], [14, agyUser("also this", 1100)]]);
    write("child", [[14, agyUser("search the repo for the icon set", 1000)]]);
    const s = new Database(join(dir, "conversation_summaries.db"));
    s.run("CREATE TABLE conversation_summaries (conversation_id text, parent_conversation_id text)");
    s.run("INSERT INTO conversation_summaries VALUES ('own', ''), ('child', 'own')");
    s.close();
    const now = Date.now() + 3600_000;
    const got = readAgyConversations(conv, () => 0, now);
    expect(got.map((c) => c.id).sort()).toEqual(["fleet", "own"]);
    const own = got.find((c) => c.id === "own")!;
    expect(own.turns.map((t) => [t.text, t.prev ?? "", t.project, t.tool, t.ts])).toEqual([
      ["make the sidebar collapsible", "", "my app", "agy", new Date(1000_000).toISOString()],
      ["no, keep the old icons", "Done, it collapses now.", "my app", "agy", new Date(2000_000).toISOString()],
    ]);
    expect(got.find((c) => c.id === "fleet")!.turns).toEqual([]);
    expect(readAgyConversations(conv, () => 1500_000, now).find((c) => c.id === "own")!.turns.map((t) => t.text)).toEqual(["no, keep the old icons"]);
    expect(readAgyConversations(conv, (id) => got.find((c) => c.id === id)!.updated, now)).toEqual([]);
    expect(readAgyConversations(conv, () => 0)).toEqual([]); // just written: still live
    expect(readAgyConversations(join(dir, "missing"), () => 0)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("gates see through quotes and only take a separate word as a redirect's fd number", () => {
  const rules = DEFAULT_GATES;
  const res = rules.flatMap((r) => { const w = wholeCommandRegex(r); return w ? [new RegExp(`^${w.replace("(?s)", "")}$`, "s")] : []; });
  const cases: [string, boolean][] = [
    ["git push origin 'main'", true], ['git push origin "main"', true], ["git push origin ma\\in", true],
    ["cd x && git push origin 'main' 2>&1", true], ["git push origin main 2>/dev/null", true],
    ["git push origin main2>/dev/null", false], ["git push origin main2>&1", false], ["git push origin 'main-docs'", false],
  ];
  for (const [c, want] of cases) {
    expect([c, !!blockedBy(c, rules)]).toEqual([c, want]);
    expect([c, res.some((re) => re.test(c))]).toEqual([c, want]);
  }
});

test("one-shot output keeps Antigravity's and Devin's structured errors", () => {
  const quota = JSON.stringify({ event: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED: quota" } });
  expect(agyMessages(quota)).toBe("ERROR: RESOURCE_EXHAUSTED: quota");
  expect(classify(agyMessages(quota))).toBe("quota");
  expect(acpMessages('{"type":"text","text":"half"}\n{"type":"error","message":"Please log in to use Devin"}')).toBe("half\n\nERROR: Please log in to use Devin");
});

test("Devin sessions still in the WAL are read, not taken as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-wal-"));
  try {
    const f = join(dir, "sessions.db"), w = new Database(f);
    w.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    w.exec("CREATE TABLE sessions (id TEXT, working_directory TEXT, last_activity_at INTEGER, hidden INTEGER); CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT, created_at INTEGER)");
    w.run("INSERT INTO sessions VALUES ('s1', '/w', 1000, 0)");
    w.run("INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES ('s1', ?, 900)", [JSON.stringify({ role: "user", content: "use tabs please", metadata: { is_user_input: true } })]);
    const got = readDevin(f, () => 0, 2_000_000);
    w.close();
    expect(got.map((s) => s.id)).toEqual(["s1"]);
    expect(got[0]!.turns.length).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
