// Builds the prompt for an agent, runs Claude Code / Codex / OpenCode / Devin / Antigravity headless, parses the structured result.
import { leaseHeld, registerAgent, unregisterAgent } from "./bench";
import { prioritized } from "./priority";
import { scoped } from "./scope";
import { usesTaskTmp } from "./tasktmp";
import { quietLimitMinutes, stallCheck, suspendedMs } from "./stall";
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
import { type Account, accountEnv, accounts, classify, networkBlocked, onAccounts, recordObservedQuota, usable } from "./accounts";
import { parseClaudeRateLimitEvent } from "./quota";
import { sharedSecrets } from "./secrets";
import { slackDir } from "./slack";
import { discordDir } from "./discord";
import { TASK_BRIEF } from "../app/genui/prompt";
import type { OpenCodeEndpoint } from "./chat-opencode";

export type Result = {
  status: "done" | "needs_decision" | "failed" | "delegated" | "waiting";
  wait_minutes?: number;
  waiting_on?: string;
  wait_check?: string;
  wait_kind?: "human" | "ci" | "event";
  wait_reason?: WaitReason;
  wait_until?: string;
  /** An approved task that needs another machine continues there (backend/src/waits.ts `moveTarget`). */
  move_to?: string;
  summary: string;
  question?: string;
  options?: string[];
  recommendation?: string;
  /** What the card asks the owner to accept or to look at; src/decisions.ts `cardLacks` checks the evidence. */
  about?: string[];
  lessons?: string[];
  attachments?: string[];
  /** Ask for a place in the owner's Briefing (src/briefing.ts); rationed per agent. */
  attention?: { reason: "risk" | "milestone" | "blocker"; why: string };
  channels?: unknown[];
  /** An optional interactive card (OpenUI Lang, docs/genui.md) added to the owner's message; checked before it is. */
  ui?: string;
  followups?: { title: string; body?: string; agent?: string; priority?: string; repo?: string; requires?: string; host?: string; channels?: unknown[] }[];
  /** A zero-LLM direct action on a pure needs_decision card (owner approval executes it without waking an AI run). */
  action?: { kind: "pr_merge"; repo: string; pr: number; head: string; method?: "squash" | "merge" | "rebase"; option?: string; done_after?: boolean };
};

export type RunLimits = {
  totalMinutes: number;
  workMinutes: number;
  checkpointMinutes: number;
  checkpointAt: string;
  hardAt: string;
};

export function runLimits(cfg: Cfg, started = Date.now()): RunLimits {
  const totalMinutes = Math.max(1, Number(cfg.clis?.timeout_minutes) || 60);
  const configured = Number(cfg.clis?.checkpoint_minutes);
  const requested = Number.isFinite(configured) ? Math.max(0, configured) : (totalMinutes >= 30 ? 10 : 0);
  const checkpointMinutes = Math.min(Math.max(0, totalMinutes - 5), requested);
  const workMinutes = totalMinutes - checkpointMinutes;
  return {
    totalMinutes, workMinutes, checkpointMinutes,
    checkpointAt: new Date(started + workMinutes * 60_000).toISOString(),
    hardAt: new Date(started + totalMinutes * 60_000).toISOString(),
  };
}

export function deadlinePrompt(limits: RunLimits): string {
  const reserve = limits.checkpointMinutes
    ? `The final ${limits.checkpointMinutes} minutes are reserved for emergency checkpoint recovery; the process is stopped at ${limits.hardAt}.`
    : `The process is stopped at ${limits.hardAt}.`;
  return `The task has a ${limits.totalMinutes}-minute hard limit. Finish normally or return a structured result before ${limits.checkpointAt}.
If work may outlive that checkpoint deadline, save durable progress first, then return \`waiting\` with a quick read-only \`wait_check\` whose exit code changes when the wait is over. ${reserve}`;
}

