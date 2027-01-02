// Builds the prompt for an agent, runs Claude Code / Codex / OpenCode / Devin / Antigravity headless, parses the structured result.
import { leaseHeld, registerAgent, unregisterAgent } from "./bench";
import { prioritized } from "./priority";
import { scoped } from "./scope";
import { usesTaskTmp } from "./tasktmp";
import { accountSpent, quietLimitMinutes, stallCheck, suspendedMs } from "./stall";
import { FLAGS_PER_DAY } from "./briefing";
import type { WaitReason } from "./waits";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { codexMessage, codexTurnError } from "./codex-output";
import { opencodeAgents, opencodeMessage, opencodeMessages, opencodePermissionDoc, opencodeStep, opencodeTurnError } from "./opencode-output";
import { agyDenies, agyEvent, agyInput, agyMessages, agyModel, agySettings } from "./agy-output";
import { acpMessages } from "./acp-run";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type Cfg, type PlanItem, AGENT_CLIS, HOME_DIR, L, P, ROOT, agentActivity, agentName, atFollowupLimit, configuredWorkDirs, executionModel, hostAllowsCli, precedents, readPolicies, readMemory, readIf, roleChain, stripHubEnv, unshim, readTail, recentJournal, taskJournal, signature, which,
  promptStdin,
} from "./core";
import { spawnBounded } from "./spawn";
import { redact } from "./redact";
import { approvalPrompt, claudeDisallowed, opencodeDenies } from "./gates";
import { devinRunConfig, devinUserConfig, type DevinPolicy } from "./devin-config";
import { selfCommand } from "./self";
import { beginRunSnapshot } from "./snapshot";
import { mergePrompt } from "./merge";
import { channelPrompt } from "./channels";
import { acpMcpServers, claudeMcpConfig, codexMcpLaunch, mcpServers, opencodeMcpLaunch, usableMcp, withOAuth } from "../app/mcp-servers";
import { type Account, accountEnv, classify, networkBlocked, recordObservedQuota } from "./accounts";
import { runFallbackChain } from "./fallback-runner";
import { parseClaudeRateLimitEvent } from "./quota";
import { sharedSecrets } from "./secrets";
import { slackDir } from "./slack";
import { discordDir } from "./discord";
import { TASK_BRIEF } from "../app/genui/prompt";
import type { OpenCodeEndpoint } from "./chat-opencode";
import { type Result, buildPrompt, codexSkillNames, deadlinePrompt, runLimits, unmentionSkills } from "./prompt";
import { hasResultBlock, isCliFailure, parseResult } from "./result-parse";
export * from "./prompt";
export * from "./result-parse";

export function codexWritableDirs(home = homedir(), workDirs: string[] = [], root = ROOT): string[] {
  const configured = workDirs.map((d) => d.replace(/^~/, home));
  // created here: a machine that never listened has neither, and a sandboxed run cannot create them itself
  for (const d of [slackDir(), discordDir()]) try { mkdirSync(d, { recursive: true }); } catch {}
  const dirs = [join(home, "work"), join(home, ".noop", "work"), join(home, ".agent-hub", "work"), root, join(root, "..", "feed"), join(home, ".cargo"),
    slackDir(), discordDir(), // `noop slack|discord reply` records what it sent there
    ...configured];
  const real = dirs.filter((d) => existsSync(d)).map((d) => realpathSync(d));
  return [...new Set(real)];
}

/** The owner's shared MCP servers (Settings → MCP) this machine can run: enabled, with every variable they name set
 *  (by the team's shared keys or this machine's environment). */
export function sharedMcp(cfg: Cfg, env: Record<string, string | undefined> = process.env) {
  return usableMcp(withOAuth(mcpServers((cfg as { mcp_servers?: unknown }).mcp_servers), env), env).use;
}

/** `mcpArgs`: the MCP flags of this run (see `mcpLaunch`); none when left out (status views, model lookups). */
export type CliCommandOpts = { systemPromptFile?: string; resumeSessionId?: string; model?: string };
/** CLIs whose native session can be resumed on a later run (same machine, cwd, model and CLI). */
export const supportsResume = (cli: string): boolean => cli === "claude" || cli === "opencode" || cli === "codex";

