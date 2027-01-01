import { plannerPins } from "./pins";import { existsSync } from "node:fs";import { type Cfg, P, _commitPush, _pull, hostCaps, journal, list, locked, matches, newTask, now, onlineWorkers, readDoc, workerDisabled, writeDoc } from "./core";import { judge, isReplyCard } from "./decisions";import { quickAsk } from "./runner";import { isMergeCard } from "./waits";import { join, resolve } from "node:path";import { judgeMayDecide } from "./autonomy";import { AGENT_CLIS, allowedClis, cliPolicy, cliHintPatch, fleetClis, normalizeRequires, TAG_GLOSSARY } from "./core";import { networkBlocked, reportNetworkBlock } from "./accounts";import { channelPrompt, channels, SLACK_SOURCE, taskChannels } from "./channels";
import { getRunning } from "./runtime-state";

// ------------------------------------------------------------------ idle → ask owner with a concrete menu
const inQuietHours = (cfg: Cfg) => {
  const q = cfg.idle?.quiet_hours as string | undefined; // "23:00-08:30"
  if (!q) return false;
  const [a, b] = q.split("-");
  const cur = new Date().toTimeString().slice(0, 5);
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
};

/** Did this task end in a decision card (open or already answered)? Decision cards carry the id of the task that raised them. */
const raisedDecision = (taskId: string) =>
  ["open", "closed"].some((dir) => list(P("decisions", dir)).some((p) => readDoc(p).meta.task === taskId));

/** Work the owner asked for (chat, CLI, follow-ups of a menu they picked from): proof they are around again. */
const ownerAsked = (m: Record<string, string>) => m.origin === "owner" || /^owner/.test(m.source ?? "");