const RESULT_SPEC = () => `Finish the work, then end your final reply with EXACTLY one fenced \`\`\`json block:
{
  "status": "done" | "needs_decision" | "failed" | "delegated" | "waiting",   // delegated = split into followups and wake me to consolidate; waiting = see below
  "waiting_on": "waiting only: what you wait for and how to check it, e.g. CI run https://github.com/o/r/actions/runs/123 (gh run view 123)",
  "wait_kind": "waiting only: human (waits on a person: owner merging/publishing/answering — wakes only on an event, never a timer); ci (machines: CI/deploys); event (days-long external events like a stable release — wakes when wait_check changes, else once a day or at wait_until)",
  "wait_reason": "person" | "machine" | "ci" | "task" | "time",   // waiting only, required: what is missing. person = someone must approve/answer/merge/review/release; machine = a host/device/simulator/bench slot is off, locked or busy; ci = CI or deploy; task = another task's result; time = your own time ran out or a set time must pass. Statistics use this; wait_kind still decides when you wake
  "wait_until": "event only, optional: ISO date expected (e.g. next release day); latest fallback wake-up",
  "wait_minutes": 15,   // waiting only: latest time to wake you to check again (5-120)
  "wait_check": "waiting only: quick read-only shell command whose exit code changes when the wait is over, e.g. gh pr checks 123 -R o/r (exits 8 while pending); daemon runs it every few minutes and wakes you as soon as it changes",
  "summary": "1-3 sentences: what you did/found (links to PRs, commits, files). For needs_decision this is all the owner reads before choosing: say what the PR/change does and what is at stake and the facts they need to choose (not why it needs them, they know)",
  "question": "needs_decision only: one short sentence (under 30 characters) naming the PR/change and what to decide, e.g. ${L("gpui-fast #97 (faster scrolling): take the new API?", "gpui-fast #97 滚动提速：收新接口吗？")}; several cards appear in a row, so never wording that fits another card with only the number changed; name PRs/issues with their full URL in summary and options",
  "options": ["A: <recommended> — consequence", "B: ... — consequence"],
  "recommendation": "A",
  "about": ["slower", "visible"],   // needs_decision only, omit what does not apply. "slower": asks to accept a case that is slower or uses more memory; summary then gives peak memory and main-against-main variation. "visible": owner would see a change on screen; attach the same scene before and after. A card lacking these comes back once
  "action": {"kind": "pr_merge", "repo": "owner/repo", "pr": 12, "head": "<40-char head sha>", "method": "squash", "option": "A", "done_after": true},   // optional, only on a pure PR-merge needs_decision card: owner approval merges directly without waking an AI run; done_after false keeps the task queued for post-merge steps
  "lessons": ["durable lesson for your own memory (optional): only if without it you would likely get it wrong next time, it is needed often, or getting it wrong is costly; omit otherwise"],
  "attachments": ["/abs/path/screenshot.png", "/abs/path/recording.mp4", "/abs/path/report.md"],   // optional: shown to the owner; long report goes as a .md file, never "see file"
  "attention": {"reason": "risk" | "milestone" | "blocker", "why": "one sentence"},   // optional, rare: see # Briefing below
  "channels": ["existing-slug", {"name": "New topic", "goal": "what it is for"}],   // see # Channels; [] when none fits
  "ui": "optional: an interactive card for the owner (see # Interactive cards)",
  "followups": [{"title": "...", "body": "...", "agent": "<agent id>", "priority": "normal", "channels": ["the slug(s) of this followup's own topic; set it whenever this task covers several channels, else it inherits all of them"], "difficulty": "hard if it needs deep engineering/design work", "requires": "a capability tag only when it cannot run elsewhere: os:macos (macOS), ios (iOS simulator), android (Android emulator), os:windows|windows-vm (Windows), bench (benchmarks). Use only these words, and one machine must have all of them; a need without a tag (a real phone) goes in the body; omit otherwise"}]
}
Write summary, question, options in the owner's language (${L("English", "Simplified Chinese")} unless the owner writes otherwise), plain text, no emoji; keep identifiers, links and code as they are.
Only use needs_decision after doing all preparation that does not depend on the answer.
When what you did makes an open card pointless (yours or another agent's: you closed, merged or replaced the PR it asks about), withdraw it so the owner does not answer it for nothing: \`noop withdraw D-0001 "<one-line reason in the owner's language>"\`. It approves nothing and wakes the task that asked.
A verification gap another machine can close (macOS real window, iOS/Android emulator, Windows): add that check as a followup with its \`requires\` tag and a definition of done, and name the open check in one short clause of the summary.
If this task is a followup of an open task (source followup:<id>) and a code change is needed, do not open a parallel PR: check gh pr list --author @me for the parent's open PR, push to that branch or report the needed change in your summary; the parent may already be fixing it (T-13646: Noop #567 and #568 were the same commit from parent and followup).
Never sit idle waiting on something slow (GitHub Actions/CI, a release, a review, a deploy): if the next step needs it, return "waiting" with waiting_on, wait_reason, wait_minutes and wait_check. If the PR's workflow runs are held for "Approve and run" (gh run list shows status waiting / action_required, gh pr checks shows nothing), CI will never start by itself: return wait_kind "human" with wait_reason "person" and say in waiting_on that the owner must approve the run, with the PR link. Once the PR this task exists for is merged, the task is done: never return waiting for extra verification and never add post-merge verification followups (screenshots, device checks, re-measurements of a merged PR); name any unverified part in the summary and return done.
The run ends as soon as your own turn ends with none of your own background tasks left: a sub-agent's background commands do not keep it alive and are killed then (T-14139 lost a whole review this way). Have sub-agents run builds and tests in the foreground and report only once they have the result, and never end a turn "waiting for" a sub-agent's background command without the json block.
Before returning "waiting", do every part of the task that does not depend on the condition (other platforms, docs, tests, screenshots, the next PR): implement and let CI verify rather than wait for a host. Waiting on another PR to merge is not a reason to stop: build on its branch or merge it locally, and note the dependency.
The machine then runs other work and wakes you later with your notes; check the condition first, then continue from where you left off.

# Briefing
The owner reads a short Briefing of conclusions in order. Tasks the owner started and decision cards enter it automatically; do not set "attention" for them. Set "attention" only when the owner must know this result even though nobody asked: "risk" (something is about to break, be lost or cost money), "milestone" (a goal the owner set is reached) or "blocker" (work is stuck on something only the owner can clear). Each agent gets ${FLAGS_PER_DAY} flags per 24 hours, routine tasks may only flag a blocker, and a flag over the allowance arrives as a normal message. The owner can mark a flag "not important", which takes one flag off your next day: flagging ordinary progress wastes the owner's attention and lowers the owner's trust in every flag you raise.`;

