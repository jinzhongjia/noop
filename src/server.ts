// Hub server: runs inside the primary daemon. The chat API and media only: the web client is the Worker's.
// Listens on 127.0.0.1 by default; `[server] host` opens it to a LAN or tailnet (e.g. `tailscale serve --bg 8787`).
//
// API (Bearer token = [server].token in config.local.toml):
//   GET  /api/feed?since=<iso>            → { events: Event[] }        chat timeline (newest last)
//   GET  /api/stream                      → WebSocket, pushes Event JSON as it happens
//   POST /api/messages {text, reply_to?, attachments?}  → owner message: answers D-/P-/L- ids, otherwise becomes a task for `lead`
//   POST /api/uploads (multipart file)    → { url }   (the owner's images for a message: image/*, ≤ 10 MB)
//   GET  /api/status                      → queue, decisions, hosts, accounts
//   POST /api/slack/check                → Settings → Slack → Check: tokens, scopes and channels, asked of Slack
//   POST /api/media (multipart file)      → { url }   (workers upload screenshots/recordings here)
//   GET  /media/<file>                    → attachment
//   GET  /api/files/list?prefix=  · GET /api/files/read?path=   → read-only rules & memory (same shape as the Worker)
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { hubFetch } from "./hub";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "./integrity";
import type { ServerWebSocket } from "bun";
import { type AccountInfo, type LoginRequest, LOGIN_FILE, accountsInfo, handleLoginAction } from "./accounts";
import { refreshAllQuotas } from "./quota";
import { loadModelCatalog, refreshModelCatalogs } from "./models";
import { cliCommand, startModel } from "./runner";
import { type Cfg, type FallbackStep, AGENT_CLIS, DATA, FALLBACK_ROLES, HOME_DIR, JOURNAL_DAY, L, P, _commitPush, _pull, hm, isEnglish, allowedClis, awayHosts, cleanFallbackSteps, configuredWorkDirs, defaultFallbacks, effectiveFallbacks, executionClis, fileId, fleetClis, hostName, hostPriority, normalizeWorkDirList, ownerTags, sanitizeWorkDirs, TAG_GLOSSARY, locked, list, loadConfig, onlineHosts, readDoc, watchClis, which } from "./core";
import { mediaResponse, ownerAttachments, sniffImage, uploadId, uploadProblem } from "../cloud/src/uploads";
import { timingSafeEqual } from "node:crypto";
import { readable, validPath } from "../cloud/src/files";
import { channelDigest, channelsView, parseTaskBody, taskHistory, taskInfo, taskPrs } from "../cloud/src/tools";
import { channels, updateChannel } from "./channels";
import { starredTasks, starTask, TASK_ID } from "./stars";
import { localStore } from "./brain";
import { type Brief, briefFeedback } from "./briefing";
import { localSecretList, localSecretPut } from "./secrets";
import { checkSlack, OLD_MARK, SLACK_MANIFEST, slackOn, slackStatus } from "./slack";
import { DISCORD_PERMISSIONS, discordRules, discordStatus } from "./discord";
import { type McpServer, mcpProblem, mcpServers } from "../app/mcp-servers";
import {
  configuredPrRepos,
  defaultMergeMethodOf,
  dispatchPrAction,
  getPrSnapshot,
  githubSettingsPatch,
  hydratePrDetail,
  onPrsChanged,
  ownerEditPrTitle,
  ownerMergePr,
  ownerOverridePr,
  refreshPrSnapshot,
  syncPrReposWithConfig,
} from "./prs";
import { isCardReply } from "../app/genui/reply";

export type Event = {
  id: string; ts: string; from: string; kind: "notice" | "decision" | "menu" | "proposals" | "login" | "owner" | "system";
  text: string; ref?: string; client_id?: string; options?: string[]; attachments?: string[];
  /** Said inside a task's own conversation: shown on the task page, not in the main channel. */
  thread?: boolean;
  /** Said in a channel (its slug): shown in that channel only, never in the main chat. */
  channel?: string;
  /** In the owner's Briefing (src/briefing.ts): why this conclusion is worth reading. */
  brief?: Brief;
  /** Why the card `ref` was withdrawn: nothing is left to answer. */
  withdrawn?: string;
};

export const MEDIA = join(DATA, "..", "media");
const FEED_DIR = join(DATA, "..", "feed"); // primary-local (next to the data repo), append-only JSONL per day
/** `status`: the client asked for dashboard frames (?v=2), as the web client always does. */
type Sock = ServerWebSocket<{ status?: boolean }>;
const sockets = new Set<Sock>();
/** Owner clients that asked for status frames get the dashboard pushed, as the Cloudflare hub does; without it their
 * badge and "waiting for you" list would only change on reconnect. Change-detected, so a quiet hub sends nothing. */
const STATUS_PUSH_MS = 5_000;
let statusPushed = "";
let statusTimer: ReturnType<typeof setInterval> | null = null;
function pushPrs() {
  const watching = [...sockets].filter((ws) => ws.data?.status);
  if (!watching.length) return;
  const s = JSON.stringify({ $prs: getPrSnapshot() });
  for (const ws of watching) try { ws.send(s); } catch {}
}
onPrsChanged(() => pushPrs());
function pushStatus(force = false) {
  const watching = [...sockets].filter((ws) => ws.data?.status);
  if (!watching.length) {
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
    statusPushed = "";
    return;
  }
  const s = JSON.stringify({ $status: status() });
  // A client that just connected has never seen statusPushed (the last change any client saw), so its first frame
  // must be unconditional: otherwise a second phone or a test that opens right after another watcher waits forever
  // for a change that is not coming.
  if (!force && s === statusPushed) return;
  statusPushed = s;
  for (const ws of watching) try { ws.send(s); } catch { /* the socket is going away */ }
}
type Inbound = { id: string; answer: string; source: string };
/** Answers the daemon has yet to handle live on disk (primary-local, next to the feed): kept in memory, an answer
 * that came in just before a restart was lost with no receipt, and its card stayed open. */
const INBOUND = join(DATA, "..", "inbound.json");
const queue = (items: Inbound[]) => items.length ? writeFileAtomic(INBOUND, JSON.stringify(items)) : rmSync(INBOUND, { force: true });
let answerCame: (() => void) | null = null;
/** Called after every queued answer, so the daemon can handle it now instead of at its next tick. */
export const onAnswer = (fn: () => void) => { answerCame = fn; };
const enqueue = (r: Inbound) => { queue([...pendingInbound(), r]); answerCame?.(); };
/** A chat message goes to the chat brain (src/brain.ts), which replies and acts through noop's tools. `reply`: the task
 * whose message the owner replied to ("T-0125"), or whose page they wrote on; `answered`: the decision the owner answered
 * moments ago (the message may change that answer); `sentAt`: when the owner sent it (for latency). */
type OwnerTask = (text: string, o: { reply?: string; answered?: string; sentAt?: string; thread?: boolean; channel?: string }) => Promise<void>;
let ownerTask: OwnerTask | null = null;

const today = () => new Date().toLocaleDateString("sv-SE");

let mirror: ((e: Event) => void) | null = null; // cloud bridge: copies primary events to the Cloudflare hub
export const setMirror = (fn: (e: Event) => void) => { mirror = fn; };

export function appendEvent(e: Omit<Event, "id" | "ts"> & Partial<Pick<Event, "id" | "ts">>, opts: { mirror?: boolean } = {}): Event {
  mkdirSync(FEED_DIR, { recursive: true });
  const ev: Event = { id: crypto.randomUUID(), ts: new Date().toISOString(), ...e };
  // results and cards of work started in a channel are not tagged with it: they show in the main chat, and the
  // channel's digest picks them up through its task refs (the owner reads conclusions in the main chat, 2026-11-26)
  if (opts.mirror !== false) mirror?.(ev);
  appendFileSync(join(FEED_DIR, `${today()}.jsonl`), JSON.stringify(ev) + "\n");
  if (feedRing) {
    feedRing.push(ev);
    if (feedRing.length > FEED_RING_MAX) feedRing.splice(0, feedRing.length - FEED_RING_MAX);
  }
  if (ev.kind === "owner" && ev.client_id) ownerClientIds.set(ev.client_id, ev);
  for (const ws of sockets) try { ws.send(JSON.stringify(ev)); } catch {}
  return ev;
}