export function cliCommand(cli: string, cfg: Cfg, gateOverride = false, mcpArgs: string[] = [], opts: CliCommandOpts | string = {}): string[] {
  const o: CliCommandOpts = typeof opts === "string" ? { systemPromptFile: opts } : opts;
  const c = cfg.clis?.[cli] ?? {};
  if (Array.isArray(c.command)) return c.command;
  const model = o.model !== undefined ? o.model : executionModel(cfg, cli);
  const resume = supportsResume(cli) && o.resumeSessionId ? o.resumeSessionId : "";
  if (cli === "claude") {
    const cmd = ["claude", "-p", ...(resume ? ["--resume", resume] : []), "--output-format", "stream-json", "--verbose", "--permission-mode", c.permission_mode ?? "bypassPermissions"];
    if (model) cmd.push("--model", model);
    // the agent signature is the only attribution; drop Claude Code's own "Generated with" / co-author lines
    cmd.push("--settings", JSON.stringify({ attribution: { commit: "", pr: "" }, includeCoAuthoredBy: false }));
    if (!resume && o.systemPromptFile) cmd.push("--append-system-prompt-file", o.systemPromptFile);
    const deny = claudeDisallowed(cfg, gateOverride);
    if (deny.length) cmd.push("--disallowedTools", ...deny);
    cmd.push(...mcpArgs);
    return cmd;
  }
  if (cli === "codex") {
    if (resume) {
      // `codex exec resume` inherits sandbox/approval/add-dir from the saved thread and rejects unknown flags
      const cmd = ["codex", "exec", "resume", "--json", "--skip-git-repo-check", "-c", 'approval_policy="never"', "-c", "sandbox_workspace_write.network_access=true"];
      if (model) cmd.push("-m", model);
      cmd.push(...mcpArgs, resume, "-");
      return cmd;
    }
    // non-interactive: workspace-write sandbox with network, never ask for approval
    const cmd = ["codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write",
      "-c", 'approval_policy="never"', "-c", "sandbox_workspace_write.network_access=true"];
    for (const dir of codexWritableDirs(homedir(), [...configuredWorkDirs(cfg), ...(cfg.resources?.workspace_dir ? [cfg.resources.workspace_dir] : [])])) cmd.push("--add-dir", dir);
    if (model) cmd.push("-m", model);
    cmd.push(...mcpArgs);
    return [...cmd, "-"];
  }
  if (cli === "opencode") {
    // --standalone: private server (not the user's shared one); --archived keeps scripted sessions out of their lists;
    // --auto approves permissions not explicitly denied (required headless). The prompt arrives on stdin.
    const cmd = ["opencode", "run", "--standalone", "--archived", "--auto", "--format", "json"];
    if (resume) cmd.push("--session", resume);
    if (model) cmd.push("-m", model);
    cmd.push(...mcpArgs);
    return cmd;
  }
  if (cli === "devin" || cli === "agy") {
    // over ACP through src/acp-run.ts: `devin -p` prints nothing until it ends, and ACP is where both take MCP servers.
    // `mcpArgs` here: the adapter's flags (--mcp, --gates from acpLaunch), then `--`, then the CLI's global flags
    // (Devin's run --config). Devin runs in bypass mode under its config's hook; Antigravity asks before every
    // command and MCP call, and the adapter answers each against the gates.
    const dash = mcpArgs.indexOf("--");
    const pre = dash < 0 ? mcpArgs : mcpArgs.slice(0, dash), post = dash < 0 ? [] : mcpArgs.slice(dash + 1);
    const modelFlag = model ? ["--model", model] : [];
    const bin = cli === "devin" ? ["devin", ...post, "acp", ...modelFlag]
      : ["agy", ...modelFlag, "--settings", JSON.stringify(agyAcpSettings(claudeDisallowed(cfg, gateOverride))), ...post, "acp"];
    return selfCommand("acp-run", "--mode", cli === "devin" ? "bypass" : "accept-edits", ...pre, "--", ...bin);
  }
  throw new Error(`unknown cli ${cli}`);
}


/** Codex loads every installed skill a `$name` token names, anywhere in its prompt and backticks or not
 *  (codex-rs/skills/src/mentions.rs). Hub text goes into every run, so one note quoting `$some-skill` would load that
 *  skill into every Codex task: drop the `$` before installed skill names there. Other `$` tokens (shell variables) stay. */
