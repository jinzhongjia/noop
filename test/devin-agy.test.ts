import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, failoverAccount, loginHint } from "../src/accounts";
import { agyDenies, agyEvent, agyInput, agyMessages, agySettings } from "../src/agy-output";
import { allowedClis, cliName, type Cfg } from "../src/core";
import { devinMessages, devinUpdate } from "../src/devin-acp";
import { blockedBy, bashRulePattern, subcommands, wholeCommandRegex } from "../src/gate-match";
import { DEFAULT_GATES, claudeDisallowed, devinDenies } from "../src/gates";
import { cliCommand, devinLaunch, parseResult, runAgent, startModel } from "../src/runner";
import { shellBash } from "../src/shell";

const SRC = join(import.meta.dir, "..", "src");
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

test("agy command: stream-json both ways, gates in --settings, -p last", () => {
  const cmd = cliCommand("agy", { clis: { agy: { model: "gemini-4-pro" } } } as Cfg);
  expect(cmd.slice(0, 6)).toEqual(["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions"]);
  expect(cmd.slice(-2)).toEqual(["-p", ""]);
  expect(startModel("agy", cmd)).toBe("gemini-4-pro");
  const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  expect(settings.permissions.deny.some((d: string) => d.includes("gh pr merge"))).toBe(true);
  // an approved decision relaxes the approvable gates but never the always-denied ones
  const relaxed = JSON.parse(cliCommand("agy", {} as Cfg, true).at(-3)!);
  expect(relaxed.permissions.deny.some((d: string) => d.includes("gh pr merge"))).toBe(false);
  expect(relaxed.permissions.deny.some((d: string) => d.includes("gh repo delete"))).toBe(true);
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

test("devin ACP updates become Noop events", () => {
  expect(devinUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual({ type: "text", text: "hi" });
  expect(devinUpdate({ sessionUpdate: "tool_call", title: "echo hi", kind: "execute", rawInput: { command: "echo hi" } })).toEqual({ type: "tool", name: "echo hi", input: { command: "echo hi" } });
  expect(devinUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "…" } })).toEqual({ type: "thought" });
  expect(devinUpdate({ sessionUpdate: "usage_update" })).toBeNull();
  expect(devinMessages('{"type":"text","text":"a"}\n{"type":"thought"}\n{"type":"text","text":"b"}')).toBe("ab");
});

test("devin gates: Exec prefixes plus a PreToolUse hook in a private copy of the user's config", () => {
  expect(devinDenies(["Bash(gh pr merge:*)", "Bash(git push * main)", "mcp__github__merge", "WebFetch"])).toEqual(["Exec(gh pr merge)", "mcp__github__merge"]);
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-"));
  try {
    const user = join(dir, "config.json");
    writeFileSync(user, JSON.stringify({ agent: { model: "swe-2-1-max" }, permissions: { deny: ["Exec(curl)"] }, hooks: { PreToolUse: [{ matcher: "read", hooks: [] }] } }));
    const run = devinLaunch({} as Cfg, false, user);
    try {
      expect(run.args[0]).toBe("--config");
      const file = run.args[1]!;
      expect(statSync(run.dir!).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const doc = JSON.parse(readFileSync(file, "utf8"));
      expect(doc.agent.model).toBe("swe-2-1-max");
      expect(doc.permissions.deny).toContain("Exec(curl)");
      expect(doc.permissions.deny).toContain("Exec(gh pr merge)");
      expect(doc.hooks.PreToolUse).toHaveLength(2);
      expect(doc.hooks.PreToolUse[1].matcher).toBe("exec");
      expect(doc.hooks.PreToolUse[1].hooks[0].command).toContain("devin-gate.ts");
      expect(cliCommand("devin", {} as Cfg, false, run.args).slice(2)).toEqual(["devin", "--config", file, "acp"]);
    } finally { rmSync(run.dir!, { recursive: true, force: true }); }
    expect(devinLaunch({ clis: { devin: { command: ["x"] } } } as unknown as Cfg).args).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("devin gate hook blocks a gated subcommand with exit 2 and lets others run", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-devin-hook-"));
  try {
    const rules = join(dir, "gates.json");
    writeFileSync(rules, JSON.stringify(DEFAULT_GATES));
    const hook = (command: string, file = rules) => Bun.spawnSync([process.execPath, join(SRC, "devin-gate.ts"), file], {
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
    const cfg = { clis: { devin: { command: [process.execPath, join(SRC, "devin-acp.ts"), process.execPath, server] } } } as unknown as Cfg;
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