/** `skills`: names Codex would load from a `$name` in this text (see `unmentionSkills`); the task itself keeps its `$`.
 *  `rules`: the rules.md this run loads by itself (loadedRules); what is in it is not repeated here. */
export function buildPrompt(meta: Record<string, string>, body: string, cfg: Cfg, resourceNote = "", limits = runLimits(cfg),
  skills: Set<string> = new Set(), rules = ""): string {
  const agent = meta.agent || "lead";
  const host = meta.claimed_by || "?";
  const precedentsSection = agent === "chief-of-staff" || agent === "architect"
    ? `# Owner decision precedents (follow them; never re-ask a decided question)\n${precedents(25) || "(none yet)"}`
    : `# Owner decision precedents\nPast owner decisions are in ${P("decisions", "closed")}; read them when a related question comes up.`;
  const channelsSection = meta.channels
    ? `# Channels\nAssigned: ${meta.channels}. Keep these unless work belongs elsewhere (full list in ${P("channels")}).`
    : channelPrompt();
  // Prompt-cache friendly order: static prefix → semi-static middle → per-run dynamic suffix.
  const shared = `You are **${agentName(agent)}**, a permanent member of ${cfg.owner?.name ?? "the owner"}'s AI agent fleet, running headless on host \`${host}\`.
The fleet coordinates through the shared hub folder at ${ROOT} (tasks/, journal/, decisions/, agents/). Read it when you need context; you do not message other agents — you leave traces (commits in project repos, journal lines, follow-up tasks) that they pick up.
The hub folder is not a git repository: files you write there (reports/, memory) are synced to the cloud by the daemon after your run. Never git add/commit them, and never report a task as failed because the hub has no git metadata.

# Your profile
${readTail(P("agents", agent, "profile.md"))}

# Fleet-wide policy
${readPolicies(rules)}

# Output contract
${RESULT_SPEC()}

${TASK_BRIEF}

# External signature (MANDATORY)
Anything you post outside the hub — GitHub PR/issue/review comments, PR descriptions, Slack, Discord, email, OKR entries — must end with this exact line, after a blank line:
${signature(agent, host, cfg)}
Git commits you create must carry the trailer:  Agent: ${agent}
Outside the hub you are Noop: never use your agent name (${agentName(agent)}) or any other agent's name in GitHub text, commits or messages.
${mergePrompt(cfg)}
# Fleet roster (for follow-up routing)
${rosterLine()}

# Owner profile & principles
${readMemory(rules, { forJudge: false })}

# Your memory
${readTail(P("agents", agent, "memory.md"), 4000) || "(empty)"}

${precedentsSection}

${channelsSection}

# Recent fleet journal
${taskJournal(meta, 1, 1500) || "(empty)"}

# Resource budget
${resourceNote}

# Run deadline
${deadlinePrompt(limits)}

`;
  return `${unmentionSkills(shared, skills)}# Task ${meta.id}: ${meta.title}
Working directory: ${workspaceNote(meta, ROOT)}   Host capabilities: ${meta.host_caps ?? ""}
Priority: ${meta.priority}   Source: ${meta.source}

${body}

${approvalPrompt(meta.gate_override)}

${atFollowupLimit(meta, cfg) ? FOLLOWUP_LIMIT_NOTE : ""}
End your final reply with the single fenced \`\`\`json result block specified in # Output contract above.`;
}
const FOLLOWUP_LIMIT_NOTE = `

# Follow-up limit
This task is at the fleet's follow-up depth limit: followups you return (verification checks included) are not created, and "delegated" has nothing to wait for. Finish the work in this run. Name anything left that needs its own task in the summary instead of returning it as a followup, and never tell anyone a follow-up task was created.`;

