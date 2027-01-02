// Agent prompt construction, result schema and Codex skill mention handling (split out of runner.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { TASK_BRIEF } from "../app/genui/prompt";
import { FLAGS_PER_DAY } from "./briefing";
import type { WaitReason } from "./waits";
import { usesTaskTmp } from "./tasktmp";
import { type Cfg, P, ROOT, L, agentName, atFollowupLimit, precedents, readIf, readMemory, readPolicies, readTail, signature, taskJournal } from "./core";
import { approvalPrompt } from "./gates";
import { mergePrompt } from "./merge";
import { channelPrompt } from "./channels";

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
  /** The pull requests this run worked on; kept on the task as `prs` (addTaskPrs). */
  prs?: unknown[];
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
  "wait_kind": "waiting only: human when it waits on a person (the owner merging, publishing, answering) — then it wakes only on an event, never on a timer; ci for machines (CI, deploys); event for days-long external events (a stable release, someone else merging) — wakes when wait_check changes, else once a day or at wait_until",
  "wait_reason": "person" | "machine" | "ci" | "task" | "time",   // waiting only, required: what is missing. person = someone has to approve, answer, merge, review or release; machine = a host, device, simulator or bench slot that is off, locked or busy; ci = CI or a deploy; task = another Noop task's result; time = nothing outside, your own time ran out or a set time has to pass. With time you go on in about 5 minutes whatever wait_kind says: leave wait_check out, unless something you started is still running (then the check watches that, not your notes or the PR) or a set time has to pass (then give wait_until). For the others wait_kind decides when you wake",
  "wait_until": "optional, for wait_kind event or wait_reason time: ISO date the event is expected (e.g. the next release day) or the set time; the latest fallback wake-up",
  "wait_minutes": 15,   // waiting only: latest time to wake you to check again (5-120)
  "wait_check": "waiting only: quick read-only shell command whose exit code changes when the wait is over, e.g. gh pr checks 123 -R o/r (exits 8 while pending); daemon runs it every few minutes and wakes you as soon as it changes",
  "summary": "1-3 sentences: what you did/found (links to PRs, commits, files). For needs_decision this is all the owner reads before choosing: say what the PR/change does and what is at stake and the facts they need to choose (not why it needs them, they know)",
  "question": "needs_decision only: one short sentence (under 30 characters) naming the PR/change and what to decide, e.g. ${L("gpui-fast #97 (faster scrolling): take the new API?", "gpui-fast #97 滚动提速：收新接口吗？")}; several cards appear in a row, so never wording that fits another card with only the number changed; name PRs/issues with their full URL in summary and options",
  "options": ["A: <recommended> — consequence", "B: ... — consequence"],
  "recommendation": "A",
  "about": ["slower", "visible"],   // needs_decision only, omit what does not apply. "slower": asks to accept a case that is slower or uses more memory; summary then gives peak memory and main-against-main variation. "visible": owner would see a change on screen; attach the same scene before and after. A card lacking these comes back once
  "prs": ["https://github.com/o/r/pull/12"],   // every pull request this task opened, pushed to, reviewed, merged or closed, not ones only mentioned: the PR's page shows this task's conversation; [] when none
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