const FEED_RING_MAX = 5000;
let feedRing: Event[] | null = null;
/** In-memory rolling window of recent feed events, seeded once from the day files and kept in sync by appendEvent. */
function ensureFeedRing(): Event[] {
  if (feedRing) return feedRing;
  const out: Event[] = [];
  try {
    if (existsSync(FEED_DIR)) {
      const files = readdirSync(FEED_DIR).filter((f) => f.endsWith(".jsonl")).sort().slice(-7);
      for (const f of files) for (const l of readFileSync(join(FEED_DIR, f), "utf8").split("\n")) {
        if (!l.trim()) continue;
        try { out.push(JSON.parse(l) as Event); } catch {}
      }
    }
  } catch {}
  feedRing = out.slice(-FEED_RING_MAX);
  return feedRing;
}
const ownerClientIds = new Map<string, Event>();
export function feedEventByClientId(clientId: string): Event | undefined {
  const ring = ensureFeedRing();
  const hit = ownerClientIds.get(clientId);
  if (hit) return hit;
  for (const e of ring) if (e.kind === "owner" && e.client_id === clientId) { ownerClientIds.set(clientId, e); return e; }
  return undefined;
}

export function feed(since?: string, limit = 300): Event[] {
  const ring = ensureFeedRing();
  const evs = since ? ring.filter((e) => e.ts > since) : ring;
  return evs.slice(-limit);
}

/** The channel's last few hours as plain lines, oldest first: what a new chat message ("不行", "这个细节记下来") refers to.
 * The message being handled (the owner's last event, `text`) is left out. */
export function recentChat(text = "", opts: { limit?: number; hours?: number; channel?: string } = {}): string[] {
  const since = new Date(Date.now() - (opts.hours ?? 6) * 3600_000).toISOString();
  let evs = feed(since, 2000).filter((e) => e.kind !== "login" && e.text?.trim() && (e.channel ?? "") === (opts.channel ?? "")).slice(-200);
  const last = evs.at(-1);
  if (last?.from === "owner" && last.text.trim() === text.trim()) evs = evs.slice(0, -1);
  return evs.slice(-(opts.limit ?? 12)).map((e) => {
    const who = e.from === "owner" ? "owner" : e.from;
    const t = e.text.length > 700 ? `${e.text.slice(0, 700)}…` : e.text;
    return `[${hm(e.ts)}] ${who}${e.ref ? ` (${e.ref})` : ""}: ${t.replace(/\n+/g, " ⏎ ")}`;
  });
}


/** Replies the daemon should process (same shape as Slack/Discord replies), oldest first; they stay queued until
 * `ackInbound(n)` drops the first n once handled, so a restart in between hands them to the next daemon. */
export function pendingInbound(): Inbound[] {
  try { return JSON.parse(readFileSync(INBOUND, "utf8")); } catch { return []; }
}
export const ackInbound = (n: number) => queue(pendingInbound().slice(n));
/** A decision answer from the chat brain: an open card is answered; one answered minutes ago is amended. */
export function answerFromChat(id: string, answer: string, amend: boolean) {
  enqueue({ id, answer, source: amend ? "chat-amend" : "chat" });
  if (!amend) lastAnswer = { id, at: Date.now() };
}

/** Store a local file as media; returns a server-relative URL. */
export function storeMedia(path: string): string {
  mkdirSync(MEDIA, { recursive: true });
  const name = `${Date.now()}-${basename(path).replace(/[^\w.\-]/g, "_")}`;
  writeFileSync(join(MEDIA, name), readFileSync(path));
  return `/media/${name}`;
}

/** Workers (not primary) upload media to the primary server. */
export async function uploadMedia(path: string, cfg: Cfg): Promise<string | null> {
  const url = cfg.server?.url;
  if (!url) return null;
  const fd = new FormData();
  fd.append("file", Bun.file(path), basename(path));
  try {
    const r = await hubFetch(cfg, `${url.replace(/\/$/, "")}/api/media`, { method: "POST", body: fd });
    if (!r.ok) { console.error(`uploadMedia ${url}: HTTP ${r.status}`); return null; }
    return ((await r.json()) as any).url;
  } catch (e) {
    console.error(`uploadMedia ${url}: ${e}`);
    return null;
  }
}

/** Workers forward events to the primary so the chat timeline is complete. */
export async function forwardEvent(e: Omit<Event, "id" | "ts">, cfg: Cfg) {
  const url = cfg.server?.url;
  if (!url) return false;
  try {
    const r = await hubFetch(cfg, `${url.replace(/\/$/, "")}/api/events`, {
      method: "POST", body: JSON.stringify(e), headers: { "Content-Type": "application/json" },
    });
    if (!r.ok) { console.error(`forwardEvent ${url}: HTTP ${r.status}`); return false; }
    return true;
  } catch (e) {
    console.error(`forwardEvent ${url}: ${e}`);
    return false;
  }
}

/** Journal lines filed under each task id (single pass over the last two day files). */
function journalIndex(): Map<string, string[]> {
  const idx = new Map<string, string[]>();
  const dir = P("journal");
  if (!existsSync(dir)) return idx;
  const files = readdirSync(dir).filter((f) => JOURNAL_DAY.test(f)).sort().slice(-2);
  for (const f of files) for (const l of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
    if (!l.startsWith("- ")) continue;
    const line = `${f.slice(0, 10)} ${l.slice(2)}`;
    const ids = new Set<string>();
    for (const m of l.matchAll(/\b[A-Z]-[A-Z]?\d{3,}\b/g)) ids.add(m[0]);
    for (const id of ids) { const arr = idx.get(id); if (arr) arr.push(line); else idx.set(id, [line]); }
  }
  return idx;
}
let journalStampCache = { stamp: "", at: 0 };
function journalStamp(): string {
  if (Date.now() - journalStampCache.at < 1000 && journalStampCache.stamp) return journalStampCache.stamp;
  const dir = P("journal"), parts: string[] = [];
  try {
    for (const f of readdirSync(dir).filter((n) => JOURNAL_DAY.test(n)).sort().slice(-2)) {
      try { const st = statSync(`${dir}/${f}`); parts.push(`${f}:${st.mtimeMs}:${st.size}`); } catch {}
    }
  } catch {}
  journalStampCache = { stamp: parts.join("|"), at: Date.now() };
  return journalStampCache.stamp;
}
/** Journal lines (kept for callers that need the raw list). */
function journalLines(): string[] {
  const dir = P("journal");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => JOURNAL_DAY.test(f)).sort().slice(-2);
  return files.flatMap((f) => readFileSync(`${dir}/${f}`, "utf8").split("\n").filter((l) => l.startsWith("- ")).map((l) => `${f.slice(0, 10)} ${l.slice(2)}`));
}

/** Journal lines' leading marks → a step kind the app draws with its own icon. */
const STEP_KINDS: [string[], string][] = [
  [["💬"], "chat"], [["▶"], "start"], [["✅", "✔"], "done"], [["❌", "💥"], "fail"], [["⏸", "📨"], "decision"],
  [["↻", "♻️", "🔁", "↩️"], "retry"], [["↳"], "followup"], [["🧩"], "delegated"], [["⚖️", "👤"], "judge"], [["✏️"], "edit"],
];

/** What the app shows for a task: its request, state, timeline and results. */
export function taskView(path: string, state: string, log: string[]) {
  const { meta: m, body } = readDoc(path);
  const { request, runs } = parseTaskBody(m.title, body);
  const steps = log.filter((l) => l.includes(` ${m.id} `) || l.endsWith(` ${m.id}`)).slice(-12)
    .map((l) => {
      const x = l.match(/^(\S+) (\d\d:\d\d) `([^`]+)` (.*)$/);
      if (!x) return { text: l };
      const raw = x[4].trim();
      const lead = raw.match(/^[^\p{L}\p{N}\[(`]+/u)?.[0]?.trim() ?? "";
      const kind = STEP_KINDS.find(([marks]) => marks.some((m) => lead.startsWith(m)))?.[1] ?? "note";
      const text = raw.slice(lead.length).replace(new RegExp(`^${m.id}\\b[:：]?\\s*`), "").trim();
      return { day: x[1], time: x[2], host: x[3], kind, text };
    });
  if (state === "waiting" && (m.wake_at || m.wait_kind)) state = "parked"; // waiting on something slow (CI, a release), not on sub-tasks
  // queued, but no online machine can run it (a task that needs Windows while none is up): it waits for one, not for a turn
  const needs = state === "inbox" && m.parked && m.requires ? String(m.requires) : undefined;
  if (needs) state = "nohost";
  return { id: m.id, title: m.title, agent: m.agent, host: m.claimed_by, state, needs, waiting_on: m.waiting_on, wake_at: m.wake_at, started: m.started, created: m.created, cli: m.cli_used, model: m.model,
    finished: m.finished, updated: m.finished ?? m.started ?? m.created, attempt: m.attempt, decision: m.decision, request, runs, steps, prs: taskPrs(m, runs.at(-1)?.summary) };
}

type TaskView = ReturnType<typeof taskView>;