export function maybeProposeNext(cfg: Cfg, host: string, state: Record<string, string>) {
  if (cfg.idle?.enabled === false || inQuietHours(cfg)) return;
  const queued = ["inbox", "active"].flatMap((f) => list(P("tasks", f), /^T-.*\.md$/))
    .map((p) => readDoc(p).meta).filter((m) => !m.parked);
  if (queued.length || getRunning() > 0) {
    delete state.idle_since;
    // The owner is back (sent work, or picked items from a card): the next menu needs no extra back-off.
    if (queued.some(ownerAsked)) delete state.idle_empty;
    return;
  }
  state.idle_since ??= new Date().toISOString();
  const idleMin = (Date.now() - Date.parse(state.idle_since)) / 60_000;
  if (idleMin < (cfg.idle?.after_minutes ?? 20)) return;
  // A channel nobody reads stays quiet: with this many cards already unanswered, one more menu is one more unread line.
  // Off by default (0); a fleet turns it on with [idle] max_open_cards = N. 2026-11-23: four open cards, none answered
  // in seven days, and the idle menu kept adding one every few hours.
  const maxOpen = cfg.idle?.max_open_cards ?? 0;
  if (maxOpen > 0 && list(P("decisions", "open"), /^[DP]-.*\.md$/).length >= maxOpen) return;
  // Re-offer after the latest unanswered menu's cooldown, regardless of filename order.
  const pendingMenu = list(P("decisions", "open")).map((p) => readDoc(p).meta)
    .filter((m) => m.kind === "menu")
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))[0];
  const cooldown = (cfg.idle?.cooldown_minutes ?? 180) * 60_000;
  if (pendingMenu && Date.now() - Date.parse(pendingMenu.created) < cooldown) return;
  const sinceLast = state.last_menu ? Date.now() - Date.parse(state.last_menu) : Infinity;
  if (sinceLast < 15 * 60_000) return;
  // The cooldown above only covers a menu card that is still open. A run that found nothing worth asking raises no card,
  // so without this the next run fires every 15 minutes, each one a full model run that again answers "nothing new".
  // Each further empty run in a row doubles the wait (cooldown, 2x, 4x, then at most daily) until the owner is back:
  // over a quiet weekend a fixed cooldown still meant ~5 full model runs a day that all answered "nothing new".
  const empty = !!state.last_idle_task && !raisedDecision(state.last_idle_task);
  const streak = Number(state.idle_empty ?? 0) || 0;
  const day = 24 * 60 * 60_000;
  if (empty && sinceLast < Math.min(cooldown * 2 ** streak, Math.max(cooldown, day))) return;
  if (cfg.idle?.mode === "explore") {
    // Owner 2026-11-25 (T-11170): an idle fleet finds its own work. The planner picks the next items from the team OKR
    // (memory/okr.md) and dispatches them as followups instead of asking the owner to choose from a menu.
    const agent = (cfg.idle?.agent as string | undefined) ?? "planner";
    const id = newTask("Plan and dispatch self-driven work (fleet idle)", `The fleet has been idle for ${Math.round(idleMin)} minutes.
Follow your profile: read memory/okr.md, memory/focus.md and the open work of each channel, pick the 1-4 highest-value items
that need no owner decision, and return them as followups (each with goal, acceptance criteria and evidence to bring back).
Do not send a menu. If nothing qualifies, return done with one line saying why.`,
      { agent, priority: "normal", source: "idle", extra: { kind: "explore" } });
    state.last_menu = new Date().toISOString();
    state.last_idle_task = id;
    // An explore run hands out followups rather than raising a card, so "no card" is not "nothing found": keep its old
    // fixed cooldown instead of growing the back-off.
    state.idle_empty = "0";
    journal(host, `💤 fleet idle ${Math.round(idleMin)}m → ${id} ${agent} planning self-driven work`);
    return;
  }
  const id = newTask("Propose next actions (fleet idle)", `The fleet has been idle for ${Math.round(idleMin)} minutes.
Build the owner's next-action menu per your profile. Return needs_decision only for candidates with new evidence or a prepared result that changes the owner's decision. If none qualify, return done with a brief no-change summary and no question, options, or followups; leave pending decisions unanswered.${pendingMenu ? `\nAn earlier menu ${pendingMenu.id} is still unanswered — assess what changed before offering a refresh.` : ""}`,
    { agent: "chief-of-staff", priority: "high", source: "idle", extra: { kind: "menu" } });
  state.last_menu = new Date().toISOString();
  state.last_idle_task = id;
  state.idle_empty = String(empty ? streak + 1 : 0);
  journal(host, `💤 fleet idle ${Math.round(idleMin)}m → ${id} chief-of-staff drafting a next-steps menu`);
}

export function stallKey(stall: string): string {
  return stall.replace(/[-+]?\d+(?:\.\d+)?/g, "#");
}

export function judgeShortCircuits(meta: Record<string, string>, cfg: Cfg): boolean {
  return cfg.judge?.enabled === false || meta.kind === "menu" || !!meta.config_patch || isMergeCard(meta) || isReplyCard(meta)
    || (!judgeMayDecide(cfg, meta.agent) && cfg.judge?.shadow === false);
}

/** True when a task's placement is already fully determined without an LLM planner call. */
export function canSkipPlan(meta: Record<string, string>, cfg: Cfg, onlineWorkerCount: number): boolean {
  const cliSet = (Boolean(meta.cli) && meta.cli !== "auto") || cliPolicy(meta, cfg) !== null;
  const channelsSet = Boolean(meta.channels) || meta.source === SLACK_SOURCE
    || /^routine:(evolve|evolve-deep|learn|daily-report|weekly-report)$/.test(meta.source ?? "");
  const hostSet = (Boolean(meta.host) && meta.host !== "any") || onlineWorkerCount <= 1 || Boolean(meta.requires);
  return cliSet && channelsSet && hostSet;
}