function stripJsonc(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '"') {
      out += c;
      for (i++; i < raw.length; i++) {
        const s = raw[i]!;
        out += s;
        if (s === "\\" && i + 1 < raw.length) out += raw[++i]!;
        else if (s === '"') break;
      }
    } else if (c === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  const noComments = out;
  out = "";
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i]!;
    if (c === '"') {
      out += c;
      for (i++; i < noComments.length; i++) {
        const s = noComments[i]!;
        out += s;
        if (s === "\\" && i + 1 < noComments.length) out += noComments[++i]!;
        else if (s === '"') break;
      }
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** The model a CLI is started with: an explicit `--model`/`-m`, else Codex's or OpenCode's own config default. */
export function startModel(cli: string, cmd: string[], codexHome?: string, opencodeDir?: string): string | undefined {
  const i = cmd.findIndex((c) => c === "--model" || c === "-m");
  if (i >= 0 && cmd[i + 1]) return cmd[i + 1];
  if (cli === "codex") {
    const home = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
    return readIf(join(home, "config.toml"), 100000).match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
  }
  if (cli === "opencode") {
    // the third argument doubles as the config dir for a caller that has one (like codexHome for Codex)
    const dir = opencodeDir ?? codexHome ?? process.env.OPENCODE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
    let model: string | undefined;
    for (const name of ["opencode.json", "opencode.jsonc"]) { // jsonc is loaded after json and overrides it
      try {
        const m = JSON.parse(stripJsonc(readFileSync(join(dir, name), "utf8")))?.model;
        if (typeof m === "string" && m.trim()) model = m.trim();
      } catch {}
    }
    return model;
  }
  if (cli === "devin") {
    const m = devinUserConfig()?.agent?.model;
    return typeof m === "string" && m.trim() ? m.trim() : undefined;
  }
  if (cli === "agy") return agyModel();
  return undefined;
}

/** The index of the ACP adapter in a command line (`... acp-run ...` compiled, `bun src/cli.ts acp-run ...` or
 *  `... acp-run.ts ...` from source), or -1. */
export function acpRunIndex(cmd: string[]): number {
  return cmd.findIndex((c) => c === "acp-run" || c.endsWith("acp-run.ts"));
}

/** Antigravity's session-only settings for an ACP run: no `allow` rules, so every command and MCP call reaches the
 *  adapter's gate check (an owner rule allowing `git push` would otherwise answer for it), and the gates as deny
 *  regexes as well. */
export function agyAcpSettings(rules: string[]): Record<string, unknown> {
  const doc = agySettings(agyDenies(rules)) as { permissions: Record<string, unknown> };
  return { permissions: { ...doc.permissions, allow: [] } };
}

/** The headless Antigravity command for a one-shot answer: stream-json both ways, the prompt as its input
 *  line (agyInput). With `rules` it may use tools except those. Without, every command, file write, URL read and MCP
 *  call is denied: headless agy without --dangerously-skip-permissions still runs commands it rates safe
 *  (`echo hi > x.txt` ran, agy 1.6.1), so its own refusal is not enough. */
export const AGY_NO_TOOLS = { permissions: { allow: [], deny: ["command(*)", "write_file(*)", "read_url(*)", "mcp(*)"] } };
export function agyPrintCommand(rules: string[] | null, model = ""): string[] {
  const cmd = ["agy", "--input-format", "stream-json", "--output-format", "stream-json"];
  if (rules) cmd.push("--dangerously-skip-permissions", "--settings", JSON.stringify(agySettings(agyDenies(rules))));
  else cmd.push("--settings", JSON.stringify(AGY_NO_TOOLS));
  if (model) cmd.push("--model", model);
  return [...cmd, "-p", ""];
}

/** The private files of one Devin or Antigravity run, in a 0700 folder removed when it ends: the gate list the adapter
 *  checks permission requests against, and Devin's own run config (src/devin-config.ts) whose hook enforces `policy`. */
/** What the CLI's own sign-in changes on the command line: over ACP, Antigravity's sign-in is picked in the session
 *  (acp-run --auth) and put back for the owner's editor afterwards. A custom command is left alone. */
export function accountArgv(cmd: string[], env: Record<string, string | undefined>): string[] {
  const out = [...cmd];
  const bin = (name: string) => out.findIndex((c) => c === name);
  const acp = acpRunIndex(out);
  if (env.NOOP_AGY_AUTH && acp >= 0 && bin("agy") > acp && !out.includes("--auth"))
    out.splice(acp + 1, 0, "--auth", env.NOOP_AGY_AUTH, "--auth-state", join(homedir(), ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"));
  return out;
}

export function acpLaunch(cli: string, cfg: Cfg, gateOverride = false, policy?: DevinPolicy): { args: string[]; dir?: string } {
  if (Array.isArray(cfg.clis?.[cli]?.command)) return { args: [] };
  const dir = join(HOME_DIR, "run", `${cli}-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rules = claudeDisallowed(cfg, gateOverride);
  const gates = join(dir, "gates.json");
  writeFileSync(gates, JSON.stringify(rules), { mode: 0o600 });
  const pre = policy?.kind === "none" ? ["--deny-all"] : ["--gates", gates];
  const post = cli === "devin" ? devinRunConfig(policy ?? { kind: "gates", rules }, dir) : [];
  return { args: [...pre, "--", ...post], dir };
}

/** Running agent processes by task id (so the owner can cancel one). */
export const agentProcs = new Map<string, { kill: (sig?: number | NodeJS.Signals) => void }>();

/** One line saying what a tool call does ("gh pr checks 814 -R longbridge/nsh", "读 src/cli.ts"), for "最近在做". */
/** A TodoWrite call's list as the run's plan; null when it carries none. Long items are cut so the heartbeat stays small. */
export function planOf(input: any): PlanItem[] | null {
  const todos = Array.isArray(input?.todos) ? input.todos : null;
  if (!todos?.length) return null;
  return todos.slice(0, 20).flatMap((t: any) => {
    const text = String(t?.status === "in_progress" && t?.activeForm ? t.activeForm : t?.content ?? "").trim();
    if (!text) return [];
    const state = t.status === "completed" ? "done" : t.status === "in_progress" ? "active" : "todo";
    return [{ text: text.length > 120 ? text.slice(0, 119) + "…" : text, state } as PlanItem];
  });
}

function toolStep(name: string, input: any): string {
  const i = input ?? {};
  const v = i.description || i.command || i.CommandLine || i.file_path || i.path || i.Path || i.TargetFile || i.pattern || i.Pattern || i.url || i.Url || i.query || i.Query || i.prompt || i.Prompt || "";
  return `${name}${v ? ` · ${String(v).split("\n")[0].slice(0, 120)}` : ""}`;
}

/** One stream-json line as it goes into the run log: base64 images (a Read of a screenshot carries each one twice,
 * in `source.data` and `tool_use_result.file.base64`) become a short placeholder. Any other line is returned as is. */
export function stripImages(line: string): string {
  if (!line.includes('"base64"')) return line;
  let e: any;
  try { e = JSON.parse(line); } catch { return line; }
  let hit = false;
  const note = (b64: string, type: unknown) => { hit = true; return `[${type ?? "image"}, ${Math.floor(b64.length * 3 / 4)} bytes omitted]`; };
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    if (o.type === "base64" && typeof o.data === "string") o.data = note(o.data, o.media_type);
    if (typeof o.base64 === "string") o.base64 = note(o.base64, o.type);
    for (const v of Object.values(o)) walk(v);
  };
  walk(e);
  return hit ? JSON.stringify(e) : line;
}

const CLAUDE_PROMPT_BLOCKED = "Claude’s prompt hook blocked the request before it reached the model";

/** A run that died before reaching the provider — no tokens spent, no tool ran, so it is safe to spawn again. */
const UNREACHABLE = /Can't reach the API server|workspace routing discovery (?:failed|timed out)|connection_failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo/i;
/** A provider-side route/model error that can succeed on one immediate retry on the same CLI/account. */
export const TRANSIENT_ROUTE = /provider\.no-route|Model unavailable/i;

/** Marker for a quiet process that should use the bounded stall-retry path. */
export const STALLED = "\n[stalled]";
/** Marker for a process stopped at its work deadline so the caller can run checkpoint recovery. */
export const RUN_LIMIT = "\n[run-limit]";
/** Marks a run ended by SIGKILL, which never comes from us: the machine ran out of memory (backend/src/scope.ts). */
export const KILLED = "\n[killed]";

/** The MCP flags and environment of one run. Keys (shared ones from the team, or this machine's own variables) never
 *  go on the command line: Claude reads a private 0600 file that is removed when the run ends, Codex gets them in its
 *  environment through its env indirections. */
export async function mcpLaunch(cli: string, cfg: Cfg, secrets?: Record<string, string>): Promise<{ args: string[]; env: Record<string, string>; file?: string }> {
  if (Array.isArray(cfg.clis?.[cli]?.command)) return { args: [], env: {} };
  const env = { ...process.env, ...(secrets ?? await sharedSecrets(cfg)) };
  const list = sharedMcp(cfg, env);
  if (!list.length) return { args: [], env: {} };
  if (cli === "codex") return codexMcpLaunch(list, env);
  if (cli === "opencode") return opencodeMcpLaunch(list, env);
  const dir = join(HOME_DIR, "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // a file left by a daemon that died mid-run: older than any run can last. Only Noop's own temp files are touched
  // (models.json, agents.json and other live files in run/ stay).
  for (const f of readdirSync(dir)) try {
    if (!/^(mcp-|prompt-|devin-|agy-)/.test(f)) continue;
    const p = join(dir, f);
    if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true, recursive: true });
  } catch {}
  if (cli === "devin" || cli === "agy") { // ACP session/new takes them (src/acp-run.ts --mcp)
    const file = join(dir, `mcp-${crypto.randomUUID()}.json`);
    writeFileSync(file, JSON.stringify(acpMcpServers(list, env)), { mode: 0o600 });
    return { args: ["--mcp", file], env: {}, file };
  }
  const file = join(dir, `mcp-${crypto.randomUUID()}.json`);
  writeFileSync(file, claudeMcpConfig(list, env), { mode: 0o600 });
  return { args: ["--mcp-config", file], env: {}, file };
}

/** An OpenCode run's environment: its one `OPENCODE_CONFIG_CONTENT` document carries the shared MCP servers and the
 *  gates as `deny` rules, on top and on each of `agents` (Claude gets the same list as --disallowedTools). A custom
 *  command opts out, as it does for Claude. */
export function opencodeEnv(cfg: Cfg, gateOverride = false, env: Record<string, string> = {}, agents?: string[] | null): Record<string, string> {
  if (Array.isArray(cfg.clis?.opencode?.command)) return env;
  let doc: Record<string, unknown> = {};
  try { doc = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}"); } catch {}
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...doc, ...opencodePermissionDoc(opencodeDenies(claudeDisallowed(cfg, gateOverride)), agents) }) };
}

export type RunAgentOutcome = { steps: number; hadAssistantText: boolean; exitCode: number };
export type RunAgentOpts = {
  resumeSessionId?: string;
  onSessionId?: (id: string) => void;
  skipSnapshot?: boolean;
  systemPromptFile?: string;
  model?: string;
  /** True when the run was soft-interrupted for an owner follow-up or cancellation, so the caller handles the partial output. */
  isInterrupted?: () => boolean;
  /** Internal: final run statistics, used to tell a resumed run that did nothing from one that already worked. */
  onOutcome?: (outcome: RunAgentOutcome) => void;
};

/** Runs the agent; for a task's run the work tree is snapshotted before and after (src/snapshot.ts, `noop rollback`).
 *  The empty-completion rerun (`retryEmpty` false) is the same run: no second snapshot. */
export async function runAgent(cli: string, prompt: string, cwd: string, cfg: Cfg, logFile: string, gateOverride = false,
  extraEnv: Record<string, string> = {}, retryEmpty = true, account?: Account, opts?: RunAgentOpts): Promise<string> {
  const id = retryEmpty ? basename(logFile).match(/^([A-Z]-[\w]*?\d{4})-\d{10,}/)?.[1] : undefined;
  const dir = cwd.replace(/^~/, homedir());
  const after = id && !opts?.skipSnapshot && existsSync(dir) ? await beginRunSnapshot(id, dir) : undefined;
  try { return await runAgentInner(cli, prompt, cwd, cfg, logFile, gateOverride, extraEnv, retryEmpty, account, opts); }
  finally { await after?.(); }
}

/** `retryEmpty` is internal: an empty completion gets exactly one rerun (see the end of the function). */
async function runAgentInner(cli: string, prompt: string, cwd: string, cfg: Cfg, logFile: string, gateOverride = false,
  extraEnv: Record<string, string> = {}, retryEmpty = true, account?: Account, opts?: RunAgentOpts): Promise<string> {
  const mcp = await mcpLaunch(cli, cfg).catch(() => ({ args: [] as string[], env: {} as Record<string, string>, file: undefined }));
  const acp = cli === "devin" || cli === "agy" ? acpLaunch(cli, cfg, gateOverride) : { args: [] as string[], dir: undefined };
  const cmd = accountArgv(cliCommand(cli, cfg, gateOverride, [...mcp.args, ...acp.args], {
    systemPromptFile: opts?.systemPromptFile, resumeSessionId: opts?.resumeSessionId, model: opts?.model,
  }), extraEnv);
  const timeoutMs = (cfg.clis?.timeout_minutes ?? 60) * 60_000;
  const dir = cwd.replace(/^~/, homedir());
  if (cli === "opencode" && !Array.isArray(cfg.clis?.opencode?.command))
    mcp.env = opencodeEnv(cfg, gateOverride, mcp.env, await opencodeAgents(existsSync(dir) ? dir : ROOT, { ...process.env, ...mcp.env, ...extraEnv }));
  // before the spawn: a throw after it would leave the agent running with no timeout, stall watch or drained pipes
  mkdirSync(P("logs", "runs"), { recursive: true });
  // a measurement holds this host (src/bench.ts): a new agent would run unpaused through it, so start after it
  while (leaseHeld()) await Bun.sleep(2000);
  const input = promptStdin(cli === "agy" && cmd.includes("--input-format") ? agyInput(prompt) : prompt);
  const proc = Bun.spawn(scoped(prioritized(unshim(cmd), cfg), `${basename(logFile).replace(/\.log$/, "")}-${Date.now()}`), {
    cwd: existsSync(dir) ? dir : ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe",
    // Claude -p stops background subagents 10 min after the last turn; our own run limit bounds the run instead
    // NOOP_MODEL: the run's model, for signatures the agent's commands add (`noop slack reply`)
    // strip Noop's own credentials from the agent's environment (NOOP_MODEL and HUB_DATA are added back below)
    env: { ...stripHubEnv(), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0", NOOP_MODEL: startModel(cli, cmd, cli === "codex" ? extraEnv.CODEX_HOME : undefined) ?? "", ...mcp.env, ...extraEnv, HUB_DATA: ROOT },
  });
  input.done();
  if (mcp.file) void proc.exited.finally(() => { try { rmSync(mcp.file!, { force: true }); } catch {} });
  if (acp.dir) void proc.exited.finally(() => { try { rmSync(acp.dir!, { force: true, recursive: true }); } catch {} });
  const tid = basename(logFile).match(/^([A-Z]-[\w]*?\d{4})-\d{10,}/)?.[1];
  if (tid) { agentProcs.set(tid, proc); try { registerAgent(tid, proc.pid); } catch {} }
  void proc.exited.then(() => {
    if (tid && agentProcs.get(tid) === proc) agentProcs.delete(tid);
    if (tid) try { unregisterAgent(tid, proc.pid); } catch {}
  });

  // what the agent is doing: every chunk of output is a sign of life; Claude streams also name each step
  const codexJson = cli === "codex" && cmd.includes("--json");
  const opencodeJson = cli === "opencode" && cmd.includes("--format") && cmd.includes("json");
  const acpJson = (cli === "devin" || cli === "agy") && acpRunIndex(cmd) >= 0;
  const agyJson = cli === "agy" && cmd.includes("--output-format") && cmd.includes("stream-json");
  const json = cmd.includes("stream-json") || codexJson || opencodeJson || acpJson;
  const act = { at: Date.now(), step: undefined as string | undefined, steps: 0, model: startModel(cli, cmd, cli === "codex" ? extraEnv.CODEX_HOME : undefined), plan: undefined as PlanItem[] | undefined };
  const inFlight = new Map<string, string>(); // tool_use id → tool name, until its result comes back
  let background = 0; // commands and sub-agents Claude left running in the background: each event carries the full list
  let spent = false; // stopped here because the account hit its limit while a background command kept Claude open
  let resultText: string | undefined, assistantText = "", turnErrors = "", seenTurnError = "";
  let promptBlocked = false;
  let capturedSessionId: string | undefined;
  const captureSession = (sid: unknown) => {
    if (capturedSessionId || typeof sid !== "string" || !sid) return;
    capturedSessionId = sid;
    try { opts?.onSessionId?.(sid); } catch {}
  };
  const touch = () => {
    act.at = Date.now();
    if (tid) agentActivity.set(tid, { at: new Date(act.at).toISOString(), step: act.step, steps: act.steps, model: act.model, plan: act.plan });
  };
  touch();
  const readers: { cancel(): Promise<unknown> }[] = [];
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** End the run. On Windows a kill reaches one process only, and what it started keeps running and holds the pipes, so
   *  the run would wait for it: end the whole tree, then stop reading (Git Bash's children are not all in that tree). */
  const stop = () => {
    if (process.platform !== "win32") { proc.kill(); return; }
    stopTimer = setTimeout(() => { proc.kill(); for (const r of readers) void r.cancel().catch(() => {}); }, 2000);
    stopTimer.unref?.();
    try {
      if (proc.exitCode === null) Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    } catch { proc.kill(); }
  };
  const onLine = (line: string) => {
    let e: any;
    try { e = JSON.parse(line); } catch { return line; }
    if (cli === "claude" && typeof e.session_id === "string" && e.session_id) captureSession(e.session_id);
    else if (cli === "opencode" && typeof e.sessionID === "string" && e.sessionID) captureSession(e.sessionID);
    else if (cli === "codex" && e.type === "thread.started" && typeof e.thread_id === "string" && e.thread_id) captureSession(e.thread_id);
    else if ((cli === "devin" || cli === "agy") && e.type === "session" && typeof e.sessionId === "string" && e.sessionId) captureSession(e.sessionId);
    if (cli === "claude") {
      const field = e.type === "result" && e.num_turns === 0 ? "result"
        : e.type === "system" && e.subtype === "informational" && e.level === "warning" ? "content" : undefined;
      if (field && typeof e[field] === "string" && e[field].startsWith("UserPromptSubmit operation blocked by hook:")) {
        // Claude can include the submitted prompt in both events. Keep it out of result parsing and the log.
        e[field] = CLAUDE_PROMPT_BLOCKED;
        line = JSON.stringify(e);
        if (field === "result") {
          promptBlocked = true;
          return line;
        }
      }
    }
    if (codexJson) {
      const text = codexMessage(e);
      if (text !== undefined) assistantText += text + "\n\n";
      // quota/auth walls arrive here, not as assistant text. Keep them out of assistantText so an
      // empty run can still be retried, but put them in the text classify reads.
      const failure = codexTurnError(e);
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      return line;
    }
    if (opencodeJson) {
      const text = opencodeMessage(e);
      if (text !== undefined) assistantText += text + "\n\n";
      // OpenCode exits 0 on failure too: the error event is the only place a quota wall or auth failure appears
      const failure = opencodeTurnError(e);
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      const step = opencodeStep(e);
      if (step) {
        act.step = toolStep(step.name, step.input); act.steps++;
        if (/^(todowrite|todo)$/i.test(step.name) && step.input?.todos) act.plan = planOf(step.input) ?? act.plan;
      }
      return line;
    }
    if (acpJson) {
      if (e.type === "text" && typeof e.text === "string") assistantText += e.text;
      else if (e.type === "tool") { act.step = toolStep(String(e.name), e.input); act.steps++; }
      else if (e.type === "plan") act.plan = planOf({ todos: e.entries }) ?? act.plan;
      else if (e.type === "error" && e.message !== seenTurnError) { seenTurnError = String(e.message); turnErrors += `ERROR: ${e.message}\n`; }
      return line;
    }
    if (agyJson) {
      const ev = agyEvent(e);
      if (ev.text) assistantText += ev.text;
      if (ev.tool) { act.step = toolStep(ev.tool.name, ev.tool.input); act.steps++; }
      if (ev.result !== undefined) resultText = resultText === undefined ? ev.result : `${resultText}\n\n${ev.result}`;
      if (ev.error && ev.error !== seenTurnError) { seenTurnError = ev.error; turnErrors += `ERROR: ${ev.error}\n`; }
      return line;
    }
    if (e.type === "rate_limit_event") {
      const obs = parseClaudeRateLimitEvent(e.rate_limit_info);
      if (obs && account) recordObservedQuota(account, obs.quota, { rejected: obs.rejected, rejectedResetAt: obs.rejectedResetAt });
      if (obs?.rejected) {
        const msg = `[claude_error=rate_limit] Claude rate limit rejected${obs.rejectedResetAt ? ` (resets ${obs.rejectedResetAt})` : ""}`;
        if (msg !== seenTurnError) { seenTurnError = msg; turnErrors += `ERROR: ${msg}\n`; }
      }
      return line;
    }
    if (e.type === "system" && e.subtype === "init" && e.model) act.model = String(e.model);
    if (e.type === "system" && e.subtype === "background_tasks_changed" && Array.isArray(e.tasks)) background = e.tasks.length;
    if (e.type === "assistant") {
      if (e.message?.model && !e.parent_tool_use_id) act.model = String(e.message.model);
      if (typeof e.error === "string" && e.error) {
        const errText = (e.message?.content ?? []).map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).filter(Boolean).join(" ").trim();
        const msg = `[claude_error=${e.error}] ${errText || e.error}`;
        if (msg !== seenTurnError) { seenTurnError = msg; turnErrors += `ERROR: ${msg}\n`; }
      }
      for (const c of e.message?.content ?? []) {
        if (c.type === "tool_use") {
          inFlight.set(c.id, c.name); act.step = toolStep(c.name, c.input); act.steps++;
          if (c.name === "TodoWrite" && !e.parent_tool_use_id) act.plan = planOf(c.input) ?? act.plan;
        }
        else if (c.type === "text" && !e.parent_tool_use_id) assistantText += c.text;
      }
    } else if (e.type === "user") {
      for (const c of e.message?.content ?? []) if (c.type === "tool_result") inFlight.delete(c.tool_use_id);
    } else if (e.type === "result") {
      if (e.is_error === true || typeof e.api_error_status === "number") {
        const marker = [
          ...(typeof e.api_error_status === "number" ? [`[api_error_status=${e.api_error_status}]`] : []),
          ...(typeof e.result === "string" && e.result ? [e.result] : [String(e.subtype ?? "error")]),
        ].join(" ");
        if (marker && marker !== seenTurnError) { seenTurnError = marker; turnErrors += `ERROR: ${marker}\n`; }
      }
      // a background task finishing starts another turn with its own result, so keep every turn's text: the real report
      // may be followed by "that notification changes nothing"
      const text = typeof e.result === "string" ? e.result : "";
      resultText = resultText === undefined ? text : `${resultText}\n\n${text}`;
      // do not sit out the background command: the caller moves the task to the next account
      if (background > 0 && accountSpent(e)) { spent = true; stop(); }
    }
    return line;
  };
  // the log exists from the start and grows with stdout, so a long or killed run still leaves its transcript; secrets
  // are redacted and the file is 0600. stdout streams straight to disk (no in-memory concatenation of the whole run).
  const header = redact(`$ ${cmd.join(" ")}\n\n`);
  const logPart = (s: string, append = true) => {
    try {
      const text = redact(s);
      if (append) appendFileSync(logFile, text);
      else { writeFileSync(logFile, text, { mode: 0o600 }); try { chmodSync(logFile, 0o600); } catch {} }
    } catch {}
  };
  logPart(header, false);
  const readOut = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const dec = new TextDecoder();
    const reader = stream.getReader();
    readers.push(reader);
    let all = "", buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const t = dec.decode(value, { stream: true });
      if (json) {
        buf += t;
        const parts = buf.split("\n");
        buf = parts.pop()!;
        if (parts.length) logPart(parts.map((line) => stripImages(onLine(line))).join("\n") + "\n");
      } else {
        all += t;
        logPart(t);
      }
      touch();
    }
    if (json && buf) { const line = stripImages(onLine(buf)); logPart(line); }
    return all;
  };
  // stderr is only needed as a diagnostic tail (and written to the log at exit): keep a bounded tail, not the whole stream
  const readErr = async (stream: ReadableStream<Uint8Array> | null): Promise<string> => {
    if (!stream) return "";
    const dec = new TextDecoder();
    const reader = stream.getReader();
    readers.push(reader);
    let tail = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      tail = (tail + dec.decode(value, { stream: true })).slice(-64_000);
      touch();
    }
    tail += dec.decode();
    return tail.slice(-64_000);
  };

  let stalled: number | undefined, timedOut = false; // stalled: the quiet minutes it was stopped after (0 is a valid limit)
  // A work deadline is a checkpoint signal, not a quiet-process stall: the caller gets the reserved recovery window.
  // time spent paused by a measurement, or asleep with the host, is not the agent's: the deadline moves out by it
  const startedAt = Date.now();
  let pausedMs = 0, timer: ReturnType<typeof setTimeout>;
  const expire = () => {
    discountSleep(); // on wake this timer can fire before the watch below notices the sleep
    const left = startedAt + timeoutMs + pausedMs - Date.now(), held = leaseHeld()?.paused.includes(proc.pid);
    if (held || left > 1000) { timer = setTimeout(expire, held ? Math.max(left, 30_000) : left); return; }
    timedOut = true; stop();
  };
  timer = setTimeout(expire, timeoutMs);
  // a run that has gone quiet: no output at all, and nothing slow in flight (a sub-agent may work quietly for long)
  const sleepState = { lastActivity: act.at, lastTick: Date.now() };
  const discountSleep = () => {
    const slept = suspendedMs(sleepState.lastTick, Date.now(), 30_000);
    if (!slept) return;
    pausedMs += slept + 30_000; // the tick it went to sleep in counts as slept: a deadline must not fall right on the wake
    // output since the last tick counts too, or a run that printed just before the sleep looks quiet for longer than it was
    sleepState.lastActivity = Math.min(Date.now(), Math.max(sleepState.lastActivity, act.at) + slept);
    sleepState.lastTick = Date.now();
  };
  const watch = setInterval(() => {
    discountSleep();
    const slow = [...inFlight.values()].some((n) => /^(Task|Agent)$/.test(n));
    if (act.at > sleepState.lastActivity) sleepState.lastActivity = act.at;
    const lease = leaseHeld();
    if (lease) sleepState.lastActivity = Date.now(); // a measurement holds the host (src/bench.ts): quiet is expected
    if (lease?.paused.includes(proc.pid)) pausedMs += 30_000; // only time this agent was actually stopped moves its deadline
    const limit = quietLimitMinutes(cfg.clis, background);
    const quiet = stallCheck(sleepState, Date.now(), 30_000, limit * 60_000);
    act.at = sleepState.lastActivity;
    if (!slow && quiet) { stalled = limit; stop(); }
  }, 30_000);
  const [raw, err] = await Promise.all([readOut(proc.stdout), readErr(proc.stderr)]);
  const code = await proc.exited;
  clearTimeout(timer);
  clearInterval(watch);
  if (stopTimer) clearTimeout(stopTimer);
  if (tid) agentActivity.delete(tid);
  {
    // final layout: header, exit line, blank line, streamed records, [stderr] tail. Copy the body in chunks (bounded RAM).
    const tmp = `${logFile}.pre`;
    try {
      renameSync(logFile, tmp);
      const fd = openSync(logFile, "w", 0o600);
      try {
        writeSync(fd, header.slice(0, -1) + `(exit ${code})\n`);
        const inFd = openSync(tmp, "r");
        try {
          const buf = Buffer.alloc(64 * 1024);
          let pos = header.length - 1, n = 0;
          while ((n = readSync(inFd, buf, 0, buf.length, pos)) > 0) { writeSync(fd, buf, 0, n); pos += n; }
        } finally { closeSync(inFd); }
        writeSync(fd, `\n\n[stderr]\n${redact(err)}`);
      } finally { closeSync(fd); try { chmodSync(logFile, 0o600); } catch {} }
      rmSync(tmp, { force: true });
    } catch {
      try { writeFileSync(logFile, redact(`${header}$(exit ${code})\n\n`), { mode: 0o600 }); } catch {}
    }
  }
  const response = resultText ?? assistantText;
  const blockedResult: Result = { status: "failed", summary: CLAUDE_PROMPT_BLOCKED };
  const text = promptBlocked && !response.trim()
    ? `\`\`\`json\n${JSON.stringify(blockedResult)}\n\`\`\``
    : response;
  const out = json ? text + turnErrors : raw;
  if (opts?.isInterrupted?.()) return out;
  if (timedOut) return `${out}${RUN_LIMIT} hit the ${Math.round(timeoutMs / 60_000)}-minute work limit${act.step ? `; last step: ${act.step}` : ""}`;
  if (stalled !== undefined) return `${out}${STALLED} no output for ${Math.round(stalled)} minutes${act.step ? `; last step: ${act.step}` : ""}`;
  // A provider occasionally answers with an empty completion (no text, no tool call, exit 0) and Claude Code's own
  // "no visible output" retry gets nothing either. That is a flake of the tool chain, not the task failing: rerun the
  // same prompt once, and never hand the empty run back to the caller as the task's result.
  // Do not retry when the run already used a tool or printed visible assistant text: an empty final result can still
  // sit on top of side effects (a posted comment, a commit), and replaying the prompt would repeat them. `out` is only
  // the final/assistant text, so also require act.steps === 0 and no accumulated assistantText.
  // The same holds for a run that never reached the provider: a DNS or connection failure kills every task running at
  // that moment, and the CLI exits non-zero having burnt no tokens and touched nothing, so replaying is free of side
  // effects. The second spawn re-resolves DNS and walks the CLI's own connect retries again.
  const nothingRan = !act.steps && !assistantText.trim();
  const hasCliErr = !!(turnErrors || classify(err) || networkBlocked(err));
  const unreachable = nothingRan && !hasCliErr && !!code && UNREACHABLE.test(`${out}\n${err}`);
  const transientRoute = retryEmpty && nothingRan && !classify(out) && !networkBlocked(out) && TRANSIENT_ROUTE.test(`${out}\n${err}`);
  if (retryEmpty && (transientRoute || (nothingRan && (unreachable || (!out.trim() && !code && !hasCliErr))))) {
    if (transientRoute) await Bun.sleep(Math.max(0, Number(cfg.clis?.route_retry_ms ?? 2000)));
    const first = readFileSync(logFile, "utf8");
    const again = await runAgentInner(cli, prompt, cwd, cfg, logFile, gateOverride, extraEnv, false, account, opts);
    const why = transientRoute ? "transient provider routing error" : unreachable ? "an unreachable API" : "an empty response";
    // keep both attempts in the transcript, one rewrite with a redacted copy
    writeFileSync(logFile, redact(`${first}\n\n[retried after ${why}]\n${readFileSync(logFile, "utf8")}`), { mode: 0o600 });
    try { chmodSync(logFile, 0o600); } catch {}
    return again;
  }
  if (spent) return out; // our own stop: the limit message is the whole story
  try { opts?.onOutcome?.({ steps: act.steps, hadAssistantText: assistantText.trim().length > 0, exitCode: code }); } catch {}
  if (code) return `${out}${code === 137 ? KILLED : ""}\n[exit ${code}] ${err.slice(-2000)}`;
  if (err.trim() && !hasResultBlock(out) && (!out.trim() || classify(err) || networkBlocked(err)))
    return `${out}\n[stderr] ${err.slice(-2000)}`;
  return out;
}

/** True when `out` contains a valid structured task result block (fenced JSON or bare JSON object). */
export function callDeadline(proc: { kill: (sig?: NodeJS.Signals | number) => void }, ms: number, graceMs = 5000): { gaveUp: Promise<void>; clear: () => void } {
  const timers: ReturnType<typeof setTimeout>[] = [];
  let give!: () => void;
  const gaveUp = new Promise<void>((ok) => { give = ok; });
  timers.push(setTimeout(() => {
    proc.kill("SIGTERM");
    timers.push(setTimeout(() => { proc.kill("SIGKILL"); timers.push(setTimeout(give, graceMs)); }, graceMs));
  }, ms));
  return { gaveUp, clear: () => timers.forEach(clearTimeout) };
}
const readUntil = (proc: { stdout: unknown; stderr: unknown }, gaveUp: Promise<void>): Promise<[string, string]> =>
  Promise.race([
    Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()]),
    gaveUp.then((): [string, string] => ["", "timed out"]),
  ]);

function oneShotAcp(cli: string, cfg: Cfg, model: string): { cmd: string[]; input: (p: string) => string; read: (raw: string) => string; dir?: string } | null {
  if (cli === "agy") return { cmd: agyPrintCommand(null, model), input: agyInput, read: agyMessages };
  if (cli !== "devin") return null;
  const run = acpLaunch("devin", { ...cfg, clis: { ...cfg.clis, devin: { ...cfg.clis?.devin, command: undefined } } }, false, { kind: "none" });
  return { cmd: cliCommand("devin", { ...cfg, clis: { ...cfg.clis, devin: { model } } }, false, run.args), input: (p) => p, read: acpMessages, dir: run.dir };
}

/** Argv for a one-shot OpenCode call, either against a warm server or a private standalone one. */
export function opencodeOneShotArgs(model: string, server?: { url: string; password: string } | null): string[] {
  return server
    ? ["opencode", "run", "--server", server.url, "--archived", "--format", "json", "--agent", "plan", ...(model ? ["-m", model] : [])]
    : ["opencode", "run", "--standalone", "--archived", "--format", "json", "--agent", "plan", ...(model ? ["-m", model] : [])];
}

/** Run one read-only / no-tools headless prompt on a specific CLI, model and account. */
export async function runOneShot(o: {
  cli: string;
  model: string;
  prompt: string;
  cfg: Cfg;
  account: Account;
  timeoutMs: number;
  cwd?: string;
  lowReasoning?: boolean;
  opencodeServer?: OpenCodeEndpoint | null;
}): Promise<{ out: string; err: string; exitCode: number; timedOut: boolean }> {
  const model = o.model.trim();
  const baseCmd = o.cli === "claude"
    ? ["claude", "-p", "--output-format", "text", "--tools", "", "--strict-mcp-config", ...(model ? ["--model", model] : [])]
    : o.cli === "codex"
      ? ["codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", ...(model ? ["-m", model] : []), ...(o.lowReasoning ? ["-c", 'model_reasoning_effort="low"'] : []), "-"]
      // no read-only sandbox in OpenCode: the built-in plan agent is read-only
      : null;
  const acp = oneShotAcp(o.cli, o.cfg, model);
  const once = async (server: OpenCodeEndpoint | null) => {
    const env = server ? { ...accountEnv(o.account), OPENCODE_SERVER_PASSWORD: server.password } : accountEnv(o.account);
    // no read-only sandbox in OpenCode: the built-in plan agent is read-only
    const cmd = baseCmd ?? opencodeOneShotArgs(model, server);
    const p = await spawnBounded(prioritized(unshim(accountArgv(acp?.cmd ?? cmd, env)), o.cfg), {
      cwd: o.cwd ?? (existsSync(ROOT) ? ROOT : undefined),
      stdin: acp ? acp.input(o.prompt) : o.prompt,
      env: { ...stripHubEnv(), ...env },
      timeoutMs: o.timeoutMs,
      graceMs: 5000,
    });
    const out = acp ? acp.read(p.out) : o.cli === "opencode" ? opencodeMessages(p.out) : p.out;
    const exitCode = p.timedOut ? -1 : (p.code ?? 0);
    return { out, err: p.err, exitCode, timedOut: p.timedOut };
  };
  const initialServer = o.cli === "opencode" ? (o.opencodeServer ?? null) : null;
  try {
    let server = initialServer;
    let result = await once(server);
    let text = `${result.out}\n${result.err}`;
    if (server && result.exitCode !== 0 && !result.timedOut
      && /ECONNREFUSED|Unable to connect|ConnectionRefused|fetch failed/i.test(text)
      && !classify(text) && !networkBlocked(text)) {
      server = null;
      result = await once(server);
      text = `${result.out}\n${result.err}`;
    }
    if (result.exitCode !== 0 && !result.timedOut && !classify(text) && !networkBlocked(text) && TRANSIENT_ROUTE.test(text)) {
      await Bun.sleep(Math.max(0, Number(o.cfg.clis?.route_retry_ms ?? 2000)));
      return await once(server);
    }
    return result;
  } finally {
    if (acp?.dir) rmSync(acp.dir, { recursive: true, force: true });
  }
}
/** One quick structured call for routing (the planner's fallback chain in order); null when none answered.
 * Uses `onAccounts` so shared keys (Settings → Keys) and account failover apply here just as in chat and judge.
 * `onFail` sees each failed attempt's output: the planner runs every tick, often while no task can start, so a network
 *  the model API refuses has to be reported from here too or a whole outage passes without a word. */
export async function quickAsk(prompt: string, cfg: Cfg, logFile: string, onFail?: (output: string) => void): Promise<any> {
  const timeoutMs = (cfg.router?.timeout_seconds ?? 45) * 1000;
  let log = "";
  const result = await runFallbackChain(cfg, "planner", async (step, a) => {
    const { out, err } = await runOneShot({ cli: step.cli, model: step.model, prompt, cfg, account: a, timeoutMs, lowReasoning: true });
    log += `${step.cli}/${a.name} ${step.model}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
    const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
    try { return { result: JSON.parse(m![1]), output: out }; } catch { onFail?.(`${out}\n${err}`); return { result: null, output: `${out}\n${err}` }; }
  });
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}

/** One-shot structured call (used by the judge). Walks the judge's configured fallback chain in order. */
export async function ask(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  const timeoutMs = (cfg.judge?.timeout_minutes ?? 10) * 60_000;
  let log = "";
  const result = await runFallbackChain(cfg, "judge", async (step, a) => {
    const { out, err } = await runOneShot({ cli: step.cli, model: step.model, prompt, cfg, account: a, timeoutMs, lowReasoning: false });
    log += `${step.cli}/${a.name}${step.model ? ` ${step.model}` : ""}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
    const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
    try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
  });
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}