function rosterLine(): string {
  return readdirSync(P("agents"), { withFileTypes: true }).filter((d) => d.isDirectory())
    .map((d) => {
      const prof = readIf(P("agents", d.name, "profile.md"), 100000);
      const first = prof.split("\n").find((l) => l.startsWith("# ")) ?? d.name;
      return `- \`${d.name}\` ${agentName(d.name)}: ${first.replace(/^# /, "")}`;
    }).join("\n");
}

/** workspace-write only covers the cwd and /tmp; agents also need project checkouts, scratch, the hub, its feed
 *  (where `noop notify` appends) and cargo's caches.
 *  `workDirs` is the owner's `[resources].work_dirs`: wherever they keep their repos, not only the default `~/work`. */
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
export function unmentionSkills(text: string, skills: Set<string>): string {
  // again until stable: dropping one `$` can join two tokens into a new name ("$a:$b" → "$a:b")
  for (let prev = ""; prev !== text;) [prev, text] = [text, text.replace(/\$+([A-Za-z0-9_:-]+)/g, (m, name) => (skills.has(name) ? name : m))];
  return text;
}

/** The skill names Codex can load for a run in `cwd`: user, system, admin and repo skills (`.agents/skills` and
 *  `.codex/skills` from the cwd up), and plugin skills, which are named `<plugin>:<skill>`.
 *  shortcut: reads the daemon's CODEX_HOME, not a rotated account's; pass that home here if their skills ever differ. */