/** Stamp `planned` on inbox tasks whose routing needs no model call; returns how many changed. */
export async function fastPlanInbox(cfg: Cfg, host: string): Promise<number> {
  const workers = onlineWorkers(cfg);
  const candidates = list(P("tasks", "inbox"), /^T-.*\.md$/).map((p) => ({ p, ...readDoc(p) }))
    .filter((t) => t.meta.id && !t.meta.planned && canSkipPlan(t.meta, cfg, workers.length));
  if (!candidates.length) return 0;
  let n = 0;
  await locked(async () => {
    await _pull();
    const currentWorkers = onlineWorkers(cfg);
    for (const t of candidates) {
      if (!existsSync(t.p)) continue;
      const { meta, body } = readDoc(t.p);
      if (!meta.id || meta.planned || !canSkipPlan(meta, cfg, currentWorkers.length)) continue;
      writeDoc(t.p, { ...meta, planned: now() }, body);
      const clis = allowedClis(meta, cfg);
      journal(host, `🧭 ${meta.id} fast-planned: ${meta.requires || "any host"} · ${clis.join(" → ")}`);
      n++;
    }
    if (n) await _commitPush(`[${host}] fast-plan ${n} tasks`);
  });
  return n;
}

/** True when an inbox task still lacks `planned` after fastPlanInbox(). */
export function hasUnplannedInbox(): boolean {
  return list(P("tasks", "inbox"), /^T-.*\.md$/).some((p) => {
    const m = readDoc(p).meta;
    return !!m.id && !m.planned;
  });
}

/** AI placement for new tasks: which host capabilities a task needs (e.g. os:macos for iOS screenshots), which CLI
 *  fits it (Claude for hard engineering, Codex for routine work), and how hard it is. One call for the whole batch. */
let planning: Promise<number> | null = null;
/** One planner run at a time (a chat task plans at once, the tick plans the rest): a second caller waits for the first.
 *  Resolves to the number of tasks this LLM pass newly stamped planned (0 when none needed/answered). */
export function planInbox(cfg: Cfg, host: string): Promise<number> {
  planning ??= planNow(cfg, host).finally(() => { planning = null; });
  return planning;
}

/** The daemon's sleep between ticks; `wakeDaemon` ends it early (a chat task just planned: claim it now, not next minute). */
let wakeUp: (() => void) | null = null;
let wakePending = false;
export const wakeDaemon = () => { if (wakeUp) wakeUp(); else wakePending = true; };
export const nap = (ms: number) => {
  if (wakePending) { wakePending = false; return Promise.resolve(); }
  return Promise.race([Bun.sleep(ms), new Promise<void>((r) => { wakeUp = r; })]).finally(() => { wakeUp = null; });
};