const viewCache = new Map<string, { key: string; view: TaskView }>();
/** Parsed task view cached by file stamp, state and journal stamp (the daemon polls status every few seconds). */
function cachedTaskView(path: string, state: string, log: string[], jstamp: string): TaskView {
  let stamp = "";
  try { const st = statSync(path); stamp = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`; } catch {}
  const key = `${stamp}|${state}|${jstamp}`;
  const hit = viewCache.get(path);
  if (hit?.key === key) return hit.view;
  const view = taskView(path, state, log);
  if (viewCache.size > 4000) viewCache.clear();
  viewCache.set(path, { key, view });
  return view;
}

const taskStore = () => localStore({ acts: {}, status: () => ({}), feed: () => [] });

/** Per host: what it runs now, what it finished lately, and (for this machine) its AI accounts. */
/** The fleet's primary: the one [fleet] primary names, else this machine (only the primary serves the API). */
const primaryHost = (cfg: Cfg | null) => String(cfg?.fleet?.primary ?? "") || (cfg ? hostName(cfg) : "");

const capOf = (caps: string[], prefix: string) => caps.find((c) => c.startsWith(prefix))?.slice(prefix.length);

function hostViews(active: TaskView[], finished: TaskView[], cfg: Cfg | null = null, knownHosts: ReturnType<typeof onlineHosts> | null = null) {
  if (cfg === null) { try { cfg = loadConfig(); } catch {} }
  const me = cfg ? hostName(cfg) : "";
  const primary = primaryHost(cfg);
  const ran = (t: TaskView, h: string) => t.host === h || t.runs.some((r) => r.host === h);
  // every machine reports the models its CLIs expose in its heartbeat; this machine's catalog is read live
  const localModels = (() => { try { const m = loadModelCatalog(join(HOME_DIR, "run", "models.json")); return Object.keys(m).length ? m : undefined; } catch { return undefined; } })();
  return (knownHosts ?? onlineHosts(cfg ?? {})).map((h) => ({
    ...h,
    primary: h.host === primary,
    os: capOf(h.caps, "os:"),
    arch: capOf(h.caps, "arch:"),
    clis: h.caps.filter((c) => c.startsWith("cli:")).map((c) => c.slice(4)),
    // every machine reports its own accounts in its heartbeat; this machine's are read live
    accounts: (() => { try {
      const list = (cfg && h.host === me ? accountsInfo(cfg) : (h.accounts ?? [])) as AccountInfo[];
      return cfg ? list.map((a) => ({ ...a, model: startModel(a.cli, cliCommand(a.cli, cfg!)) })) : list;
    } catch { return undefined; } })(),
    ...(h.host === me ? (localModels ? { models: localModels } : {}) : h.models ? { models: h.models } : {}),
    running: active.filter((t) => t.host === h.host).map((t) => ({ id: t.id, title: t.title, agent: t.agent, started: t.started, activity: h.activity?.[t.id] })),
    recent: finished.filter((t) => ran(t, h.host)).slice(0, 8).map((t) => ({ id: t.id, title: t.title, state: t.state, finished: t.finished ?? t.updated })),
  }));
}

export function status() {
  let cfg: Cfg;
  try { cfg = loadConfig(); } catch { cfg = {}; }
  const beats = (() => { try { return onlineHosts(cfg); } catch { return []; } })();
  const logIndex = journalIndex(), jstamp = journalStamp();
  const view = (p: string, folder: string) => cachedTaskView(p, folder, idLines(logIndex, p), jstamp);
  const count = (f: string) => list(P("tasks", f), /^T-.*\.md$/).length;
  // a running task carries its agent's latest sign of life (from the heartbeat of the machine running it)
  const active = list(P("tasks", "active"), /^T-.*\.md$/).map((p) => view(p, "active"))
    .map((t) => ({ ...t, activity: beats.find((h) => h.host === t.host)?.activity?.[t.id] }));
  // finished folders grow forever: only the newest few by mtime can reach `recent` (12 + open tasks), so stat first
  const finishedPaths = (folder: string, keep: number) => list(P("tasks", folder), /^T-.*\.md$/)
    .map((p) => { let m = 0; try { m = statSync(p).mtimeMs; } catch {} return { p, folder, m }; })
    .sort((a, b) => b.m - a.m).slice(0, keep);
  const others = [
    ...finishedPaths("done", 24), ...finishedPaths("failed", 24),
    ...["blocked", "waiting", "inbox"].flatMap((f) => list(P("tasks", f), /^T-.*\.md$/).map((p) => ({ p, folder: f }))),
  ].map(({ p, folder }) => view(p, folder))
    .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
  return {
    tasks: Object.fromEntries(["proposed", "inbox", "active", "waiting", "blocked", "failed", "done"].map((f) => [f, count(f)])),
    active,
    // every open task (queued, waiting on sub-tasks or something slow, blocked) and the newest finished ones; a task copied in two folders mid-sync shows once, as running
    recent: (() => {
      const rest = others.filter((t) => !active.some((a) => a.id === t.id));
      const open = rest.filter((t) => ["inbox", "nohost", "waiting", "parked", "blocked"].includes(t.state));
      return [...open, ...rest.filter((t) => !open.includes(t)).slice(0, 12)].sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
    })(),
    decisions: list(P("decisions", "open")).map((p) => { const m = readDoc(p).meta; return { id: m.id, kind: m.kind ?? "decision", question: m.question, held: !!m.held, task: m.task }; }),
    /** The tasks the owner starred, however old: the snapshot's own lists only hold the newest finished ones. */
    stars: starredTasks([...active, ...others]),
    channels_revision: Bun.hash(JSON.stringify(channels())).toString(36),
    hosts: hostViews(active, others.filter((t) => t.state === "done" || t.state === "failed"), cfg, beats),
    /** Machines seen lately that are offline now; what they last reported about work is not true any more, so it stays out. */
    away: (() => { try { return awayHosts(new Set(beats.map((h) => h.host))).map(({ host, caps, seen, hw }) => ({ host, caps, seen, hw, os: capOf(caps, "os:"), arch: capOf(caps, "arch:") })); } catch { return []; } })(),
  };
}
const idLines = (idx: Map<string, string[]>, path: string) => idx.get(fileId(path)) ?? [];

// ---------------------------------------------------------------- settings (UI-adjustable, shared via data repo)
const SETTABLE = ["clis", "autonomy", "routines", "host", "idle", "judge", "resources", "notify_prefs", "commands", "media_days", "mcp_servers", "fleet", "slack", "discord", "fallbacks", "github"]; // fallbacks: { chat, execution, planner, judge }; github: repos & default_merge_method; whitelisted top-level keys

/** What an agent is for, from its profile's first line: "# Name (中文名) — what it does". */
/** Chinese titles and one-liners for the built-in roles (a profile's own Chinese "(标题)" and text still win where present). */
const ROLE_ZH: Record<string, { title: string; about: string }> = {
  apprentice: { title: "学徒", about: "从你自己的 AI 会话里学习你怎么做事、怎么判断、偏好什么" },
  architect: { title: "团队架构师", about: "持续调整这个团队的规则、提示词、记忆和角色，贴合你真实的工作" },
  "chief-of-staff": { title: "幕僚长", about: "团队空闲时给你列出可以直接开干的下一步选项" },
  planner: { title: "规划", about: "按团队 OKR 主动找事、派探索任务，带着验证过的方案来找你" },
  dispatcher: { title: "分诊调度", about: "扫描所有进来的信号，拆成任务交给对应成员" },
  lead: { title: "负责人", about: "任务的默认负责人，决定一件事需要走多少流程" },
  "ops-watcher": { title: "线上值守", about: "盯线上告警和 CI 健康" },
  "oss-triage": { title: "开源社区", about: "处理你的开源项目里的 issue" },
  "release-manager": { title: "发布", about: "版本号、CHANGELOG、Homebrew 和软件包发布" },
  reporter: { title: "日报 / 周报", about: "根据日志、提交和 GitHub 动态写日报、周报和 OKR 进展" },
  reviewer: { title: "PR 审查", about: "仔细审查并实际验证你项目上的 PR，尤其是别人提的" },
  "rust-maintainer": { title: "Rust 维护", about: "维护团队的 Rust 项目" },
};
const hasHan = (s?: string) => !!s && /\p{Script=Han}/u.test(s);

export function agentRole(agent: string): { title?: string; about?: string } {
  const p = P("agents", agent, "profile.md");
  const head = existsSync(p) ? (readFileSync(p, "utf8").split("\n").find((l) => l.startsWith("# ")) ?? "") : "";
  const m = head.match(/^#\s+(.+?)\s*(?:\(([^)]+)\))?\s*(?:[—–-]+\s*(.+))?$/);
  const zh = ROLE_ZH[agent];
  const title = m ? (m[2] ?? m[1]).trim() : undefined;
  const about = m?.[3]?.trim();
  if (isEnglish()) return { title: m?.[1]?.trim(), about };
  return {
    title: hasHan(title) ? title : (zh?.title ?? title),
    about: hasHan(about) ? about : (zh?.about ?? about),
  };
}

/** What each built-in routine does, for the settings page (a routine's own `desc` in config.toml wins). */
const ROUTINE_DESC: Record<string, string> = {
  "triage-inbound": "扫描 GitHub 通知、待你审的 PR、指派给你的 issue 和 CI 失败，拆成任务交给对应成员",
  "uptime-watch": "查看线上可用性告警，按升级规则处理",
  "pr-review": "审查 Core 仓库里还没审过的 PR，每次最多 3 个",
  "own-prs-ci": "让你自己的 PR 保持可合并：解冲突、修 CI、改掉明显的评审意见",
  "nightly-health": "在最新 main 上跑 cargo check / test，发现回归就建任务",
  "macos-check": "在 macOS 上构建并测试 Core 仓库，报告平台相关的失败",
  "daily-report": "根据日志、提交和 GitHub 动态写当天的日报",
  "weekly-report": "按 OKR 起草本周周报，正式提交前先问你",
  "focus-check": "核对你的关注点：哪些继续、哪些已完成、哪些该新增",
  "learn-ceo": "每台机器从本机的 Claude / Codex / OpenCode 会话里学习你的做事方式和判断",
  evolve: "回顾最近 7 天，调整团队的规则、提示词和记忆",
  "evolve-deep": "回顾最近 30 天，重写各成员的设定，提议新角色",
  "release-monday": "周一发布：按发布清单推进各项目发布，每个关口找你确认",
  "release-wednesday": "周三发布：准备好发布材料，发布前问你一次",
};
const routineDesc = (r: any) =>
  String((isEnglish() ? (r.builtin ? undefined : r.desc) : r.desc ?? ROUTINE_DESC[r.name]) ?? String(r.prompt ?? "").split(/(?<=[.。])\s/)[0].slice(0, 120)).trim() || undefined;

/** The Slack rules the app may set: tokens are shared keys (Settings → Slack), never settings that sync. `full` fills
 *  in the defaults for the view. */
function slackRules(v: any, full = false) {
  const o: Record<string, unknown> = {};
  if (full) o.enabled = slackOn(v);
  else if (typeof v?.enabled === "boolean") o.enabled = v.enabled;
  if (Array.isArray(v?.channels)) o.channels = v.channels.map(String).filter((c: string) => /^[A-Z0-9]{6,15}$/.test(c)).slice(0, 50);
  else if (full) o.channels = [];
  if (Number.isFinite(Number(v?.daily_limit)) && v?.daily_limit !== undefined) o.daily_limit = Math.max(0, Math.min(50, Math.round(Number(v.daily_limit))));
  else if (full) o.daily_limit = 10;
  // empty = Noop's own signature (src/slack.ts `signature`); the old default mark reads as empty
  if (typeof v?.signature === "string") o.signature = v.signature === OLD_MARK ? "" : v.signature.slice(0, 120);
  else if (full) o.signature = "";
  if (v?.cli !== undefined || full) o.cli = watchClis(v?.cli);
  return o;
}

export function settingsView() {
  const cfg = loadConfig();
  const agents = readdirSync(P("agents"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const hosts = knownHosts();
  const baseClis = [["claude", "codex", "agy", "opencode", "devin"], ["claude"], ["codex", "claude"], ["claude", "codex"], ["codex"], ["opencode"], ["claude", "opencode"], ["opencode", "claude"], ["claude", "codex", "opencode"], ["devin"], ["claude", "devin"], ["agy"], ["claude", "agy"]];
  const execOrder = executionClis(cfg);
  const cliOptions = baseClis.some((c) => c.join(",") === execOrder.join(",")) ? baseClis : [execOrder, ...baseClis];
  return {
    current: existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {},
    effective: {
      agents: agents.map((a) => ({ id: a, ...agentRole(a), clis: allowedClis({ agent: a }, cfg), autonomy: cfg.autonomy?.agents?.[a] ?? cfg.autonomy?.level ?? "onboarding" })),
      autonomy: cfg.autonomy?.level ?? "onboarding",
      routines: (cfg.routine ?? []).map((r: any) => ({ name: r.name, desc: routineDesc(r), every: r.every, agent: r.agent, enabled: r.enabled !== false })),
      max_parallel: cfg.host?.max_parallel ?? null,
      media_days: mediaDays(cfg),
      fallbacks: effectiveFallbacks(cfg),
      fallback_defaults: defaultFallbacks(cfg),
      installed_clis: [...new Set([...fleetClis(hosts.map(beatCaps)), ...AGENT_CLIS.filter((c) => which(c))])],
      slack: { ...slackStatus(), rules: slackRules(cfg.slack ?? {}, true), manifest: SLACK_MANIFEST },
      discord: { ...discordStatus(), rules: discordRules(cfg.discord ?? {}, true), permissions: DISCORD_PERMISSIONS },
      hosts: hosts.map((host) => {
        const workDirs = configuredWorkDirs(cfg, host);
        return { host, priority: hostPriority(cfg, host), primary: host === primaryHost(cfg), tags: ownerTags(cfg, host), caps: beatCaps(host), ...(workDirs.length ? { work_dirs: workDirs } : {}) };
      }),
      resources: { work_dirs: normalizeWorkDirList(cfg.resources?.work_dirs) },
      tag_glossary: TAG_GLOSSARY,
      github: { repos: configuredPrRepos(cfg), default_merge_method: defaultMergeMethodOf(cfg) },
    },
    options: { clis: cliOptions, autonomy: ["onboarding", "assisted", "autonomous"] },
  };
}

let settingsHook: ((summary: string) => Promise<void>) | null = null;
export const onSettingsSaved = (fn: (summary: string) => Promise<void>) => { settingsHook = fn; };

/** The caps a machine last reported in its heartbeat (detected and owner tags included). */
const beatCaps = (host: string): string[] => { try { return JSON.parse(readFileSync(P("fleet", "hosts", `${host}.json`), "utf8")).caps ?? []; } catch { return []; } };
/** Every machine that has ever sent a heartbeat (fleet/hosts/<host>.json), online or not. */
const knownHosts = () => (existsSync(P("fleet", "hosts")) ? readdirSync(P("fleet", "hosts")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort() : []);

/** Sanitize a `fallbacks` settings patch: only known roles, valid CLIs/models, or null to reset a role to defaults. */
export function fallbacksPatch(v: unknown): Record<string, FallbackStep[] | null> {
  const out: Record<string, FallbackStep[] | null> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [role, val] of Object.entries(v as Record<string, unknown>)) {
    if (!(FALLBACK_ROLES as string[]).includes(role) && role !== "execution_light") continue;
    if (val === null) { out[role] = null; continue; }
    const cleaned = cleanFallbackSteps(val, { uniqueCli: role === "execution" || role === "execution_light" });
    if (cleaned) out[role] = cleaned;
  }
  return out;
}

export async function saveSettings(patch: Record<string, unknown>) {
  const deep = (a: any, b: any): any => {
    const o = { ...a };
    for (const [k, v] of Object.entries(b ?? {})) o[k] = v && typeof v === "object" && !Array.isArray(v) ? deep(o[k] ?? {}, v) : v;
    return o;
  };
  const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => SETTABLE.includes(k)));
  if ("resources" in clean) {
    const res = clean.resources;
    if (res && typeof res === "object" && !Array.isArray(res) && "work_dirs" in res) {
      const wd = sanitizeWorkDirs((res as any).work_dirs);
      if (wd) clean.resources = { ...res, work_dirs: wd };
      else {
        const copy = { ...res };
        delete copy.work_dirs;
        if (Object.keys(copy).length) clean.resources = copy; else delete clean.resources;
      }
    }
  }
  if ("fleet" in clean) {
    // only the machine priority, tags, allowed CLIs and work_dirs overrides are set from the app; other [fleet] keys stay in config.toml
    const table = (clean.fleet as any)?.host_priority, tagTable = (clean.fleet as any)?.host_tags, cliTable = (clean.fleet as any)?.host_clis;
    const workDirTable = (clean.fleet as any)?.host_work_dirs;
    const prio: Record<string, number> = {}, tags: Record<string, string[]> = {}, clis: Record<string, string[]> = {}, hostWorkDirs: Record<string, string[] | null> = {};
    for (const [h, v] of Object.entries(table && typeof table === "object" ? table : {})) if (/^[\w.-]+$/.test(h) && Number.isFinite(Number(v))) prio[h] = Math.max(-99, Math.min(99, Math.round(Number(v))));
    // a tag list replaces that machine's list; host:/os:/arch:/cli: are facts, not tags
    for (const [h, v] of Object.entries(tagTable && typeof tagTable === "object" ? tagTable : {})) if (/^[\w.-]+$/.test(h)) tags[h] = ownerTags({ fleet: { host_tags: { [h]: v } } }, h).filter((t) => !/^-?(host|os|arch|cli):/.test(t)).slice(0, 20);
    // host_clis: an explicit empty list disables every CLI on that machine; absent means all installed
    for (const [h, v] of Object.entries(cliTable && typeof cliTable === "object" ? cliTable : {})) if (/^[\w.-]{1,64}$/.test(h))
      clis[h] = [...new Set((Array.isArray(v) ? v : []).map((c) => String(c).trim()).filter((c) => AGENT_CLIS.includes(c)))];
    for (const [h, v] of Object.entries(workDirTable && typeof workDirTable === "object" && !Array.isArray(workDirTable) ? workDirTable : {})) if (/^[\w.-]{1,64}$/.test(h)) {
      if (v === null || (Array.isArray(v) && v.length === 0)) hostWorkDirs[h] = null;
      else {
        const wd = sanitizeWorkDirs(v);
        if (wd) hostWorkDirs[h] = wd;
      }
    }
    const fleet: Record<string, unknown> = {};
    if (Object.keys(prio).length) fleet.host_priority = prio;
    if (Object.keys(tags).length) fleet.host_tags = tags;
    if (Object.keys(clis).length) fleet.host_clis = clis;
    if (Object.keys(hostWorkDirs).length) fleet.host_work_dirs = hostWorkDirs;
    if (Object.keys(fleet).length) clean.fleet = fleet; else delete clean.fleet;
  }
  if ("slack" in clean) clean.slack = slackRules(clean.slack);
  if ("discord" in clean) clean.discord = discordRules(clean.discord); // rules only; the bot token is a shared key
  if ("fallbacks" in clean) {
    const fb = fallbacksPatch(clean.fallbacks);
    if (Object.keys(fb).length) clean.fallbacks = fb; else delete clean.fallbacks;
  }
  if ("github" in clean) clean.github = githubSettingsPatch(clean.github);
  if ("mcp_servers" in clean) {
    // the whole list replaces the saved one. The app checks each entry first; here an entry that still fails
    // (a literal secret above all: the data repo syncs through the cloud) is left out rather than failing the save,
    // which arrives through the cloud inbox and would otherwise be retried forever.
    const list: McpServer[] = [];
    for (const s of mcpServers(clean.mcp_servers)) if (!mcpProblem(s, list)) list.push(s);
    clean.mcp_servers = list;
  }
  const cur = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const next = deep(cur, clean);
  if (next.fallbacks && typeof next.fallbacks === "object" && !Array.isArray(next.fallbacks)) {
    for (const [k, v] of Object.entries(next.fallbacks)) if (v === null) delete next.fallbacks[k];
    if (!Object.keys(next.fallbacks).length) delete next.fallbacks;
  }
  if (next.fleet && typeof next.fleet === "object" && !Array.isArray(next.fleet)) {
    const table = next.fleet.host_work_dirs;
    if (table && typeof table === "object" && !Array.isArray(table)) {
      for (const [k, v] of Object.entries(table)) if (v === null) delete table[k];
      if (!Object.keys(table).length) delete next.fleet.host_work_dirs;
    }
    if (!Object.keys(next.fleet).length) delete next.fleet;
  }
  writeFileAtomic(P("settings.json"), JSON.stringify(next, null, 2) + "\n");
  if ("github" in clean) syncPrReposWithConfig(loadConfig());
  await settingsHook?.(JSON.stringify(clean));
  return settingsView();
}

/** The owner switched a machine's terminal on or off in the app (the Worker has already asked for 2FA). It is kept in settings.json
 *  (`terminal.hosts`), which every machine reads, and only for that machine's name; src/term.ts follows it. */
export async function setTerminalHost(host: string, enabled: boolean) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(host)) return;
  const cur = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const hosts: Record<string, boolean> = { ...(cur.terminal?.hosts ?? {}) };
  if (enabled) hosts[host] = true; else delete hosts[host];
  const next = { ...cur, terminal: { ...(cur.terminal ?? {}), hosts } };
  if (!Object.keys(hosts).length) { delete next.terminal.hosts; if (!Object.keys(next.terminal).length) delete next.terminal; }
  writeFileAtomic(P("settings.json"), JSON.stringify(next, null, 2) + "\n");
  await settingsHook?.(`terminal ${host} ${enabled ? "on" : "off"}`);
}

/** The owner switched a machine's remote screen control on or off (Worker already verified 2FA). */
export async function setScreenHost(host: string, enabled: boolean) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(host)) return;
  const cur = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const hosts: Record<string, boolean> = { ...(cur.screen?.hosts ?? {}) };
  if (enabled) hosts[host] = true; else delete hosts[host];
  const next = { ...cur, screen: { ...(cur.screen ?? {}), hosts } };
  if (!Object.keys(hosts).length) { delete next.screen.hosts; if (!Object.keys(next.screen).length) delete next.screen; }
  writeFileSync(P("settings.json"), JSON.stringify(next, null, 2) + "\n");
  await settingsHook?.(`screen ${host} ${enabled ? "on" : "off"}`);
}

const ID = /^\s*([DLP]-[A-Z]?\d{4})\b[\s:：,，\-]*([\s\S]*)$/;

/** Owner said something (local chat or via the cloud inbox): answer an open D-/P-/L- item, or hand it to lead. */
let lastAnswer: { id: string; at: number } | null = null;
let cancelHook: ((tid: string, done?: boolean) => Promise<string>) | null = null;
export const setCancelTask = (fn: (tid: string, done?: boolean) => Promise<string>) => { cancelHook = fn; };
/** The owner cancels a task (queued, waiting, blocked, proposed or running). */
/** done: the owner finished it himself (merged by hand, …): it ends as done, not cancelled. */
export const cancelTask = async (tid: string, done = false) => (cancelHook ? cancelHook(tid, done) : "not available");
/** The owner stars a task or takes the star back: the dashboard shows it at once. */
export async function starFromOwner(id: string, on: boolean) {
  await locked(async () => { if (starTask(id, on)) await _commitPush(`${on ? "star" : "unstar"} ${id}`); });
  pushStatus(true);
}
let opHook: ((op: any) => Promise<unknown>) | null = null;
export const setApplyOp = (fn: (op: any) => Promise<unknown>) => { opHook = fn; };
/** A write the cloud MCP server handed over (create/amend/cancel a task, remember, …): performed here, where the data lives. */
export const applyOp = async (op: any) => (opHook ? opHook(op) : null);
/** Validate an owner login request (the Worker has its own copy of this check). */
export function loginRequestProblem(host: unknown, cli: unknown, action: unknown, id?: unknown, code?: unknown): string | null {
  if (typeof host !== "string" || !/^[\w.-]{1,64}$/.test(host)) return "host required";
  if (typeof cli !== "string" || !AGENT_CLIS.includes(cli)) return `cli must be one of ${AGENT_CLIS.join(", ")}`;
  if (action !== "start" && action !== "code" && action !== "cancel") return "action must be start, code or cancel";
  if (id !== undefined && (typeof id !== "string" || !/^L-\d{4,}$/.test(id))) return "id must be an L-<digits> login id";
  if (code !== undefined && (typeof code !== "string" || code.length > 512)) return "code must be at most 512 characters";
  if (action === "code" && (typeof id !== "string" || !id || typeof code !== "string" || !code)) return "code action needs id and code";
  return null;
}

/** The owner's login request (from the Worker inbox or the local server): the target machine acts directly when it is
 *  this machine, otherwise the primary writes it to fleet/login.json for that machine's next tick. */
export async function requestHostLogin(cfg: Cfg, host: unknown, cli: unknown, action: unknown, id?: unknown, code?: unknown): Promise<string> {
  const bad = loginRequestProblem(host, cli, action, id, code);
  if (bad) return bad;
  const h = host as string, c = cli as string, act = action as LoginRequest["action"];
  const i = typeof id === "string" && id ? id : undefined;
  const cd = typeof code === "string" && code ? code : undefined;
  if (h === hostName(cfg)) {
    await handleLoginAction(cfg, c, act, i, cd);
    return "ok";
  }
  await locked(async () => {
    await _pull().catch(() => {});
    let all: Record<string, Record<string, LoginRequest>> = {};
    try { all = JSON.parse(readFileSync(LOGIN_FILE(), "utf8")) ?? {}; } catch {}
    const cutoff = Date.now() - 30 * 60_000;
    for (const [h0, row] of Object.entries(all)) {
      if (!row || typeof row !== "object") { delete all[h0]; continue; }
      for (const [c0, req] of Object.entries(row)) {
        const at = Date.parse(String(req?.at ?? ""));
        if (!Number.isFinite(at) || at < cutoff) delete row[c0];
      }
      if (!Object.keys(row).length) delete all[h0];
    }
    let maxSeq = 0;
    for (const row of Object.values(all)) for (const req of Object.values(row)) {
      const n = Number(req?.seq);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
    const seq = Math.max(Date.now(), maxSeq + 1);
    const entry: LoginRequest = { seq, action: act, ...(i ? { id: i } : {}), ...(cd ? { code: cd } : {}), at: new Date().toISOString() };
    all[h] = { ...(all[h] ?? {}), [c]: entry };
    mkdirSync(dirname(LOGIN_FILE()), { recursive: true });
    writeFileAtomic(LOGIN_FILE(), JSON.stringify(all, null, 2));
    await _commitPush(`fleet: ${h} ${c} login ${act}`, { force: true });
  });
  return "ok";
}
const AMEND_MS = 5 * 60_000;

// ---------------------------------------------------------------- the owner's images (attachments of a chat message)
// Downloaded next to the data repo (not into it: the repo syncs through git / the Worker's files API, which is no place
// for screenshots), one directory per message, and named by absolute path in the task so Claude / Codex can open them.
export const ATTACH_DIR = join(DATA, "..", "attachments");
export type FetchAttachment = (path: string) => Promise<Uint8Array | null>;
/** The local server's own media ("/media/<file>" in MEDIA). */
export const localMedia: FetchAttachment = async (p) => {
  const f = join(MEDIA, basename(p));
  return existsSync(f) && statSync(f).isFile() ? new Uint8Array(readFileSync(f)) : null;
};

/** How long images and other media are kept: one of MEDIA_DAYS (settings `media_days`), 7 by default. */
export const MEDIA_DAYS = [7, 14, 30, 90];
export const mediaDays = (cfg: Cfg) => (MEDIA_DAYS.includes(Number(cfg.media_days)) ? Number(cfg.media_days) : 7);

/** Delete media and downloaded attachments older than `days` (by modification time); returns how many entries went. */
export function pruneMedia(days: number, dirs = [MEDIA, ATTACH_DIR], now = Date.now()): number {
  const cutoff = now - days * 86_400_000;
  let n = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const f = join(dir, name);
      try { if (statSync(f).mtimeMs < cutoff) { rmSync(f, { recursive: true, force: true }); n++; } } catch {}
    }
  }
  return n;
}

/** Download a message's attachments into ATTACH_DIR/<key>/; returns the absolute paths saved (failures are skipped). */
export async function saveAttachments(key: string, paths: string[], fetchOne: FetchAttachment = localMedia, root = ATTACH_DIR): Promise<string[]> {
  const dir = join(root, key.replace(/[^\w.\-]/g, "_"));
  const out: string[] = [];
  for (const p of paths) {
    const bytes = await fetchOne(p).catch(() => null);
    if (!bytes) { console.error(`attachment ${p}: download failed`); continue; }
    mkdirSync(dir, { recursive: true });
    const f = join(dir, basename(p).replace(/[^\w.\-]/g, "_") || `image-${out.length + 1}`);
    writeFileSync(f, bytes);
    out.push(f);
  }
  return out;
}

/** The owner's text with the saved images listed for the agent (a message of images only gets a placeholder text). */
export function withAttachments(text: string, files: string[], missing = 0): string {
  if (!files.length && !missing) return text;
  const lines = files.map((f) => `- ${f}`);
  if (missing) lines.push(`- (${missing} more image(s) could not be downloaded)`);
  // pasted long text (.md/.txt) goes inline: the chat brain may have no file access on this host, and the text is the message
  const pasted = files.filter((f) => /\.(md|txt)$/i.test(f)).map((f) => {
    let body = "";
    try { body = readFileSync(f, "utf8"); } catch { return ""; }
    if (body.length > PASTED_MAX) body = `${body.slice(0, PASTED_MAX)}\n…(truncated, full text in ${f})`;
    return `\n\n--- pasted text (${basename(f)}) ---\n${body.trim()}\n--- end of pasted text ---`;
  }).join("");
  return `${text.trim() || (pasted ? "(the owner pasted a long text, below)" : "(see the attached images)")}${pasted}\n\nAttached images from the owner (absolute paths; open them to see; a .md is a long text the owner pasted, already included above):\n${lines.join("\n")}`;
}
const PASTED_MAX = 60_000;

/** A saved attachment as any machine's text names it: <home>/.noop/attachments/<message>/<media id>. */
const ATTACHMENT = /(?<![\w.\-\/~])(?:~|(?:\/[\w.\-]+)+)\/\.(?:noop|agent-hub)\/attachments\/([\w\-][\w.\-]*)\/([\w](?:[\w.\-]*[\w\-])?)(?![\w.\-]*\/)/g;

/** A task's text for the agent on this machine. The owner's attachments are saved on the primary, so the ones missing here
 *  are downloaded, and their paths become this machine's. One that cannot be had is said in the text; it never stops the task.
 *  Only for the prompt: the task file keeps the paths as written, since another machine may run it next. */
export async function localAttachments(text: string, fetchOne: FetchAttachment, root = ATTACH_DIR): Promise<string> {
  const files = new Map<string, Promise<boolean>>(); // by local path: is it here now?
  const local = (key: string, name: string) => join(root, key, name);
  for (const [, key, name] of text.matchAll(ATTACHMENT)) {
    const f = local(key, name), media = `/media/${name}`;
    if (files.has(f) || !ownerAttachments([media])) continue;
    files.set(f, existsSync(f) ? Promise.resolve(true) : saveAttachments(key, [media], fetchOne, root).then((saved) => saved.length > 0, () => false));
  }
  const here = new Map(await Promise.all([...files].map(async ([f, saved]) => [f, await saved] as const)));
  return text.replace(ATTACHMENT, (path, key, name) => {
    const f = local(key, name);
    if (!here.has(f)) return path;
    return here.get(f) ? f : `${path} (could not be downloaded to this machine: say so, never guess what it shows)`;
  });
}

export async function handleOwnerMessage(
  text: string, reply_to?: string, noAmend = false,
  att: { paths?: string[]; key?: string; fetch?: FetchAttachment; sentAt?: string; thread?: boolean; channel?: string } = {},
) {
  if (att.paths?.length) {
    const files = await saveAttachments(att.key ?? crypto.randomUUID(), att.paths, att.fetch);
    text = withAttachments(text, files, att.paths.length - files.length);
  }
  // a reply from an agent's interactive card (docs/genui.md) answers no decision, whatever its words or reply_to say:
  // the agent wrote the card, so it could word a button as an approval
  const fromCard = isCardReply(text);
  const m = fromCard ? null : text.match(ID);
  const id = m?.[1] ?? (!fromCard && reply_to && /^[DLP]-[A-Z]?\d{4}$/.test(reply_to) ? reply_to : null);
  // a reply to an agent's message about a task (or a message on its page): it goes to that task, whatever came just before
  const replyTask = !id && reply_to && /^T-\d{4,}$/.test(reply_to) ? reply_to : undefined;
  const answer = (m ? m[2] : text).trim();
  // a proposals card takes item numbers, all or none; words ("just the docs one", "1 no 2 yes") go to the brain, which sees the items
  const words = !!ownerTask && !!id?.startsWith("P-") && !/^(all|none)\b|^[\d\s,，]+$/i.test(answer);
  if (id && !words && !wordsToAnsweredCard(id, answer)) {
    enqueue({ id, answer, source: "chat" });
    if (id.startsWith("D-")) lastAnswer = { id, at: Date.now() };
  } else if (ownerTask && id?.startsWith("D-") && !words) {
    // words to a card that is already answered (a reply on an old card, or "D-0001 <sentence>"): not an answer, a new
    // message about that card's work. As an answer it was dropped ("already answered"), and the owner's request with it.
    await ownerTask(answer, { reply: id, sentAt: att.sentAt, ...(att.channel ? { channel: att.channel } : {}) });
  } else if (ownerTask) {
    // everything else goes to the chat brain: it answers, looks things up, and creates or adjusts work through the tools
    const answered = !words && !noAmend && !fromCard && !replyTask && lastAnswer && Date.now() - lastAnswer.at < AMEND_MS ? lastAnswer.id : undefined;
    await ownerTask(words ? `${id} ${answer}` : text, { reply: replyTask, answered, sentAt: att.sentAt, thread: !!(att.thread && replyTask), ...(att.channel ? { channel: att.channel } : {}) });
  }
}

/** The card was answered already and `text` is more than that answer again (a bare letter, the same words, 忽略):
 *  the owner is saying something new, which must reach the brain instead of being ignored as a duplicate answer. */
export function wordsToAnsweredCard(id: string, text: string): boolean {
  if (!id.startsWith("D-") || existsSync(P("decisions", "open", `${id}.md`))) return false;
  const closed = P("decisions", "closed", `${id}.md`);
  if (!existsSync(closed)) return false; // unknown here (not synced yet): the tick decides
  const t = text.trim(), was = String(readDoc(closed).meta.answer ?? "").trim();
  return !!t && !/^[A-Za-z]$/.test(t) && t !== "忽略" && t.toLowerCase() !== was.toLowerCase();
}

export const setOwnerTask = (fn: OwnerTask) => { ownerTask = fn; };

// ---------------------------------------------------------------- read-only rules & memory (mirrors the Worker's /api/files/list|read)
/** Real path containment: `rel` resolved under `root` must stay inside root after following symlinks. */
function containedPath(root: string, rel: string): string | null {
  try {
    const rootReal = realpathSync(root);
    const target = resolve(rootReal, rel);
    const real = existsSync(target) ? realpathSync(target) : target;
    return real === rootReal || real.startsWith(rootReal + sep) ? real : null;
  } catch { return null; }
}
export function listDataFiles(prefix: string, root = DATA) {
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  if (!readable(prefix)) return null;
  const rootReal = (() => { try { return realpathSync(root); } catch { return resolve(root); } })();
  if (prefix && !containedPath(rootReal, prefix)) return null;
  const out: { path: string; size: number; updated: string; version: number }[] = [];
  const walk = (rel: string) => {
    let names: string[] = [];
    try { names = readdirSync(join(root, rel)).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const r = rel + n, abs = join(root, r);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) {
        const real = containedPath(rootReal, r);
        if (!real) continue;
        try { const rs = statSync(real); if (rs.isDirectory()) { walk(r + "/"); continue; } if (rs.isFile() && out.length < 2000) out.push({ path: r, size: rs.size, updated: rs.mtime.toISOString(), version: 0 }); } catch {}
        continue;
      }
      if (st.isDirectory()) walk(r + "/");
      else if (st.isFile() && out.length < 2000) out.push({ path: r, size: st.size, updated: st.mtime.toISOString(), version: 0 });
    }
  };
  walk(prefix);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}
export function readDataFile(path: string, root = DATA) {
  if (!validPath(path) || !readable(path)) return null;
  try {
    const rootReal = realpathSync(root);
    const abs = resolve(rootReal, path);
    const real = realpathSync(abs);
    const rel = relative(rootReal, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const ls = lstatSync(abs);
    if (!ls.isFile()) return undefined;
    if (!statSync(real).isFile()) return undefined;
    return { path, content: readFileSync(real, "utf8"), size: statSync(real).size, updated: statSync(real).mtime.toISOString(), version: 0 };
  } catch { return undefined; }
}

export function startServer(cfg: Cfg, onOwnerTask: OwnerTask) {
  const s = cfg.server ?? {};
  if (s.enabled === false) return;
  if (!s.token) { console.error("server: set [server].token in config.local.toml to enable the chat API"); return; }
  ownerTask = onOwnerTask;
  const loopbackBound = ["127.0.0.1", "localhost", "::1"].includes(String(s.host ?? "127.0.0.1"));
  const isWsRoute = (p: string) => p === "/api/stream" || p.startsWith("/api/term");
  const auth = (req: Request, url: URL) => {
    const h = req.headers.get("authorization") ?? "";
    // query tokens only on WebSocket routes and GET /media/*; elsewhere the header is required
    const allowQuery = isWsRoute(url.pathname) || (req.method === "GET" && url.pathname.startsWith("/media/"));
    const q = allowQuery ? url.searchParams.get("token") : null;
    const t = h.startsWith("Bearer ") ? h.slice(7) : q ?? "";
    const want = new TextEncoder().encode(String(s.token)), got = new TextEncoder().encode(t);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const json = (d: unknown, status = 200) => Response.json(d, { status });

  const server = Bun.serve<{ status?: boolean }>({
    hostname: s.host ?? "127.0.0.1", // this machine only, unless [server] host opens it
    port: s.port ?? 8787,
    async fetch(req, srv) {
      const url = new URL(req.url);
      // Bound to loopback: reject a foreign Host header (DNS rebinding) and a cross-origin WebSocket upgrade
      if (loopbackBound) {
        const host = String(req.headers.get("host") ?? "").toLowerCase();
        const hostName = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
        if (!["127.0.0.1", "localhost", "::1"].includes(hostName)) return json({ error: "bad host" }, 403);
      }
      const isUpgrade = url.pathname === "/api/stream" || url.pathname.startsWith("/api/term");
      if (isUpgrade) {
        const origin = req.headers.get("origin");
        if (origin) {
          let okOrigin = false;
          try {
            const o = new URL(origin);
            const oHost = o.hostname.toLowerCase();
            const reqHost = String(req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
            const allowedOrigins = [cfg.cloud?.url, s.public_url, s.url].filter(Boolean).map((v) => { try { return new URL(String(v)).origin; } catch { return ""; } });
            okOrigin = (["127.0.0.1", "localhost", "::1"].includes(oHost) && (oHost === reqHost || loopbackBound)) || allowedOrigins.includes(o.origin);
          } catch {}
          if (!okOrigin) return json({ error: "bad origin" }, 403);
        }
      }
      // API only: the web client is served by the Worker, never by a machine
      if (!auth(req, url)) return json({ error: "unauthorized" }, 401);
      if (url.pathname === "/api/stream" && srv.upgrade(req, { data: { status: url.searchParams.get("v") === "2" } })) return undefined as unknown as Response;
      if (url.pathname.startsWith("/media/")) {
        let name: string;
        try { name = basename(decodeURIComponent(url.pathname.slice("/media/".length))); } catch { return json({ error: "not found" }, 404); }
        if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return json({ error: "not found" }, 404);
        const f = join(MEDIA, name);
        try {
          const rootReal = realpathSync(MEDIA), real = realpathSync(f);
          if (!real.startsWith(rootReal + sep) || !lstatSync(f).isFile() || !statSync(real).isFile()) return json({ error: "not found" }, 404);
          const file = Bun.file(real);
          return mediaResponse(req, file, file.type, name);
        } catch { return json({ error: "not found" }, 404); }
      }
      if (url.pathname === "/api/feed") return json({ events: feed(url.searchParams.get("since") ?? undefined) });
      if (url.pathname === "/api/status") return json(status());
      if (url.pathname === "/api/prs" && req.method === "GET") return json(getPrSnapshot());
      if (url.pathname === "/api/prs/refresh" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { force?: boolean; repo?: string };
        return json(await refreshPrSnapshot(loadConfig(), { force: b.force === true, repo: typeof b.repo === "string" ? b.repo : undefined }));
      }
      if (url.pathname === "/api/prs/detail" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { repo?: string; number?: number };
        const item = await hydratePrDetail(loadConfig(), String(b.repo ?? ""), Number(b.number));
        return item ? json({ ok: true, item }) : json({ error: "PR not found" }, 404);
      }
      if (url.pathname === "/api/prs/merge" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        const r = await ownerMergePr(loadConfig(), b, { onNotice: (text) => { appendEvent({ from: "hub", kind: "notice", text }); pushStatus(true); } });
        return r.ok ? json(r) : json(r, 400);
      }
      if (url.pathname === "/api/prs/title" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        const r = await ownerEditPrTitle(loadConfig(), b);
        if (r.ok) pushStatus(true);
        return r.ok ? json(r) : json(r, 400);
      }
      if (url.pathname === "/api/prs/override" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        const r = await ownerOverridePr(loadConfig(), b);
        if (r.ok) pushStatus(true);
        return r.ok ? json(r) : json(r, 400);
      }
      if (url.pathname === "/api/prs/action" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        const r = await dispatchPrAction(loadConfig(), b);
        if (r.ok) pushStatus(true);
        return r.ok ? json(r) : json(r, 400);
      }
      if (url.pathname === "/api/files/list" && req.method === "GET") {
        const files = listDataFiles(url.searchParams.get("prefix") ?? "");
        return files ? json({ files }) : json({ error: "prefix not readable" }, 403);
      }
      if (url.pathname === "/api/files/read" && req.method === "GET") {
        const f = readDataFile(url.searchParams.get("path") ?? "");
        return f ? json(f) : f === null ? json({ error: "path not readable" }, 403) : json({ error: "not found" }, 404);
      }
      if (url.pathname === "/api/secrets" && req.method === "GET") return json({ secrets: localSecretList() });
      if (url.pathname === "/api/secrets" && req.method === "PUT") {
        const b = (await req.json().catch(() => ({}))) as { name?: unknown; value?: unknown };
        const r = await localSecretPut(loadConfig(), b.name, b.value);
        return "error" in r ? json(r, 400) : json(r);
      }
      if (url.pathname === "/api/settings" && req.method === "GET") return json(settingsView());
      if (url.pathname === "/api/settings" && req.method === "PUT") {
        const patch = (await req.json()) as Record<string, unknown>;
        return json(await locked(() => saveSettings(patch)));
      }
      if (url.pathname === "/api/tasks" && req.method === "GET") {
        return json(taskHistory(taskStore(), { query: url.searchParams.get("q") ?? "", offset: Number(url.searchParams.get("offset")), limit: Number(url.searchParams.get("limit")), state: url.searchParams.get("state") ?? "", sort: url.searchParams.get("sort") ?? "" }));
      }
      if (url.pathname === "/api/tasks/get" && req.method === "GET") {
        const t = taskInfo(taskStore(), url.searchParams.get("id") ?? "");
        if (!t) return json({ error: "not found" }, 404);
        const refs = new Set([t.id, ...t.decisions]);
        return json({ ...t, events: feed("", 2000).filter((e) => e.ref && refs.has(e.ref)) });
      }
      if (url.pathname === "/api/tasks/cancel" && req.method === "POST") {
        const { id, done } = (await req.json().catch(() => ({}))) as { id?: string; done?: boolean };
        if (!id || !/^T-[\w]*\d{4}$/.test(id)) return json({ error: "id required" }, 400);
        return json({ ok: true, result: await cancelTask(id, done === true) });
      }
      if (url.pathname === "/api/tasks/star" && req.method === "POST") {
        const { id, on } = (await req.json().catch(() => ({}))) as { id?: unknown; on?: unknown };
        if (typeof id !== "string" || !TASK_ID.test(id) || typeof on !== "boolean") return json({ error: "id and on required" }, 400);
        try { await starFromOwner(id, on); } catch (e) { return json({ error: `stars.json: ${e}` }, 500); }
        return json({ ok: true });
      }
      if (url.pathname === "/api/channels" && req.method === "GET") return json(channelsView(taskStore()));
      if (url.pathname === "/api/channels/feed" && req.method === "GET") {
        const c = channelsView(taskStore()).channels.find((c) => c.slug === url.searchParams.get("slug"));
        return c ? json({ events: channelDigest(feed("", 5000), c.refs ?? [], c.slug) }) : json({ error: "not found" }, 404);
      }
      if (url.pathname === "/api/channels" && req.method === "POST") {
        const { slug, ...patch } = (await req.json().catch(() => ({}))) as { slug?: string; name?: unknown; goal?: unknown; archived?: unknown };
        const r = await locked(async () => { const r = updateChannel(String(slug ?? ""), patch); if (typeof r !== "string") await _commitPush(`channel ${slug}`); return r; });
        return typeof r === "string" ? json({ error: r }, 404) : json({ ok: true, channel: r });
      }
      if (url.pathname === "/api/briefing/feedback" && req.method === "POST") {
        const { agent, useful } = (await req.json().catch(() => ({}))) as { agent?: unknown; useful?: unknown };
        if (typeof agent !== "string" || typeof useful !== "boolean") return json({ error: "agent and useful required" }, 400);
        await locked(async () => { briefFeedback(agent, useful); await _commitPush(`briefing feedback ${agent}`); });
        return json({ ok: true });
      }
      if (url.pathname === "/api/slack/check" && req.method === "POST") return json({ ok: true, check: await checkSlack(loadConfig()) });
      if (url.pathname === "/api/fleet/login" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { host?: unknown; cli?: unknown; action?: unknown; id?: unknown; code?: unknown };
        const r = await requestHostLogin(loadConfig(), b.host, b.cli, b.action, b.id, b.code);
        return r === "ok" ? json({ ok: true }) : json({ error: r }, 400);
      }
      if (url.pathname === "/api/fleet/quota" && req.method === "POST") {
        const [quota, models] = await Promise.allSettled([
          refreshAllQuotas(loadConfig()),
          refreshModelCatalogs(join(HOME_DIR, "run", "models.json"), { force: true }),
        ]);
        if (models.status === "rejected") console.error(`model refresh: ${models.reason}`);
        if (quota.status === "rejected") throw quota.reason;
        const results = quota.value;
        pushStatus(true);
        return json({ ok: true, results });
      }
      if (url.pathname === "/api/media" && req.method === "POST") {
        const MAX_MEDIA = 25 * 1024 * 1024;
        const declared = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(declared) && declared > MAX_MEDIA + 64 * 1024) return json({ error: "file too large (max 25 MB)" }, 413);
        const f = (await req.formData().catch(() => null))?.get("file") as File | null;
        if (!f || typeof f === "string") return json({ error: "file required" }, 400);
        if (f.size > MAX_MEDIA) return json({ error: "file too large (max 25 MB)" }, 413);
        mkdirSync(MEDIA, { recursive: true });
        const name = `${Date.now()}-${f.name.replace(/[^\w.\-]/g, "_")}`;
        await Bun.write(join(MEDIA, name), f);
        return json({ url: `/media/${name}` });
      }
      if (url.pathname === "/api/uploads" && req.method === "POST") { // the owner's images for a message
        const f = (await req.formData().catch(() => null))?.get("file") as File | null;
        if (!f || typeof f === "string") return json({ error: "file required" }, 400);
        const bytes = new Uint8Array(await f.arrayBuffer());
        const type = sniffImage(bytes.subarray(0, 16), f.type);
        const bad = uploadProblem(type, f.size);
        if (bad) return json({ error: bad.error }, bad.status);
        mkdirSync(MEDIA, { recursive: true });
        const name = uploadId(f.name);
        await Bun.write(join(MEDIA, name), bytes);
        return json({ url: `/media/${name}` });
      }
      if (url.pathname === "/api/events" && req.method === "POST") return json(appendEvent(await req.json() as Event));
      if (url.pathname === "/api/messages" && req.method === "POST") {
        const { text = "", reply_to, attachments, thread: inThread, client_id, channel: inChannel } = (await req.json()) as { text?: string; reply_to?: string; attachments?: unknown; thread?: unknown; client_id?: unknown; channel?: unknown };
        const channel = typeof inChannel === "string" && inChannel ? channels().find((c) => c.slug === inChannel)?.slug : undefined;
        if (inChannel !== undefined && inChannel !== "" && !channel) return json({ error: "channel not found" }, 400);
        if (client_id !== undefined && (typeof client_id !== "string" || !/^[\w:-]{1,100}$/.test(client_id)))
          return json({ error: "bad client_id" }, 400);
        if (client_id) {
          const previous = feedEventByClientId(client_id);
          if (previous) return json(previous);
        }
        const files = ownerAttachments(attachments);
        if (files === null) return json({ error: "bad attachments" }, 400);
        if (files.some((p) => !existsSync(join(MEDIA, basename(p))))) return json({ error: "attachment not found" }, 400);
        if (!text.trim() && !files.length) return json({ error: "text required" }, 400);
        const thread = inThread === true && /^T-/.test(reply_to ?? "");
        const ev = appendEvent({ from: "owner", kind: "owner", text, ref: reply_to, ...(client_id ? { client_id: client_id as string } : {}), ...(files.length ? { attachments: files } : {}), ...(thread ? { thread } : {}), ...(channel ? { channel } : {}) });
        await handleOwnerMessage(text, reply_to, false, { paths: files, key: ev.id, thread, channel: ev.channel });
        return json(ev);
      }
      return json({ error: "not found" }, 404);
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        if (!ws.data?.status) return;
        pushStatus(true); // the dashboard as of now (even unchanged), then on every change while this client watches
        if (getPrSnapshot().updatedAt) try { ws.send(JSON.stringify({ $prs: getPrSnapshot() })); } catch {}
        statusTimer ??= setInterval(pushStatus, STATUS_PUSH_MS);
      },
      close(ws) { sockets.delete(ws); pushStatus(); }, // the last watcher leaving also stops the timer
      message(ws, m) { if (m === "ping") ws.send("pong"); }, // the app's heartbeat (the cloud hub auto-answers it)
    },
  });
  console.log(`hub server on http://${server.hostname}:${server.port}  (phone: tailscale serve --bg ${server.port})`);
  return server;
}

export const hostLabel = (cfg: Cfg) => hostName(cfg);