const skillCache = new Map<string, { key: string; names: Set<string> }>();
export function codexSkillNames(cwd: string, codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex"), home = homedir()): Set<string> {
  const roots = [join(codexHome, "skills"), join(home, ".agents", "skills"), "/etc/codex/skills"];
  for (let d = resolve(cwd); ; d = dirname(d)) {
    roots.push(join(d, ".agents", "skills"), join(d, ".codex", "skills"));
    if (d === dirname(d)) break;
  }
  const cache = join(codexHome, "plugins", "cache"); // <marketplace>/<plugin>/<version>/skills/…/SKILL.md
  const ck = `${cwd}|${codexHome}|${home}`;
  const stamp = [...roots, cache].map((p) => { try { const st = statSync(p); return `${p}:${st.mtimeMs}:${st.size}`; } catch { return `${p}:-`; } }).join("|");
  const hit = skillCache.get(ck);
  if (hit?.key === stamp) return hit.names;
  const names = new Set<string>();
  const ls = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const walk = (dir: string, depth: number, prefix = "") => {
    for (const e of ls(dir)) {
      const p = join(dir, e.name);
      if (e.name === "SKILL.md") {
        let md = ""; try { md = readFileSync(p, "utf8"); } catch {} // one unreadable skill must not stop every prompt
        const front = md.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
        names.add(prefix + (front.match(/^name:[ \t]*["']?([A-Za-z0-9_:-]+)["']?[ \t]*$/m)?.[1] ?? basename(dir)));
      }
      else if (depth > 0 && (e.isDirectory() || e.isSymbolicLink())) walk(p, depth - 1, prefix);
    }
  };
  for (const r of roots) walk(r, 3);
  for (const m of ls(cache)) for (const p of ls(join(cache, m.name))) walk(join(cache, m.name, p.name), 5, `${p.name}:`);
  skillCache.set(ck, { key: stamp, names });
  return names;
}

/** Drop JSONC comments and trailing commas without touching string contents. */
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

/** Where the task runs and where scratch goes. Every Noop working copy lives under ~/.noop/work so the owner can
 *  delete them all at once; the owner's own checkouts (and the folders around them) are never written to. */
export function workspaceNote(meta: Record<string, string | undefined>, root = ROOT, platform: string = process.platform): string {
  const ws = meta.workspace || root;
  const repoLine = !meta.repo || !meta.workspace ? ws
    : !statSync(join(ws, ".git"), { throwIfNoEntry: false })?.isFile() // a linked worktree has a .git file, a clone a folder
    ? `${ws} — a folder for this task; Noop made no git worktree of ${meta.repo} in it. If you need the code and it is not there yet, clone it into this folder.`
    : `${ws} — your own git worktree of ${meta.repo}, made by Noop for this task (detached at the remote's default branch: fetch and create your branch here). The owner has their own checkout of it: never switch its branch, write files in it, or create worktrees or folders inside it or next to it (no \`../<repo>-x\`).`;
  return `${repoLine}   Scratch space (more checkouts, worktrees, logs, build targets): ~/.noop/work only — never the owner's source folders, never inside the hub folder ${root}, which syncs to the cloud. Name anything you add there after the task (e.g. ~/.noop/work/<repo>-${meta.id}, ~/.noop/work/${meta.id}-logs); if you need a second worktree, \`git worktree add ~/.noop/work/<repo>-${meta.id}-2\`. Remove extra worktrees (\`git worktree remove\`) once their branch is pushed and you return done; Noop removes the task's own workspace after the task closes.`
    + (usesTaskTmp(platform) ? ` Temporary files go in $TMPDIR (this task's own folder, removed after the task closes; \`mktemp\` uses it), never in /tmp: it is a small memory disk shared by every agent here, and once it is full their commands lose all output. Tell subagents the same.` : "");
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
    let all = "", buf = "";
    for await (const chunk of stream) {
      const t = dec.decode(chunk, { stream: true });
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
    let tail = "";
    for await (const chunk of stream) {
      tail = (tail + dec.decode(chunk, { stream: true })).slice(-64_000);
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
    timedOut = true; proc.kill();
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
    if (!slow && quiet) { stalled = limit; proc.kill(); }
  }, 30_000);
  const [raw, err] = await Promise.all([readOut(proc.stdout), readErr(proc.stderr)]);
  const code = await proc.exited;
  clearTimeout(timer);
  clearInterval(watch);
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
  try { opts?.onOutcome?.({ steps: act.steps, hadAssistantText: assistantText.trim().length > 0, exitCode: code }); } catch {}
  if (code) return `${out}${code === 137 ? KILLED : ""}\n[exit ${code}] ${err.slice(-2000)}`;
  if (err.trim() && !hasResultBlock(out) && (!out.trim() || classify(err) || networkBlocked(err)))
    return `${out}\n[stderr] ${err.slice(-2000)}`;
  return out;
}

/** True when `out` contains a valid structured task result block (fenced JSON or bare JSON object). */
export function hasResultBlock(out: string): boolean {
  const blocks = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) {
    for (const text of [b, repairJson(b)]) if (parsed(text)) return true;
  }
  const bare = out.match(/\{[\s\S]*\}/);
  if (bare && (parsed(bare[0]) ?? parsed(repairJson(bare[0])))) return true;
  return false;
}

/** True only when a failed task appears caused by the CLI/API itself, not an agent intentionally reporting `status: "failed"`. */
export function isCliFailure(out: string, res: Result): boolean {
  if (res.status !== "failed") return false;
  if (!hasResultBlock(out)) return true;
  return /(?:^|\n)(?:ERROR: |\[exit \d+\]|\[stderr\])|\[claude_error=|\[api_error_status=/m.test(out);
}

export function parseResult(out: string): Result {
  const blocks = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) {
    for (const text of [b, repairJson(b)]) {
      const r = parsed(text);
      if (r) return r;
    }
  }
  // codex (and others) sometimes end the reply with a bare JSON object instead of a fenced block
  const bare = out.match(/\{[\s\S]*\}/);
  if (bare) {
    const r = parsed(bare[0]) ?? parsed(repairJson(bare[0]));
    if (r) return r;
  }
  return { status: "failed", summary: `agent returned no result block. tail: ${out.slice(-300)}` };
}

const RESULT_STATUSES = new Set<string>(["done", "needs_decision", "failed", "delegated", "waiting"]);

function parsed(text: string): Result | null {
  try {
    const r = JSON.parse(text);
    // Reject non-result JSON payloads (e.g. stderr `AGY_ERROR: {"status":"RESOURCE_EXHAUSTED",...}`) so
    // callers see status="failed" and run classify() for quota cooldown and account failover.
    if (typeof r?.status !== "string" || !RESULT_STATUSES.has(r.status)) return null;
    // a model may omit the summary (e.g. a menu run that only dispatches followups); never show "undefined" to the owner
    if (typeof r.summary !== "string" || !r.summary.trim()) {
      const titles = Array.isArray(r.followups) ? r.followups.map((f: { title?: string }) => f?.title).filter(Boolean) : [];
      r.summary = titles.length ? `Dispatched ${titles.length}: ${titles.join("; ")}` : `(${r.status}, no summary)`;
    }
    return r;
  } catch { return null; }
}

/** Models occasionally put a literal line break, a bare `"` or a lone backslash inside a JSON string, or a stray word between members. Keep the text, make the block parseable.
 * A `"` inside a string is a stray quote unless the next non-space character can follow a value (`:`, `,`, `}`, `]`, end). */
function repairJson(json: string): string {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (escaped) { out += c; escaped = false; continue; }
    if (c === "\\") {
      // a lone backslash, e.g. a Windows path like `D:\`, is not a JSON escape: keep it as a literal backslash
      if (inString && !/["\\/bfnrtu]/.test(json[i + 1] ?? "")) { out += "\\\\"; continue; }
      out += c; escaped = true; continue;
    }
    if (c === '"') {
      if (!inString) { inString = true; out += c; continue; }
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      const next = json[j] ?? "";
      if (next === "" || next === "," || next === ":" || next === "}" || next === "]") { inString = false; out += c; }
      else out += '\\"';
      continue;
    }
    if (!inString && /[A-Za-z_]/.test(c)) {
      // a stray bare word between members (codex wrote `"…",\n tml "channels"` in T-2208) is noise: drop it,
      // keeping the JSON literals and a number's exponent
      const word = /^[A-Za-z_]+/.exec(json.slice(i))![0];
      if (/^(true|false|null)$/.test(word) || /[\d.]$/.test(out)) out += word;
      i += word.length - 1;
      continue;
    }
    if (inString && c === "\n") out += "\\n";
    else if (inString && c === "\r") out += "\\r";
    else if (inString && c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

/** A one-shot answer (router, judge) on Antigravity or Devin, which have no read-only flag: Antigravity headless
 *  without --dangerously-skip-permissions refuses every tool that needs a permission, and Devin runs under a hook
 *  that refuses every tool. Null for the other CLIs. */
/** The deadline of a one-shot call. SIGTERM first: acp-run then stops its agent CLI, which a SIGKILL to acp-run alone
 *  left running and holding the stderr pipe, so the reads below never ended. SIGKILL 5 s later, and 5 s after that
 *  `gaveUp` resolves, so the caller stops waiting on pipes a stray process still holds and its fallback and cleanup run. */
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
  const steps = roleChain(cfg, "planner").filter((s) => hostAllowsCli(cfg, s.cli) && which(s.cli));
  const anyUsable = steps.some((s) => accounts(cfg, s.cli).some((a) => usable(a, s.model)));
  const timeoutMs = (cfg.router?.timeout_seconds ?? 45) * 1000;
  let log = "";
  let result: any = null;
  for (const step of steps) {
    result = await onAccounts(cfg, step.cli, async (a) => {
      const { out, err } = await runOneShot({ cli: step.cli, model: step.model, prompt, cfg, account: a, timeoutMs, lowReasoning: true });
      log += `${step.cli}/${a.name} ${step.model}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { onFail?.(`${out}\n${err}`); return { result: null, output: `${out}\n${err}` }; }
    }, { onlyUsable: anyUsable, model: step.model });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}

/** One-shot structured call (used by the judge). Walks the judge's configured fallback chain in order. */
export async function ask(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  const steps = roleChain(cfg, "judge").filter((s) => hostAllowsCli(cfg, s.cli) && which(s.cli));
  const anyUsable = steps.some((s) => accounts(cfg, s.cli).some((a) => usable(a, s.model)));
  const timeoutMs = (cfg.judge?.timeout_minutes ?? 10) * 60_000;
  let log = "";
  let result: any = null;
  for (const step of steps) {
    result = await onAccounts(cfg, step.cli, async (a) => {
      const { out, err } = await runOneShot({ cli: step.cli, model: step.model, prompt, cfg, account: a, timeoutMs, lowReasoning: false });
      log += `${step.cli}/${a.name}${step.model ? ` ${step.model}` : ""}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
    }, { onlyUsable: anyUsable, model: step.model });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}