export async function planNow(cfg: Cfg, host: string): Promise<number> {
  await fastPlanInbox(cfg, host);
  const todo = list(P("tasks", "inbox"), /^T-.*\.md$/).map((p) => ({ p, ...readDoc(p) })).filter((t) => t.meta.id && !t.meta.planned).slice(0, 12);
  if (!todo.length) return 0;
  const workers = onlineWorkers(cfg);
  const hosts = workers.map((h) => `- ${h.host}: ${h.caps.join(",")}`).join("\n");
  const clis = fleetClis([...workers.map((h) => h.caps), ...(!workerDisabled(cfg) ? [hostCaps(cfg)] : [])]);
  // the owner's CLI order per task (Settings → Members, Slack, Discord): the planner suggests, it may not override it
  const fixed = new Map<string, string[]>();
  for (const t of todo) {
    const own = cliPolicy(t.meta, cfg);
    if (own) fixed.set(t.meta.id, own);
  }
  const r = await quickAsk(`You place tasks for an AI agent fleet running on several machines.
For each task decide:
- channels: zero to three slugs from the channel goals below, or {"name":"...","goal":"..."} for a new work topic.
- requires: host capabilities it truly needs, comma-separated, from the hosts' caps below (e.g. "os:macos" for macOS builds
  or screenshots; "ios" for iOS simulators; "android" for an Android emulator; "os:windows|windows-vm" for Windows; "a|b" = either;
  "" when any host will do). Only require what the work cannot be done without, and only words some host below has;
  one single host must have all of them, including those the task already requires.
  A CLI tool is written "cli:<name>" (e.g. "cli:gh", "cli:cargo", "cli:bun"), never the bare name; the one exception is Docker, which hosts advertise as plain "docker".
  Tags: ${Object.entries(TAG_GLOSSARY).map(([k, d]) => `${k} = ${d}`).join("; ")}.
- cli: pick whichever installed CLI best fits the task from ${clis.join(", ") || "(unknown)"} (${clis.join(", ") || "none"}); any one may do engineering, debugging, reviews, triage or reports when it is installed.
  A suggestion only — never pick against an agent's fixed CLI below. Installed in this fleet: ${clis.join(", ") || "(unknown)"}; never suggest another.
- difficulty: "light" | "normal" | "hard".
  "light" ONLY for quick read-only checks, status lookups, routine triage, or tiny doc/config tweaks.
  "normal" for standard coding/PRs; "hard" for complex engineering/debugging.
${fixed.size ? `\nAgent CLI (the owner's setting — not yours to change):\n${[...fixed].map(([a, c]) => `- ${a}: fixed to ${c.join(" → ")} (leave cli out)`).join("\n")}\n` : ""}

${channelPrompt()}

Online hosts that can run tasks:
${hosts || "(none reported)"}

Tasks:
${todo.map((t) => `- ${t.meta.id} [agent ${t.meta.agent}${t.meta.requires ? `, already requires ${t.meta.requires}` : ""}]: ${t.meta.title} — ${t.body.slice(0, 500).replace(/\s+/g, " ")}`).join("\n")}

Reply with exactly one fenced json block: {"<task id>": {"requires": "", "cli": "claude" or omitted, "difficulty": "normal", "channels": []}, ...}`,
    cfg, P("logs", "runs", `plan-${Date.now()}.log`), (out) => { if (networkBlocked(out)) void reportNetworkBlock(cfg, host); });
  if (!r || typeof r !== "object") return 0; // planner unavailable: tasks run unplanned after plan_wait_minutes
  return await locked(async () => {
    await _pull();
    const currentWorkers = onlineWorkers(cfg);
    let planned = 0;
    for (const t of todo) {
      const v = r[t.meta.id];
      if (!v || !existsSync(t.p)) continue;
      const { meta, body } = readDoc(t.p);
      if (meta.planned) continue;
      let req = normalizeRequires([meta.requires ?? "", String(v.requires ?? "")].join(","));
      let soft = plannerPins(meta.requires, req);
      // A physical host named by the planner must be able to claim the whole task.
      if (soft.length && !currentWorkers.some((h) => matches({ ...meta, requires: req }, h.caps))) {
        req = req.split(",").filter((r) => !soft.includes(r)).join(",");
        soft = [];
      }
      const per = cliPolicy(meta, cfg);
      const hint = typeof v.cli === "string" && AGENT_CLIS.includes(v.cli) ? v.cli : "";
      const channelSlugs = taskChannels(meta, v.channels);
      writeDoc(t.p, { ...meta, channels: channelSlugs, requires: req, ...(soft.length ? { soft_pins: soft.join(",") } : {}),
        ...cliHintPatch(meta, per, v.cli, clis),
        ...(v.difficulty === "hard" ? { difficulty: "hard" } : v.difficulty === "light" ? { difficulty: "light" } : {}), planned: now() }, body);
      // what will actually run — plus the planner's raw answer when the owner's policy overruled it, so it stays traceable
      const run = allowedClis(readDoc(t.p).meta, cfg);
      journal(host, `🧭 ${t.meta.id} planned: ${req || "any host"} · ${run.join(" → ")}${hint && hint !== run[0] ? ` (planner said ${hint})` : ""}`);
      planned++;
    }
    if (planned > 0) await _commitPush(`[${host}] plan ${planned} tasks`);
    return planned;
  });
}
