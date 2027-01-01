import "./test-isolation";
// noop core — shared files as the world (stigmergy; synced via the owner's Worker, src/sync.ts), task queue, agent runner, journal, memory.
import { OFFLINE_AFTER_MINUTES } from "../cloud/src/budget";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, renameSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { machineName } from "./machine";
import { simulatorFault, simulatorFaultSince } from "./simulator";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as sync from "./sync";
import { isDamaged, recoverMemory, snapshotMemory, writeFileAtomic } from "./integrity";
import { BUILTIN_ROUTINES } from "./builtin-routines";
import { COMPILED } from "./self";
import { type ModelOption, loadModelCatalog } from "./models";
import { DEFAULT_REPO, REV, VERSION } from "./version";

/** Framework code (this repo). */
export const CODE = resolve(import.meta.dir, "..");
/** Machine-local home: $NOOP_HOME, else ~/.noop if it exists, else ~/.noop (older installs) if it exists, else ~/.noop. */
export function homeDir(): string {
  if (process.env.NOOP_HOME) return resolve(process.env.NOOP_HOME.replace(/^~/, homedir()));
  for (const d of [".noop", ".agent-hub"]) if (existsSync(join(homedir(), d))) return join(homedir(), d);
  return join(homedir(), ".noop");
}
export const HOME_DIR = homeDir();
/** Fleet state: local mirror of the files shared by all machines through the owner's Worker (tasks, journal, decisions, agents, memory, config). */
export const DATA = resolve((process.env.HUB_DATA || join(HOME_DIR, "data")).replace(/^~/, homedir()));
export const ROOT = DATA;
export const P = (...p: string[]) => join(DATA, ...p);
// sync state (noop.toml, sync.json) lives in HOME_DIR; a custom HUB_DATA (tests, extra mirrors) keeps its own next to it
sync.setSyncData(DATA, process.env.HUB_DATA && !process.env.NOOP_HOME ? dirname(DATA) : HOME_DIR);

// ------------------------------------------------------------------ config
export type Cfg = Record<string, any>;

function merge(a: any, b: any): any {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {}))
    out[k] = v && typeof v === "object" && !Array.isArray(v) && typeof out[k] === "object" ? merge(out[k], v) : v;
  return out;
}

/** Owner-facing text in the fleet's language: `[owner] language = "en"` in config.toml gives English, otherwise Simplified Chinese. */
export const isEnglish = (): boolean => /^en/i.test(String(loadConfig().owner?.language ?? ""));
export const L = (en: string, zh: string): string => (isEnglish() ? en : zh);

const CONFIG_FILES = () => [sync.hubTomlPath(), P("config.toml"), P("settings.json"), P("config.local.toml"), P("fleet", "hub.json")];
let cfgCache: { key: string; cfg: Cfg } | null = null;
/** Key for the config cache: (mtimeMs, size) of every file loadConfig reads. A missing file is part of the key too. */
function configKey(): string {
  let key = [process.env.HUB_SLACK_BOT_TOKEN ?? "", process.env.HUB_SLACK_CHANNEL ?? "", process.env.HUB_SLACK_WEBHOOK ?? "",
    process.env.HUB_DISCORD_BOT_TOKEN ?? "", process.env.HUB_DISCORD_CHANNEL ?? "", process.env.HUB_DISCORD_WEBHOOK ?? ""].join("\0");
  for (const f of CONFIG_FILES()) {
    let sig: string;
    try { const st = statSync(f); sig = `${st.mtimeMs}:${st.size}`; } catch { sig = "-"; }
    key += `|${f}:${sig}`;
  }
  return key;
}
export function loadConfig(): Cfg {
  const key = configKey();
  if (cfgCache?.key === key) return cfgCache.cfg;
  const read = (f: string) => (existsSync(P(f)) ? Bun.TOML.parse(readFileSync(P(f), "utf8")) : {});
  // noop.toml = machine-local bootstrap (Worker url + machine token), outside DATA because DATA itself comes from the Worker
  // settings.json = changes made from the UI (shared via the data repo), applied over config.toml; config.local.toml wins last
  const ui = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const local = read("config.local.toml") as Cfg;
  const cfg: Cfg = merge(merge(merge(sync.readHubToml(), read("config.toml")), ui), local);
  // a machine that must never offer a shell says so in its own config.local.toml; the shared config.toml's `enabled = false` is only the default
  if ((local as Cfg).terminal?.enabled === false) cfg.terminal = { ...cfg.terminal, veto: true };
  // built-in routines (src/builtin-routines.ts) unless config.toml defines one of the same name
  cfg.routine = Array.isArray(cfg.routine) ? cfg.routine : [];
  for (const b of BUILTIN_ROUTINES) if (!cfg.routine.some((r: any) => r.name === b.name)) {
    const r: Record<string, unknown> = { ...b, builtin: true };
    if (r.agent && !existsSync(P("agents", String(r.agent)))) r.agent = "lead"; // a fleet without that member
    cfg.routine.push(r);
  }
  // routine tweaks from the UI: { routines: { <name>: { enabled, every } } }
  for (const r of cfg.routine ?? []) Object.assign(r, ui.routines?.[r.name] ?? {});
  cfg.notify ??= {};
  // the owner's own Cloudflare Worker is the fixed address for clients and workers,
  // overriding any legacy LAN [server].url left in config.toml from initial setup unless pinned in config.local.toml
  if (cfg.cloud?.url) {
    cfg.server ??= {};
    if (!local.server?.url) cfg.server.url = cfg.cloud.url;
    if (!local.server?.public_url) cfg.server.public_url = cfg.cloud.url;
  }
  // public hub URL published by the primary's tunnel (fleet/hub.json) → workers and push links use it unless pinned locally
  if (existsSync(P("fleet", "hub.json"))) try {
    const { url } = JSON.parse(readFileSync(P("fleet", "hub.json"), "utf8"));
    cfg.server ??= {};
    if (url && !cfg.server.url) cfg.server.url = url;
    if (url && !cfg.server.public_url) cfg.server.public_url = url;
  } catch {}
  const envMap: Record<string, string> = {
    slack_bot_token: "HUB_SLACK_BOT_TOKEN", slack_channel: "HUB_SLACK_CHANNEL", slack_webhook: "HUB_SLACK_WEBHOOK",
    discord_bot_token: "HUB_DISCORD_BOT_TOKEN", discord_channel: "HUB_DISCORD_CHANNEL", discord_webhook: "HUB_DISCORD_WEBHOOK",
  };
  for (const [k, env] of Object.entries(envMap)) if (process.env[env]) cfg.notify[k] = process.env[env];
  cfgCache = { key, cfg };
  return cfg;
}

export const hostName = (cfg: Cfg): string =>
  process.env.HUB_HOST || cfg.host?.name || machineName();

const WORK_DIR_FORBIDDEN_ABS = [
  ["etc"], ["var"], ["usr"], ["bin"], ["sbin"], ["lib"], ["boot"], ["dev"], ["proc"], ["sys"], ["tmp"],
  ["private", "etc"], ["private", "var"], ["private", "tmp"],
  ["system"], ["library"], ["applications"], ["volumes"],
];
const WORK_DIR_FORBIDDEN_HOME = ["library", ".ssh", ".gnupg", ".aws", ".config", ".noop", ".agent-hub"];

/** One repository directory from config or a proposal. Must be an absolute path, `~/...`, or a Windows drive path;
 *  rejects roots, home roots, traversal, control characters, and system or sensitive directories and their descendants. */
export function sanitizeWorkDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || s.length > 240) return null;
  if (/[\x00-\x1f\x7f]/.test(s)) return null;
  if (s.startsWith("//") || s.startsWith("\\\\")) return null;
  const homeRelative = s.startsWith("~/");
  const windows = /^[A-Za-z]:[\\/]/.test(s);
  if (!homeRelative && !s.startsWith("/") && !windows) return null;
  s = s.replace(/[\\/]+$/, "");
  if (!s || s === "~" || /^[A-Za-z]:$/.test(s)) return null;
  const segs = s.split(/[\\/]+/).filter(Boolean);
  if (!segs.length || segs.some((seg) => seg === "." || seg === "..")) return null;
  const low = segs.map((seg) => seg.toLowerCase());
  if (s.startsWith("/")) {
    if (low[0] === "private" && low.length === 1) return null;
    if (low[0] === "users" || low[0] === "home") {
      if (low.length <= 2 || (low.length >= 3 && WORK_DIR_FORBIDDEN_HOME.includes(low[2]))) return null;
    }
    if (WORK_DIR_FORBIDDEN_ABS.some((f) => low.length >= f.length && f.every((x, i) => low[i] === x))) return null;
  }
  if (homeRelative) {
    if (low[1] && WORK_DIR_FORBIDDEN_HOME.includes(low[1])) return null;
  }
  if (windows) {
    if (low[1] === "windows") return null;
    if (low[1] === "users" && (low.length <= 3 || WORK_DIR_FORBIDDEN_HOME.includes(low[3]))) return null;
  }
  return s;
}

/** Read-side normalization of configured work_dirs: keeps local paths (including /tmp or /private/var), strips
 *  trailing slashes except bare roots, ignores non-strings/control chars, deduplicates and caps at 8. */
export function normalizeWorkDirList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    let s = item.trim();
    if (!s || /[\x00-\x1f\x7f]/.test(s)) continue;
    if (!/^[A-Za-z]:[\\/]+$/.test(s)) {
      const stripped = s.replace(/[\\/]+$/, "");
      if (stripped) s = stripped;
    }
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

/** A list of work_dirs for settings/proposals: a non-empty array unless `allowEmpty`, all entries valid, deduplicated, max 8. */
export function sanitizeWorkDirs(raw: unknown, opts?: { allowEmpty?: boolean }): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return opts?.allowEmpty ? [] : null;
  const out: string[] = [];
  for (const item of raw) {
    const dir = sanitizeWorkDir(item);
    if (!dir) return null;
    if (!out.includes(dir)) out.push(dir);
  }
  if (out.length > 8) return null;
  return out.length ? out : null;
}

/** Configured work_dirs for one host: fleet.host_work_dirs[host] first, then resources.work_dirs, else empty. */
export function configuredWorkDirs(cfg: Cfg, host = hostName(cfg)): string[] {
  const own = normalizeWorkDirList(cfg.fleet?.host_work_dirs?.[host]);
  if (own.length) return own;
  return normalizeWorkDirList(cfg.resources?.work_dirs);
}

/** Effective work_dirs for one host, defaulting to ["~/work"]. */
export function workDirsFor(cfg: Cfg, host = hostName(cfg)): string[] {
  const dirs = configuredWorkDirs(cfg, host);
  return dirs.length ? dirs : ["~/work"];
}

export const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD local
export const hhmm = () => new Date().toLocaleTimeString("sv-SE").slice(0, 5);
/** "11:08" for any UTC timestamp, in this machine's time zone: stored in UTC, read by people in local time. */
export const hm = (at: string | number | Date = new Date()) => new Date(at).toLocaleTimeString("sv-SE", { hour12: false }).slice(0, 5);
/** This machine's zone name, for prompts and labels ("Asia/Shanghai"). */
export const localTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

// ------------------------------------------------------------------ data sync (src/sync.ts)
// All data mutations are serialized so parallel workers in one daemon never race on the mirror.
let chain: Promise<unknown> = Promise.resolve();
export function locked<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

/** Environment without Noop's own credentials and local state (matching src/term.ts): used for child shells/agents. */
export function stripHubEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (v != null && !/^(NOOP_|HUB_|SECRETS_KEK)/.test(k)) out[k] = v;
  return out;
}

export const hasRemote = async () => (await sync.syncMode()) === "remote";

export const pull = (opts?: Parameters<typeof sync.pull>[0]) => locked(() => _pull(opts));
/** Apply remote changes to DATA (remote wins on paths edited on both sides, except mergeable appends). */
export const _pull = async (opts?: Parameters<typeof sync.pull>[0]): Promise<boolean> => {
  collectNotes(); // first: the pull may bring the deletion of that path, and the remote side wins
  const ok = await sync.pull(opts);
  reconcileMoved(); // local only: a pull may have restored a moved task's active copy, even when the pull failed part-way
  collectNotes(); // and those other machines pushed
  return ok;
};

/** A move writes the queued copy (with its approval) and removes the active copy; when that push fails, the hub still
 *  holds the active copy, and a later pull brings it back — as the owner amended it, without the approval they withdrew.
 *  Fold what the active copy gained into the queued copy (their words, and the approval as it now stands) and drop it,
 *  before the reaper or a claim on the target can lose the correction or run with the withdrawn approval. A move bumps
 *  `moves` and keeps `started`; a requeue keeps `moves` unchanged, so a requeued task never matches. */
export function reconcileMoved(host = hostName(loadConfig())): boolean {
  let folded = false;
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const id = fileId(p), queued = P("tasks", "inbox", `${id}.md`);
    if (!existsSync(queued)) continue;
    const active = readDoc(p), inbox = readDoc(queued);
    if (!active.meta.id || active.meta.id !== inbox.meta.id) continue;
    // a move bumps `moves` and keeps `started`; a requeue leaves `moves` unchanged. Some sync-restored copies lose
    // their claim metadata (claimed_by is gone) but still carry the move note; those belong to the move too.
    const movedAhead = inbox.meta.moves !== undefined && Number(inbox.meta.moves) === Number(active.meta.moves ?? 0) + 1;
    const restoredBesideMove = !active.meta.claimed_by && inbox.body.includes("\nMoved here from ");
    if (!movedAhead && !restoredBesideMove) continue;
    if ((active.meta.started ?? "") !== (inbox.meta.started ?? "")) continue;
    // the queued copy is the request plus the move note; the owner appends after the request, so split at the divergence
    let i = 0;
    const n = Math.min(inbox.body.length, active.body.length);
    while (i < n && inbox.body.charCodeAt(i) === active.body.charCodeAt(i)) i++;
    let added = "";
    if (i < active.body.length) {
      // both additions open with the same section marker; back up to that shared head so the heading stays whole
      const SECTION = "\n\n## ";
      const head = active.body.lastIndexOf(SECTION, i);
      added = active.body.slice(head >= 0 && i - head <= SECTION.length ? head : i);
    }
    // notes already folded are a prefix of the active copy's additions (they only grow); append only what is beyond it,
    // so a repeated correction keeps its own place and a restored copy of the same active file adds nothing twice
    const seen = Number(inbox.meta.moved_owner_len ?? 0);
    const body = added.length > seen ? inbox.body + added.slice(seen) : inbox.body;
    // an approval withdrawn on the active copy is withdrawn for the move too; never grant one back from the stale copy
    const gate_override = active.meta.gate_override === undefined ? undefined : inbox.meta.gate_override;
    writeDoc(queued, { ...inbox.meta, gate_override, moved_owner_len: added.length > seen ? String(added.length) : inbox.meta.moved_owner_len }, body);
    unlinkSync(p);
    journal(host, L(`↩️ ${id}: folded the owner's late change into the moved copy (approval ${gate_override ?? "cleared"})`,
      `↩️ ${id}：把老板后来的修改并入已移动的副本（审批 ${gate_override ?? "已清除"}）`));
    folded = true;
  }
  return folded;
}
sync.setAfterPull(() => { reconcileMoved(); });

/** Files among the open tasks that have no `id` are not tasks. An agent adds a note to a task that has just moved to another
 *  folder, and its append creates a new file holding only that note. Requeued like a task, one became
 *  tasks/inbox/undefined.md, which nothing reads (2026-12-29, T-17778). Set them aside as tasks/notes/<task>-<hash>.md before
 *  anything walks these folders or writes the task's file there; joinNotes (cli.ts) adds them to the task. The name comes
 *  from the text, so two machines that see the same file make the same note. */
export function collectNotes() {
  for (const folder of ["inbox", "active", "waiting", "blocked"]) for (const p of list(P("tasks", folder), /^T-.*\.md$/)) try {
    const raw = readFileSync(p), note = raw.toString("utf8").trim();
    if (/^---\n(?:[^\n]*\n)*?id:\s*\S[^\n]*\n(?:[^\n]*\n)*?---(?:\n|$)/.test(raw.toString("utf8"))) continue; // an id read from the same bytes that would be set aside
    if (!note || isDamaged(p, raw)) continue; // being written, or torn by a crash: sync reports those
    const name = `${fileId(p)}-${Bun.hash(note).toString(36)}.md`, dest = P("tasks", "notes", name);
    const known = existsSync(dest);
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(p, dest); // not a copy: a command still writing to the file goes on writing to the note
    const first = note.split("\n").find((l) => l.trim() && l !== "---")?.slice(0, 120) ?? "";
    if (!known) journal(hostName(loadConfig()), L(`📎 tasks/${folder}/${fileId(p)}.md is not a task (no id): kept as tasks/notes/${name}, not queued: ${first}`,
      `📎 tasks/${folder}/${fileId(p)}.md 不是任务（没有编号），已存为 tasks/notes/${name}，不会排队执行：${first}`));
  } catch (e) {
    // moved by another process meanwhile, or held open by one (Windows): the next pass looks again
    if (!["ENOENT", "EBUSY", "EPERM", "EACCES"].includes((e as { code?: string }).code ?? "")) throw e;
  }
}

/** Commit every local change via the Worker's compare-and-swap; false if we lost a race (or are offline). */
export const commitPush = (msg: string, opts?: { force?: boolean }) => locked(() => _commitPush(msg, opts));
export const _commitPush = (msg: string, opts?: { force?: boolean }): Promise<boolean> => {
  collectNotes(); // a conflict pulls inside the commit
  return sync.commitPush(msg, opts);
};

/** Discard local edits and re-pull. */
export const resetToUpstream = () => sync.resetToUpstream();

// ------------------------------------------------------------------ markdown docs w/ front-matter
export type Doc = { meta: Record<string, string>; body: string };

export function readDoc(path: string): Doc {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

/** Model output is untrusted: a field the spec says is a string can arrive as a number, object or nothing at all.
 *  Coerce at the door so one malformed field cannot abort a whole run (it used to take the daemon down). */
export const asText = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

export function writeDoc(path: string, meta: Record<string, string | undefined>, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  const head = Object.entries(meta).filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, " ")}`).join("\n");
  writeFileAtomic(path, `---\n${head}\n---\n${asText(body).trimEnd()}\n`);
}

export const list = (dir: string, re = /\.md$/) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => join(dir, f)) : [];

/** "…/decisions/open/D-0001.md" → "D-0001". Always use this (not split("/")): on Windows list() returns
 *  backslash paths, so splitting on "/" yields the whole path — that silently broke every chat reply to a card. */
export const fileId = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.md$/, "");

/** Non-primary hosts mint IDs with a host letter (T-M0001) so two machines never create the same ID. */
let idTag = "";
export const setIdTag = (tag: string) => { idTag = tag; };

const idHighWater = new Map<string, number>();
export function nextId(prefix: string, dir: string): string {
  const ck = `${dir}|${prefix}|${idTag}`;
  let max = idHighWater.get(ck);
  const exists = existsSync(dir);
  if (max === undefined || !exists) {
    let hi = max !== undefined && exists ? max : 0;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        const m = e.name.match(new RegExp(`^${prefix}-${idTag}(\\d+)`));
        if (m) hi = Math.max(hi, +m[1]);
      }
    };
    if (existsSync(dir)) walk(dir);
    max = hi;
    idHighWater.set(ck, max);
  }
  // the local mirror can lag other hosts: never hand out an id whose file already exists in any state folder
  const taken = (id: string) => existsSync(dir) && readdirSync(dir, { withFileTypes: true })
    .some((e) => e.isDirectory() ? existsSync(join(dir, e.name, `${id}.md`)) : e.name === `${id}.md`);
  let n = max + 1;
  while (taken(`${prefix}-${idTag}${String(n).padStart(4, "0")}`)) n++;
  idHighWater.set(ck, n);
  return `${prefix}-${idTag}${String(n).padStart(4, "0")}`;
}
/** Forget the nextId high-water marks (tests clearing a data folder in place). */
export function resetIdCache() { idHighWater.clear(); }

/**
 * Whether `host` is the fleet's primary (runs routines, the judge, the server, mints untagged ids). Named by
 * [fleet] primary; with none named, a host is the primary only while it is alone: once another host's heartbeat
 * is in the data, it is a worker, so a machine that joined before its config synced never takes over.
 */
export function isPrimary(cfg: Cfg, host = hostName(cfg)): boolean {
  if (cfg.fleet?.primary) return cfg.fleet.primary === host;
  return !list(P("fleet", "hosts"), /\.json$/).some((p) => basename(p, ".json") !== host);
}

/** Id tag for a host: "" on the primary, else [host].id_tag or the host name's first letter, upper-cased. */
export function idTagFor(cfg: Cfg, host: string): string {
  if (isPrimary(cfg, host)) return "";
  return String(cfg.host?.id_tag ?? (host.replace(/[^a-z]/gi, "").charAt(0) || "W")).toUpperCase();
}

// ------------------------------------------------------------------ tasks
export type TaskOpts = {
  agent?: string; cli?: string; host?: string; requires?: string; soft_pins?: string; prefer?: string; weight?: string; repo?: string; priority?: string; source?: string;
  extra?: Record<string, string>;
};

/** Plain-word capability tags every host and planner shares. Detected ones are found on the machine; the rest only the owner
 *  sets (Settings → Machines, `fleet.host_tags`). Tasks name them in `requires`, e.g. "android" or "os:windows|windows-vm". */
export const TAG_GLOSSARY: Record<string, string> = {
  android: "Android emulator (adb + an AVD) for running and screenshotting Android builds",
  ios: "Xcode with iOS simulators for iOS builds, runs and screenshots",
  xcode: "Xcode installed (macOS/iOS builds, signing)",
  docker: "Docker available",
  "windows-vm": "a Windows guest on this machine for Windows builds and tests",
  bench: "quiet machine reserved for performance benchmarks",
  gpu: "real GPU and display for rendering / frame-rate measurement",
  appstore: "signed in to upload to App Store Connect",
};
/** Common spellings a model or person invents for a tag, so a task asking for "os:android" still finds the Android host. */
const TAG_ALIASES: Record<string, string> = {
  "os:android": "android", "android-emulator": "android", emulator: "android",
  "os:ios": "ios", "ios-simulator": "ios", simulator: "ios", "cli:xcodebuild": "xcode",
  "windows": "os:windows|windows-vm", "os:windows": "os:windows|windows-vm",
  macos: "os:macos", mac: "os:macos", osx: "os:macos", darwin: "os:macos", "os:mac": "os:macos", "os:darwin": "os:macos",
  linux: "os:linux",
  // bare CLI names → the cli:<name> tag machines report (docker is excluded: it is detected as a plain "docker" tag)
  ...Object.fromEntries(["gh", "cargo", "bun", "node", "claude", "codex", "agy", "opencode", "devin"].map((c) => [c, `cli:${c}`])),
};
/** Rewrites each requirement through the alias table ("os:android" → "android"); unknown words stay as written. */
export function normalizeRequires(req?: string): string {
  return [...new Set((req ?? "").split(",").map((r) => r.trim()).filter(Boolean)
    .map((r) => [...new Set(r.split("|").flatMap((x) => {
      const w = x.trim(), low = w.toLowerCase();
      return (TAG_ALIASES[low] ?? (w.startsWith("host:") ? w : low)).split("|"); // tags are lowercase; host names keep their case
    }))].join("|")))].join(",");
}
const tagWord = (t: unknown) => String(t ?? "").trim().toLowerCase().replace(/[^a-z0-9:._|-]/g, "").slice(0, 32);
/** The owner's tags for one machine (`fleet.host_tags`, settable from the app). A leading "-" hides a detected tag. */
export const ownerTags = (cfg: Cfg, host: string): string[] => {
  const v = cfg.fleet?.host_tags?.[host];
  return (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : []).map(tagWord).filter(Boolean);
};
/** The CLIs the owner allows on a machine (`fleet.host_clis`; absent = every installed CLI). */
export function hostClis(cfg: Cfg, host = hostName(cfg)): string[] | undefined {
  const v = cfg.fleet?.host_clis?.[host];
  if (v === undefined || v === null) return undefined;
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : [];
  return [...new Set(raw.map((c) => String(c).trim()).filter((c) => AGENT_CLIS.includes(c)))];
}
/** One rule every CLI choice on this machine asks: is this CLI allowed here? */
export const hostAllowsCli = (cfg: Cfg, cli: string, host = hostName(cfg)): boolean => {
  const allowed = hostClis(cfg, host);
  return !allowed || allowed.includes(cli);
};
/** GitHub `owner/name` validated strictly: no leading dash, no "." / ".." components, bounded lengths. */
export const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export function validOwnerRepo(repo: string): boolean {
  if (!OWNER_REPO_RE.test(repo)) return false;
  const name = repo.slice(repo.indexOf("/") + 1);
  return name !== "." && name !== ".." && !name.startsWith("-");
}
let detected: { at: number; tags: string[] } | null = null;
/** Tags found on this machine, re-checked every 10 minutes (installing Xcode or an emulator shows up without a restart). */
export function detectedTags(): string[] {
  if (detected && Date.now() - detected.at < 600_000) return detected.tags;
  const tags: string[] = [];
  try {
    const home = homedir();
    if (process.platform === "darwin" && which("xcodebuild") && existsSync("/Applications/Xcode.app")) tags.push("xcode", "ios");
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
      || [join(home, "Library/Android/sdk"), join(home, "Android/Sdk"), join(home, "AppData/Local/Android/Sdk")].find(existsSync);
    const avd = process.env.ANDROID_AVD_HOME || join(home, ".android", "avd");
    if ((which("emulator") || (sdk && existsSync(join(sdk, "emulator")))) && existsSync(avd) && readdirSync(avd).some((f) => f.endsWith(".avd"))) tags.push("android");
    if (which("docker")) tags.push("docker");
  } catch {}
  detected = { at: Date.now(), tags };
  return tags;
}

/** Capabilities of this machine: os:<linux|macos|windows>, host:<name>, detected tags (android, ios…), config [host].caps,
 *  and the owner's tags for it; "-tag" in the owner's list removes a detected one that is wrong. `ios` is left out while
 *  the simulators do not answer (backend/src/simulator.ts), even when the owner set it. */
const whichCapsCache = new Map<string, { ok: boolean; at: number }>();
const whichFns = new WeakMap<Function, number>();
let whichFnSeq = 0;
const whichFnId = () => {
  const fn = Bun.which as unknown as Function;
  let id = whichFns.get(fn);
  if (!id) { id = ++whichFnSeq; whichFns.set(fn, id); }
  return id;
};
/** Which() with a 60 s TTL, keyed by PATH and the live Bun.which function (so a test's spy is never cached over). */
function whichCached(bin: string): boolean {
  const key = `${process.env.PATH ?? ""}\0${bin}\0${whichFnId()}`;
  const hit = whichCapsCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const ok = which(bin);
  whichCapsCache.set(key, { ok, at: Date.now() });
  return ok;
}
export function hostCaps(cfg: Cfg): string[] {
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  const clis = [...AGENT_CLIS.filter((c) => hostAllowsCli(cfg, c)), "gh", "cargo", "bun", "node"].filter((c) => whichCached(c)).map((c) => `cli:${c}`);
  const owner = ownerTags(cfg, hostName(cfg));
  const hidden = owner.filter((t) => t.startsWith("-")).map((t) => t.slice(1));
  if (simulatorFault()) hidden.push("ios");
  const extra = [...detectedTags(), ...(cfg.host?.caps ?? []), ...owner.filter((t) => !t.startsWith("-"))].filter((t) => !hidden.includes(t));
  return [...new Set([`os:${os}`, `host:${hostName(cfg)}`, `arch:${process.arch}`, ...clis, ...extra])];
}

/** One requirement; "a|b" means either cap will do (e.g. cli:bun|cli:node). */
export const capOk = (req: string, caps: string[]) => req.split("|").some((r) => caps.includes(r.trim()));

/** The first requirement no known host satisfies, all of them ("a+b") when each has a host but no single host has the set,
 *  or "" when the fleet cannot establish a missing capability. */
export function unrunnableReason(reqs: string[], hostCapsList: string[][]): string {
  if (!hostCapsList.length) return "";
  const norm = normalizeRequires(reqs.join(",")).split(",").filter(Boolean);
  return norm.find((r) => !hostCapsList.some((caps) => capOk(r, caps)))
    ?? (hostCapsList.some((caps) => norm.every((r) => capOk(r, caps))) ? "" : norm.join("+"));
}

/** How long a tag may stay paused and still count as one its machine has. An overloaded Mac gets its simulators back within
 *  minutes to an hour; after this long somebody has to look at the machine. */
const BRIEF_PAUSE_MS = 3 * 3600_000;
/** The tags a machine has, with those it paused a short while ago: it is expected to offer them again by itself. A pause
 *  without a start time (older code) counts as a long one. */
const expectedCaps = (h: Pick<HostBeat, "caps" | "paused" | "paused_since">): string[] =>
  [...h.caps, ...Object.keys(h.paused ?? {}).filter((t) => Date.now() - Date.parse(h.paused_since?.[t] ?? "") < BRIEF_PAUSE_MS)];

/** Why no machine in `hosts` can take a task, for the people and agents who have to correct it: the tags nobody has, or
 *  which machine has which part of the set, plus any tag a machine has paused. "" when one of them can, even if it is
 *  offline or has only just paused a tag: that is a normal wait. */
export function whyUnservable(meta: Record<string, string>, hosts: Pick<HostBeat, "host" | "caps" | "paused" | "paused_since">[]): string {
  const expected = hosts.map((h) => ({ host: h.host, caps: expectedCaps(h) }));
  if (!hosts.length || expected.some((h) => matches(meta, h.caps))) return "";
  const reqs = taskReqs(meta);
  const having = (r: string) => expected.filter((h) => capOk(r, h.caps)).map((h) => h.host);
  const nobody = reqs.filter((r) => !having(r).length);
  const why = nobody.length
    ? L(`no machine has ${nobody.map((r) => `"${r}"`).join(", ")}`, `没有机器带${nobody.map((r) => `「${r}」`).join("、")}标签`)
    : L(`no single machine has all of ${reqs.map((r) => `"${r}" (${having(r).join(", ")})`).join(", ")}`,
      `没有一台机器同时带${reqs.map((r) => `「${r}」（${having(r).join("、")}）`).join("和")}`);
  const paused = hosts.flatMap((h) => Object.entries(h.paused ?? {}).filter(([t]) => reqs.some((r) => r.split("|").includes(t)))
    .map(([t, reason]) => L(`${h.host} has "${t}" paused: ${reason}`, `${h.host} 的「${t}」已暂停：${reason}`)));
  return [why, ...paused].join(L("; ", "；"));
}

/** Toolchain a repo needs, read from its manifest files. Empty when the repo dir is not on this machine. */
export function repoRequires(repo?: string): string[] {
  if (!repo) return [];
  const dir = resolve(repo.replace(/^~/, homedir()));
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  if (existsSync(join(dir, "Cargo.toml"))) out.push("cli:cargo");
  if (existsSync(join(dir, "package.json"))) out.push("cli:bun|cli:node");
  return out;
}

/** Everything a task needs of its machine: its tags, its host, and what its local repo needs. The `bench` tag says where
 *  measurements go by default, not what a machine can do, so a machine named in `host` takes the task without it
 *  (T-H0252: the owner moved a benchmark to another machine and it waited for the tagged one). */
const taskReqs = (meta: Record<string, string>): string[] => {
  const named = !!meta.host && meta.host !== "any";
  return [...new Set([meta.requires, named ? `host:${meta.host}` : "", ...repoRequires(meta.repo)]
    .join(",").split(",").map((s) => s.trim()).filter((s) => s && !(named && s === "bench")))];
};

/** A task matches if every comma-separated requirement is in the host's caps (plus what its local repo needs). */
export const matches = (meta: Record<string, string>, caps: string[]): boolean => taskReqs(meta).every((r) => capOk(r, caps));

/** Hook set by the CLI so core stays free of policy imports. */
export let approvalGate: (source: string) => boolean = () => false;
export const setApprovalGate = (fn: (source: string) => boolean) => { approvalGate = fn; };

/** Like asText, for the option fields of a task made from model output: absent stays absent, and a list (an agent
 *  told "leave requires empty" sent `[]`) joins into the comma-separated form the card stores. */
export const optText = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : Array.isArray(v) ? v.map(asText).join(",") : asText(v);

export function newTask(title: string, body = "", o: TaskOpts = {}): string {
  title = asText(title);
  body = asText(body);
  // followups are model-written JSON, so any of these can arrive as a list or a number instead of a string
  const requires = normalizeRequires(optText(o.requires)), repo = optText(o.repo);
  const id = nextId("T", P("tasks"));
  // work the owner asked for (directly or via a delegated parent) never needs re-approval
  const folder = o.extra?.origin !== "owner" && approvalGate(o.source ?? "owner") ? "proposed" : "inbox";
  writeDoc(P("tasks", folder, `${id}.md`), {
    id, title, agent: optText(o.agent) ?? "lead", cli: o.cli ?? "auto", host: optText(o.host) ?? "any",
    // stored at creation so hosts without the repo checked out still know what it needs
    requires: [...new Set([...(requires ?? "").split(","), ...repoRequires(repo)].map((x) => x.trim()).filter(Boolean))].join(","), prefer: o.prefer ?? "", weight: o.weight ?? "normal", repo: repo ?? "", priority: optText(o.priority) ?? "normal", source: o.source ?? "owner",
    created: now(), ...(o.extra ?? {}),
  }, body || title);
  return id;
}

export const findBin = (bin: string): string | null =>
  Bun.which(bin, process.env.PATH !== undefined ? { PATH: process.env.PATH } : undefined);
export const which = (bin: string) => findBin(bin) !== null;

export { unshim } from "./spawn";

/** The agent CLIs Noop can run tasks with, in the default order: Claude, Codex, Antigravity (`agy`), OpenCode, Devin. */
export const AGENT_CLIS = ["claude", "codex", "agy", "opencode", "devin"];

export type FallbackRole = "chat" | "execution" | "planner" | "judge";
export const FALLBACK_ROLES: FallbackRole[] = ["chat", "execution", "planner", "judge"];
export type FallbackStep = { cli: string; model: string };
export type FallbacksMap = Record<FallbackRole, FallbackStep[]>;

export const DEFAULT_LIGHT_AGENTS = ["chief-of-staff", "dispatcher", "ops-watcher"] as const;

/** Agents that run light tasks on the fast model unless the owner overrides the list. */
export function lightAgents(cfg: Cfg): string[] {
  if (Array.isArray(cfg.clis?.light_agents))
    return cfg.clis.light_agents.map((a: unknown) => String(a ?? "").trim()).filter(Boolean);
  return [...DEFAULT_LIGHT_AGENTS];
}

/** Whether a task uses the light execution tier: the owner can disable it, heavy/hard tasks stay normal, and
 *  explicit weight/difficulty "light" or the configured light agents opt in. */
export function isLightTask(meta: Record<string, string> | undefined, cfg: Cfg): boolean {
  if (!meta || cfg.clis?.light_tier === false) return false;
  if (meta.difficulty === "hard" || meta.weight === "heavy") return false;
  if (meta.weight === "light" || meta.difficulty === "light") return true;
  return lightAgents(cfg).includes(meta.agent ?? "");
}

const MODEL_ID_RE = /^[\w.:/@+-]{0,80}$/;
const DEFAULT_FAST: FallbackStep[] = [
  { cli: "claude", model: "claude-haiku-5-5" },
  { cli: "codex", model: "gpt-6-luna" },
  { cli: "agy", model: "" },
  { cli: "opencode", model: "" },
  { cli: "devin", model: "" },
];

/** Clean and deduplicate a fallback step list from settings or config. Returns null when nothing valid remains. */
export function cleanFallbackSteps(raw: unknown, opts?: { uniqueCli?: boolean }): FallbackStep[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: FallbackStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const cli = String((item as { cli?: unknown }).cli ?? "").trim();
    const modelRaw = (item as { model?: unknown }).model;
    const model = modelRaw == null ? "" : String(modelRaw).trim();
    if (!AGENT_CLIS.includes(cli) || !MODEL_ID_RE.test(model)) continue;
    const key = opts?.uniqueCli ? cli : `${cli}\0${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ cli, model });
    if (out.length >= 12) break;
  }
  return out.length ? out : null;
}

/** The default fallback chain for a role, honoring legacy config.toml fields when present. */
export function defaultFallbackChain(cfg: Cfg, role: FallbackRole): FallbackStep[] {
  if (role === "execution") {
    const pref = Array.isArray(cfg.clis?.preference) ? cfg.clis.preference.map(String).filter((c: string) => AGENT_CLIS.includes(c)) : [];
    const order = [...new Set([...pref, ...AGENT_CLIS])];
    return order.map((cli) => ({
      cli,
      model: typeof cfg.clis?.[cli]?.model === "string" ? cfg.clis[cli].model.trim() : (cli === "claude" ? "claude-opus-5-5" : ""),
    }));
  }
  if (role === "planner") {
    const rCli = String(cfg.router?.cli ?? "");
    if (AGENT_CLIS.includes(rCli)) {
      const m = typeof cfg.router?.model === "string" && cfg.router.model.trim()
        ? cfg.router.model.trim()
        : (rCli === "claude" ? "claude-haiku-5-5" : rCli === "codex" ? "gpt-6-luna" : "");
      return [{ cli: rCli, model: m }, ...DEFAULT_FAST.filter((s) => s.cli !== rCli).map((s) => ({ ...s }))];
    }
    return DEFAULT_FAST.map((s) => ({ ...s }));
  }
  if (role === "judge") {
    const primary = AGENT_CLIS.includes(String(cfg.judge?.cli)) ? String(cfg.judge.cli) : "claude";
    const m = typeof cfg.judge?.model === "string" && cfg.judge.model.trim()
      ? cfg.judge.model.trim()
      : (primary === "claude" ? "claude-opus-5-5" : "");
    return [
      { cli: primary, model: m },
      ...AGENT_CLIS.filter((c) => c !== primary).map((c) => ({ cli: c, model: c === "claude" ? "claude-opus-5-5" : "" })),
    ];
  }
  // chat
  const routerCli = AGENT_CLIS.includes(String(cfg.router?.cli)) ? String(cfg.router.cli) : "claude";
  const primaryModel = typeof cfg.router?.model === "string" && cfg.router.model.trim()
    ? cfg.router.model.trim()
    : (routerCli === "claude" ? "claude-haiku-5-5" : routerCli === "codex" ? "gpt-6-luna" : "");
  const sameFallbacks = Array.isArray(cfg.router?.fallback)
    ? cfg.router.fallback.map(String).map((s: string) => s.trim()).filter(Boolean)
    : (routerCli === "claude" ? ["claude-sonnet-5-5"] : []);
  const raw: FallbackStep[] = [
    { cli: routerCli, model: primaryModel },
    ...sameFallbacks.map((model: string) => ({ cli: routerCli, model })),
    ...DEFAULT_FAST.filter((s) => s.cli !== routerCli).map((s) => ({ ...s })),
  ];
  return cleanFallbackSteps(raw) ?? DEFAULT_FAST.map((s) => ({ ...s }));
}

export function roleChain(cfg: Cfg, role: FallbackRole): FallbackStep[] {
  // same-CLI model fallbacks are allowed when the configured models are distinct; callers that need distinct CLIs
  // (executionClis, executionModel, saveSettings) dedupe by CLI themselves
  return cleanFallbackSteps(cfg.fallbacks?.[role]) ?? defaultFallbackChain(cfg, role);
}

export function effectiveFallbacks(cfg: Cfg): FallbacksMap {
  return {
    chat: roleChain(cfg, "chat"),
    execution: roleChain(cfg, "execution"),
    planner: roleChain(cfg, "planner"),
    judge: roleChain(cfg, "judge"),
  };
}

export function defaultFallbacks(cfg: Cfg): FallbacksMap {
  return {
    chat: defaultFallbackChain(cfg, "chat"),
    execution: defaultFallbackChain(cfg, "execution"),
    planner: defaultFallbackChain(cfg, "planner"),
    judge: defaultFallbackChain(cfg, "judge"),
  };
}

export function executionClis(cfg: Cfg): string[] {
  return [...new Set(roleChain(cfg, "execution").map((s) => s.cli))];
}

/** The fast fallback chain for light tasks: explicit `fallbacks.execution_light`, else each execution CLI's
 *  planner-chain fast model (then DEFAULT_FAST) when one is named, keeping the execution model otherwise. */
export function lightChain(cfg: Cfg): FallbackStep[] {
  const custom = cleanFallbackSteps(cfg.fallbacks?.execution_light, { uniqueCli: true });
  if (custom) return custom;
  const planner = roleChain(cfg, "planner");
  return roleChain(cfg, "execution").map((step) => {
    const fast = planner.find((s) => s.cli === step.cli) ?? DEFAULT_FAST.find((s) => s.cli === step.cli);
    const model = fast?.model?.trim();
    return { cli: step.cli, model: model ? model : step.model };
  });
}

export function executionModel(cfg: Cfg, cli: string, meta?: Record<string, string>): string {
  if (meta && isLightTask(meta, cfg)) {
    const entry = lightChain(cfg).find((s) => s.cli === cli);
    if (entry) return entry.model;
  }
  const custom = cleanFallbackSteps(cfg.fallbacks?.execution, { uniqueCli: true });
  const entry = custom?.find((s) => s.cli === cli);
  if (entry) return entry.model;
  return typeof cfg.clis?.[cli]?.model === "string" ? cfg.clis[cli].model.trim() : (cli === "claude" ? "claude-opus-5-5" : "");
}

/** Which CLI runs a task, strongest first:
 *  0. a Slack/Discord task: the order in Settings → Slack / Discord, when one is set;
 *  1. a CLI pinned on the task itself (`noop add --cli …`, a routine's `cli`): the owner naming one for this task;
 *  2. the owner's per-member config (Settings → Members → `clis.agents`): policy for that agent, not a suggestion;
 *  3. `cli_hint`, what the planner (an AI call, see planInbox) suggested for this task — a hint, so it may not
 *     override policy. It used to be written into `cli`, which made every planned task look owner-pinned;
 *  4. otherwise the execution fallback chain's CLIs in order.
 *  The per-member config is checked before the hint on purpose: an owner who sets a member to codex-only in the app
 *  must not have that silently undone by the planner picking Claude for a task it calls "hard". */
export function allowedClis(meta: Record<string, string>, cfg: Cfg): string[] {
  const watch = watchOrder(meta, cfg);
  if (watch.length) return watch;
  if (meta.cli && meta.cli !== "auto") return [meta.cli];
  const own = cliPolicy(meta, cfg);
  if (own) return own;
  if (AGENT_CLIS.includes(meta.cli_hint ?? "")) return [meta.cli_hint!];
  return executionClis(cfg);
}

/** The order in Settings → Slack / Discord for the tasks that handle their messages (and Discord's digest), else [].
 *  Read from the settings by the task's source, not copied onto the task: a change also reaches one already waiting. */
export function watchOrder(meta: Record<string, string>, cfg: Cfg): string[] {
  const source = (meta.source ?? "").replace(/^approved:/, "");
  if (source === "routine:slack-watch") return watchClis(cfg.slack?.cli);
  if (source === "routine:discord-watch" || source === "routine:discord-digest") return watchClis(cfg.discord?.cli);
  return [];
}

/** The CLIs the owner allows for this task, in order, or null when no setting says: the Slack / Discord setting for
 *  their tasks, else the member's own (Settings → Members → `clis.agents`). */
export function cliPolicy(meta: Record<string, string>, cfg: Cfg): string[] | null {
  const watch = watchOrder(meta, cfg);
  if (watch.length) return watch;
  const per = cfg.clis?.agents?.[meta.agent || "lead"];
  return Array.isArray(per) && per.length ? per : null;
}

/** What the planner may write back about the CLI: only a `cli_hint`, and only when the task is not pinned and its
 *  agent has no per-member policy — either of those would overrule the suggestion anyway.
 *  `available` is the set of CLIs installed on some online host (see fleetClis): a hint naming a CLI no machine has
 *  would narrow allowedClis to a CLI nobody can run, and the task would sit in the inbox forever. */
export function cliHintPatch(meta: Record<string, string>, per: unknown, suggestion: unknown, available: string[]): Record<string, string> {
  const pinned = meta.cli && meta.cli !== "auto";
  const hint = typeof suggestion === "string" && AGENT_CLIS.includes(suggestion) ? suggestion : "";
  if (pinned || (Array.isArray(per) && per.length) || !hint || !available.includes(hint)) return {};
  return { cli_hint: hint };
}

/** The known agent CLIs in a list, in its order, each once. */
export const cliOrder = (v: unknown): string[] => Array.isArray(v) ? [...new Set(v.map((c) => String(c).trim()))].filter((c) => AGENT_CLIS.includes(c)) : [];
/** Settings → Slack / Discord `cli`: the CLIs their tasks run on, first choice first; empty = the member's own order.
 *  settings.json written before the app had this setting holds one name: "codex" could still fall back to Claude. */
export const watchClis = (v: unknown): string[] => (v === "codex" ? ["codex", "claude"] : cliOrder(typeof v === "string" ? [v] : v));
/** How a CLI is called in the app and in notices. */
export const cliName = (cli: string) => CLI_NAMES[cli] ?? cli;
const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", devin: "Devin", agy: "Antigravity" };

/** The agent CLIs installed on at least one of these hosts, read from their `cli:*` caps. */
export function fleetClis(caps: string[][]): string[] {
  return AGENT_CLIS.filter((c) => caps.some((cs) => cs.includes(`cli:${c}`)));
}

/** May quota/login failover switch this task to `cli`? Not when the owner's order (see cliPolicy) leaves that CLI out:
 *  a member set to ["claude"] waits for Claude instead of silently running on Codex. Without one any CLI may take
 *  over, as before. */
export function failoverAllowed(meta: Record<string, string>, cfg: Cfg): (cli: string) => boolean {
  const own = cliPolicy(meta, cfg);
  return (cli) => !own || own.includes(cli);
}

export function chooseCli(meta: Record<string, string>, cfg: Cfg): string | null {
  return allowedClis(meta, cfg).find((c) => hostAllowsCli(cfg, c) && which(c)) ?? null;
}

// ------------------------------------------------------------------ fleet presence (heartbeats)
/** A coordinator can keep scheduling and judging without claiming any work. */
export const workerDisabled = (cfg: Cfg): boolean =>
  (cfg.host?.max_parallel ?? 1) <= 0;

export type HostBeat = { host: string; caps: string[]; seen: string; busy: number; version: string; stats?: any;
  /** Tags this machine should have but leaves out of `caps` for now, each with the reason. */ paused?: Record<string, string>;
  /** When each paused tag was paused, in the server's time like `seen`; older heartbeats omit it. */ paused_since?: Record<string, string>;
  /** True when this host has disabled task execution; older heartbeats omit it. */ worker_disabled?: boolean;
  /** The noop code this host runs: its commit and that commit's page. */ rev?: string; rev_url?: string;
  /** Its release label: the tag it was built from ("v1.4.6", or "v1.4.6-3-gabc1234" past a tag); absent from older daemons. */ release?: string;
  /** Its private IPv4 address on the local network; absent when none can be found. */ lan?: string;
  /** Per running task: when its agent last showed a sign of life and what it was doing. */ activity?: Record<string, Activity>;
  /** Its AI accounts: how each signs in, as whom, its state, and which one runs next (src/accounts.ts accountsInfo). */ accounts?: unknown[];
  /** The model ids each installed agent CLI reports on this machine (src/models.ts). */ models?: Record<string, ModelOption[]> };

/** A running agent's latest sign of life: any output; for Claude also the step it took ("Bash · gh pr checks 814"). */
export type Activity = { at: string; step?: string; steps: number;
  /** The model actually answering (Claude reports it in its stream; Codex: the one it was started with). */ model?: string;
  /** Claude's own plan for the run, from its latest TodoWrite: each item and whether it is done, in progress or not started. */
  plan?: PlanItem[] };
export type PlanItem = { text: string; state: "done" | "active" | "todo" };
/** This process's running agents (written by runAgent, published in the heartbeat). */
export const agentActivity = new Map<string, Activity>();

/** The commit of the code this process runs (read once) and its GitHub page. */
let codeRev: { rev?: string; rev_url?: string } | undefined;
export function runningRev(): { rev?: string; rev_url?: string } {
  if (codeRev) return codeRev;
  if (COMPILED) {
    const rev = REV || undefined;
    return (codeRev = { rev, rev_url: rev ? `https://github.com/${DEFAULT_REPO}/commit/${rev}` : undefined });
  }
  const git = (...a: string[]) => { try { return Bun.spawnSync(["git", "-C", CODE, ...a], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim(); } catch { return ""; } };
  const rev = REV || git("rev-parse", "HEAD") || undefined;
  const repo = git("remote", "get-url", "origin").match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?$/)?.[1] ?? (rev ? DEFAULT_REPO : undefined);
  return (codeRev = { rev, rev_url: rev && repo ? `https://github.com/${repo}/commit/${rev}` : undefined });
}

/** The release label of the running code: a tag-based `git describe`, never a bare hash or the "dev" fallback. */
export function runningRelease(): string | undefined {
  return /^v?\d+\.\d+/.test(VERSION) ? VERSION : undefined;
}

type Iface = { address: string; family: string | number; internal: boolean };
/** Virtual adapters whose private addresses are not the machine's LAN address (VPN, proxy TUN, containers, VMs). */
const VIRTUAL_IFACE = /^(utun|tun|tap|wg|tailscale|zt|docker|br-|veth|virbr|vmnet|vboxnet|bridge|llw|awdl|anpi|ap\d|lo|vEthernet)/i;
const isPrivateV4 = (a: string) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
/** The machine's private IPv4 on its local network: ignores loopback, link-local, VPN/proxy tunnels (198.18.x, 100.64.x)
 *  and container/VM bridges; prefers wired/Wi-Fi adapters (en*, eth*, wl*). Undefined when nothing qualifies. */
export function lanAddress(ifaces: Record<string, Iface[] | undefined> = networkInterfaces()): string | undefined {
  const found = Object.entries(ifaces).flatMap(([name, list]) =>
    VIRTUAL_IFACE.test(name) ? [] : (list ?? []).filter((i) => (i.family === "IPv4" || i.family === 4) && !i.internal && isPrivateV4(i.address))
      .map((i) => ({ name, address: i.address })));
  const physical = (n: string) => /^(en|eth|wl|Ethernet|Wi-?Fi)/i.test(n) ? 0 : 1;
  return found.sort((a, b) => physical(a.name) - physical(b.name) || a.name.localeCompare(b.name, "en", { numeric: true }))[0]?.address;
}

/** Tags this machine leaves out of its caps for now, with the reason; undefined when none. */
export const pausedTags = (): Record<string, string> | undefined => {
  const fault = simulatorFault();
  return fault ? { ios: fault } : undefined;
};
const pausedSince = (): Record<string, string> | undefined => {
  const since = Date.parse(simulatorFaultSince() ?? "");
  return since ? { ios: new Date(since + sync.clockSkewMs()).toISOString() } : undefined;
};

let beatAccounts: ((cfg: Cfg) => unknown[]) | null = null;
/** accounts.ts imports core, so it hands its reporter in instead of being imported here. */
export const setBeatAccounts = (fn: (cfg: Cfg) => unknown[]) => { beatAccounts = fn; };

/** The heartbeat's `seen` is stamped in the server's time: other machines judge "online" by it, and a machine with a
 *  wrong clock otherwise drops off the fleet while it runs (T-12561). */
let onHeartbeatHook: ((cfg: Cfg) => void) | null = null;
export const setOnHeartbeat = (fn: ((cfg: Cfg) => void) | null) => { onHeartbeatHook = fn; };

export function heartbeat(cfg: Cfg, busy: number, stats?: unknown) {
  let accounts: unknown[] | undefined;
  try { accounts = beatAccounts?.(cfg); } catch {}
  let models: Record<string, ModelOption[]> | undefined;
  try { const catalog = loadModelCatalog(join(HOME_DIR, "run", "models.json")); if (Object.keys(catalog).length) models = catalog; } catch {}
  const host = hostName(cfg);
  const f = P("fleet", "hosts", `${host}.json`);
  mkdirSync(dirname(f), { recursive: true });
  writeFileAtomic(f, JSON.stringify({ host, caps: hostCaps(cfg), paused: pausedTags(), paused_since: pausedSince(), seen: new Date(Date.now() + sync.clockSkewMs()).toISOString().replace(/\.\d+Z$/, "Z"), busy, version: "1", worker_disabled: workerDisabled(cfg) || undefined, stats, ...runningRev(), release: runningRelease(), lan: lanAddress(), activity: agentActivity.size ? Object.fromEntries(agentActivity) : undefined, accounts, models } satisfies HostBeat, null, 2));
  try { onHeartbeatHook?.(cfg); } catch {}
}

/** Rewrite this machine's heartbeat from its last busy/stats (a login state change made between ticks). */
export function refreshHeartbeat(cfg: Cfg) {
  let busy = 0, stats: unknown;
  try { const h = JSON.parse(readFileSync(P("fleet", "hosts", `${hostName(cfg)}.json`), "utf8")); busy = Number(h.busy) || 0; stats = h.stats; } catch {}
  heartbeat(cfg, busy, stats);
}

/** Caps of every machine that has ever written a heartbeat, paused ones included. Offline hosts stay listed, so a routine
 *  pinned to a capability only they have (a Linux build host that is asleep) is not mistaken for one nobody can satisfy. */
export const knownHostCaps = (): string[][] => knownHosts().map((h) => (h.paused ? [...h.caps, ...Object.keys(h.paused)] : h.caps));
const knownHosts = (): HostBeat[] => list(P("fleet", "hosts"), /\.json$/).map((p) => ({ caps: [], ...JSON.parse(readFileSync(p, "utf8")) }) as HostBeat);
/** Every known machine that runs tasks, online or not. */
export const knownWorkers = (): HostBeat[] => knownHosts().filter((h) => !h.worker_disabled);

export function onlineHosts(cfg: Cfg): HostBeat[] {
  // heartbeats go up lazily (LAZY_PUSH_MS), so a shorter window would flap machines offline
  const staleMs = Math.max(cfg.fleet?.offline_after_minutes ?? 0, OFFLINE_AFTER_MINUTES) * 60_000;
  return list(P("fleet", "hosts"), /\.json$/).map((p) => JSON.parse(readFileSync(p, "utf8")) as HostBeat)
    .filter((h) => Date.now() - Date.parse(h.seen) < staleMs);
}

/** When each host last sent a heartbeat, online or not (ms). */
export const lastSeen = (): Map<string, number> =>
  new Map(list(P("fleet", "hosts"), /\.json$/).map((p) => JSON.parse(readFileSync(p, "utf8")) as HostBeat).map((h) => [h.host, Date.parse(h.seen)]));

/** Online hosts with task execution enabled. Use the local config even if our last heartbeat is stale. */
export function onlineWorkers(cfg: Cfg): HostBeat[] {
  const local = hostName(cfg);
  return onlineHosts(cfg).filter((h) => h.host === local ? !workerDisabled(cfg) : !h.worker_disabled);
}

export const reqList = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Should this host leave the task for a preferred, currently-online host? */
function yieldToPreferred(meta: Record<string, string>, caps: string[], cfg: Cfg, hosts = onlineHosts(cfg)): boolean {
  const prefer = reqList(meta.prefer);
  if (!prefer.length || prefer.every((r) => caps.includes(r))) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  if (Date.now() - Date.parse(meta.created) > waitMs) return false; // waited long enough
  return hosts.some((h) => h.host !== hostName(cfg) && prefer.every((r) => h.caps.includes(r)));
}

/** The owner's machine priority (`fleet.host_priority`, e.g. { "omarchy-lb": 10, "macbook": -5 }; settable from settings.json).
 *  Higher goes first; unlisted machines are 0. It only orders machines that can all run a task: `requires` / `host:` pins
 *  and the task's own `prefer` still win. */
export const hostPriority = (cfg: Cfg, host: string): number => Number(cfg.fleet?.host_priority?.[host] ?? 0) || 0;

/** Device condition: an online machine counts as free for more work only with CPU and memory headroom. */
export const hostHasRoom = (h: HostBeat): boolean => {
  const s = h.stats;
  if (!s) return h.busy === 0;
  return heartPressure(s) < 0.75 && (s.memFreePct == null || s.memFreePct >= 15) && (s.diskFreeGB == null || s.diskFreeGB >= 5);
};

/** Leave the task for a higher-priority online machine that can run it and has room. Like `prefer`, the wait lapses after
 *  `prefer_wait_minutes`, so a busy or broken preferred machine never holds the queue. */
function yieldToPriority(meta: Record<string, string>, cfg: Cfg, hosts = onlineHosts(cfg)): boolean {
  const table = cfg.fleet?.host_priority;
  if (!table || !Object.keys(table).length) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  const since = Date.parse(meta.planned || meta.created);
  if (!Number.isNaN(since) && Date.now() - since > waitMs) return false;
  const me = hostName(cfg), mine = hostPriority(cfg, me), prefer = reqList(meta.prefer);
  return hosts.some((h) => h.host !== me && hostPriority(cfg, h.host) > mine && matches(meta, h.caps)
    && prefer.every((r) => h.caps.includes(r)) && hostHasRoom(h));
}

/** A host's CPU pressure as its heartbeat reports it (0-1): measured utilisation when known, else load/cores. */
const heartPressure = (s: any): number => (s?.cpuBusyPct == null ? (s?.loadRatio ?? 0) : s.cpuBusyPct / 100);

/** Heavy work goes to the least-loaded capable online host. When no host has heavy headroom the copy waits forever
 *  and nothing says so: evolve-deep T-0032 sat 9h behind the 25% free-memory gate on the only online host, which sat
 *  at 17% of 24 GB. Like yieldToPreferred, that gate lapses after `heavy_wait_minutes` — memory only: the CPU side
 *  still holds, and allowedParallel already refuses to dispatch anything below the hard memory floor. */
function yieldHeavy(meta: Record<string, string>, cfg: Cfg, myLoad: number, heavyOk: boolean, hosts = onlineHosts(cfg)): boolean {
  if (meta.weight !== "heavy") return false;
  if (!heavyOk) {
    const created = Date.parse(meta.created ?? "");
    if (Number.isNaN(created) || Date.now() - created < (cfg.resources?.heavy_wait_minutes ?? 60) * 60_000) return true;
    return myLoad >= (cfg.resources?.heavy_max_load ?? 0.5); // never start heavy work on a saturated host
  }
  const me = hostName(cfg);
  return hosts.some((h) => h.host !== me && matches(meta, h.caps) && h.stats
    && heartPressure(h.stats) + 0.2 < myLoad && h.busy === 0);
}

/** `weight: exclusive` starts only on a host with 0 running tasks, and while it runs the host starts nothing else (see
 *  `exclusiveRunning`). Anti-starvation is kept simple and priority-based: when the best candidate this host could run is
 *  exclusive and the host is busy, the host starts nothing and drains; a lower-ranked exclusive task never holds the
 *  queue, it waits behind the others like any task.
 *  A task that requires `bench` is NOT exclusive any more (T-15718): it held the host for its whole run while it mostly
 *  read code and built, and every Linux/Windows-VM task queued behind it. Bench tasks run beside ordinary tasks
 *  (`benchSlots` allows more than one), and isolate each measurement with `noop bench -- <cmd>` (src/bench.ts),
 *  which pauses the other agents for that command only, so measurements never overlap (T-13698). */
export const isExclusive = (meta: Record<string, string>): boolean => meta.weight === "exclusive";

/** A measurement task: needs the quiet `bench` host. */
export const isBench = (meta: Record<string, string>): boolean => reqList(meta.requires).includes("bench");

/** The bench tasks currently running on this host. */
export const benchTasks = (host: string, ids?: Set<string>): string[] =>
  list(P("tasks", "active"), /^T-.*\.md$/).map((p) => readDoc(p).meta)
    .filter((m) => m.claimed_by === host && isBench(m) && (!ids || ids.has(m.id))).map((m) => m.id);
export const benchRunning = (host: string, ids?: Set<string>): string | null => benchTasks(host, ids)[0] ?? null;

/** How many bench tasks may run side by side here: `[host] bench_tasks` in config.local.toml, one unless the machine says
 *  otherwise. Measurements stay serial whatever the number: `noop bench` has one lease per host and pauses every other
 *  agent, another bench task included. */
export const benchSlots = (cfg: Cfg): number => Math.max(1, Math.floor(Number(cfg.host?.bench_tasks) || 1));

/** The exclusive task currently running on this host, if any (the tick loop starts nothing else while it runs). */
export function exclusiveRunning(host: string, ids?: Set<string>): string | null {
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const m = readDoc(p).meta;
    if (m.claimed_by === host && isExclusive(m) && (!ids || ids.has(m.id))) return m.id;
  }
  return null;
}

/** `canStart` is asked last, for a task that passes every other gate: the daemon passes "this host has a usable account
 *  for it" (accounts.ts taskAccount), so a task no account here can run now stays in the inbox for another host instead
 *  of being claimed and put back — each such round trip is two commits to the Durable Object. */
export function pickTask(cfg: Cfg, myLoad = 0, heavyOk = true, running = 0, canStart: (meta: Record<string, string>) => boolean = () => true, benchBusy = false): string | null {
  const caps = hostCaps(cfg);
  const hosts = onlineHosts(cfg);
  const rank: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
  const cands = list(P("tasks", "inbox"), /^T-.*\.md$/)
    .map((p) => ({ p, m: readDoc(p).meta }))
    // the planner decides where a task runs first; unplanned tasks wait for it (at most plan_wait_minutes)
    .filter(({ m }) => m.id && (m.planned || Date.now() - Date.parse(m.created ?? "") > (cfg.fleet?.plan_wait_minutes ?? 3) * 60_000) && matches(m, caps) && chooseCli(m, cfg) && !yieldToPreferred(m, caps, cfg, hosts) && !yieldToPriority(m, cfg, hosts) && !yieldHeavy(m, cfg, myLoad, heavyOk, hosts) && !(benchBusy && isBench(m)) && canStart(m))
    .sort((a, b) => (rank[a.m.priority] ?? 2) - (rank[b.m.priority] ?? 2) || a.p.localeCompare(b.p));
  const top = cands[0];
  if (!top) return null;
  if (running > 0 && isExclusive(top.m)) return null; // drain this host for the waiting exclusive task
  return (running > 0 ? cands.find(({ m }) => !isExclusive(m)) : top)?.p ?? null;
}

/** Past max_followup_depth a result's followups are not created (it stops runaway chains); the run is told up front. */
export const atFollowupLimit = (meta: Record<string, string | undefined>, cfg: Cfg): boolean =>
  Number(meta.depth ?? 0) + 1 > (cfg.fleet?.max_followup_depth ?? 4);

/** Move inbox → active and push. The Worker's compare-and-swap commit is the distributed lock between machines. */
export const claim = (path: string, host: string) => locked(() => _claim(path, host));
async function _claim(path: string, host: string): Promise<string | null> {
  collectNotes(); // the claim writes active/<id>.md over whatever is there
  if (!existsSync(path)) return null;
  reconcileMoved(host); // a claim must never overwrite a restored active copy beside this queued one, or take its stale approval
  if (!existsSync(path)) return null;
  const raw = readFileSync(path);
  const { meta, body } = readDoc(path);
  const dest = P("tasks", "active", `${meta.id}.md`);
  writeDoc(dest, { ...meta, parked: undefined, parked_noted: undefined, unservable_since: undefined, moved_owner_len: undefined, claimed_by: host, started: now(), host_caps: hostCaps(loadConfig()).join(",") }, body);
  unlinkSync(path);
  if (await _commitPush(`[${host}] claim ${meta.id}: ${meta.title}`)) {
    // The winner may have claimed the task and already moved it on (waiting, done). The commit then conflicts only on the
    // queued copy we both deleted, the pull drops our claim, and the retry has nothing left to send: true without a claim.
    // The task is the winner's: starting it crashed the worker, and putting it back would run it twice.
    return existsSync(dest) && readDoc(dest).meta.claimed_by === host ? dest : null;
  }
  // undo only our claim (other pending local results stay queued); after a lost race the pull already applied the winner
  sync.revertLocal([relative(DATA, dest), relative(DATA, path)]);
  // A claim of ours restored from the sync base is a stale copy: its delete never reached the Worker, so the base still
  // holds it. Keeping it makes the reaper fire on every tick and rewrite the requeued copy from it, resetting the
  // attempt and stall counters. A lost race restores the winner's claim instead, which names another host (one daemon
  // per host: a claim naming this host that no run owns is stale by definition).
  const back = existsSync(dest) ? readDoc(dest).meta : null;
  if (back?.claimed_by === host) rmSync(dest, { force: true });
  // a task queued here and not pushed yet has no synced copy to revert to: put it back rather than delete it
  if (!readdirSync(P("tasks")).some((d) => existsSync(P("tasks", d, `${meta.id}.md`)))) writeFileSync(path, raw);
  return null;
}

// ------------------------------------------------------------------ journal & memory
export function journal(host: string, line: string) {
  const f = P("journal", `${today()}.md`);
  if (!existsSync(f)) writeFileSync(f, `# Journal ${today()}\n\n`);
  appendFileSync(f, `- ${hhmm()} \`${host}\` ${line}\n`);
}

/** Torn-write protection (src/integrity.ts). A crash can leave a file at full length but zero-filled; sync refuses to push such
 *  a file. Here: memory files in that state are restored from the last good copy (sync-base, then the daily snapshots) and the
 *  restore is journaled; any other damaged file sync skipped is journaled once; one snapshot of the memory files per day goes to
 *  <home>/memory-snapshots (outside the data folder, never synced). `full` checks every memory file (daemon start); otherwise only
 *  the files sync reported since the last call. Never throws: this must not take the daemon down. Call it inside `locked`. */
export function guardMemory(host: string, opts: { full?: boolean } = {}) {
  try {
    const alerts = sync.takeDamageAlerts();
    const only = opts.full ? undefined : [...new Set(alerts.map((a) => a.path))];
    const { restored, unrecovered } = recoverMemory(DATA, sync.syncBaseDir(), sync.snapshotDir(), only);
    for (const r of restored) journal(host, L(`🩹 ${r.path} was zero-filled by a crash; restored ${r.bytes} bytes from ${r.from} (edits after that copy are lost)`, `🩹 ${r.path} 被崩溃写成全零；已从 ${r.from} 恢复 ${r.bytes} 字节（该副本之后的改动已丢失）`));
    for (const u of unrecovered) journal(host, L(`⚠️ ${u.path} is damaged (${u.nul} of ${u.bytes} bytes are NUL) and no good copy exists; it is not synced`, `⚠️ ${u.path} 已损坏（${u.bytes} 字节里有 ${u.nul} 个 NUL）且没有可用的好副本；不会同步它`));
    const handled = new Set([...restored.map((r) => r.path), ...unrecovered.map((u) => u.path)]);
    for (const a of alerts) {
      if (handled.has(a.path)) continue;
      journal(host, a.side === "remote"
        ? L(`⚠️ the cloud copy of ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); the local copy replaces it on the next sync`, `⚠️ 云端的 ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；下次同步用本机副本覆盖它`)
        : L(`⚠️ ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); it is not synced`, `⚠️ ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；不会同步它`));
    }
    const snap = snapshotMemory(DATA, sync.snapshotDir(), today());
    if (snap.skipped.length) journal(host, L(`⚠️ memory snapshot skipped damaged files: ${snap.skipped.join(", ")}`, `⚠️ 记忆快照跳过了损坏的文件：${snap.skipped.join("、")}`));
  } catch (e) { console.error("memory guard failed", e); }
}

/** A lesson may open with "[ttl 7d] " (or "[ttl:7d]"): temporary state ("this week's freeze") that should not sit in the
 *  prompt tail for good. The tag is written as ", ttl 7d" inside the " _(source, date)_" suffix, so isLesson still matches. */
const TTL_PREFIX = /^\[ttl[ :]\s*(\d{1,4})\s*d(?:ays?)?\]\s*/i;
const TTL_TAG = /^(.*) _\(([^()]*?), (\d{4}-\d{2}-\d{2})(?:, ttl (\d+)d)?\)_\s*$/;
/** Same lesson modulo case, spacing and punctuation (CJK letters and digits count, so two different Chinese lessons never collapse). */
export const normLesson = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
type LessonLine = { text: string; source: string; date: string; ttl?: number };
export function parseLessonLine(line: string): LessonLine | undefined {
  if (!line.startsWith("- ")) return;
  const m = TTL_TAG.exec(line.slice(2));
  return m ? { text: m[1], source: m[2], date: m[3], ttl: m[4] ? Number(m[4]) : undefined } : undefined;
}
const lessonLine = (l: LessonLine) => `- ${l.text} _(${l.source}, ${l.date}${l.ttl ? `, ttl ${l.ttl}d` : ""})_`;
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
/** A temporary lesson is expired once its date + ttl days is before `now`. */
export const lessonExpired = (l: LessonLine, now = today()) => !!l.ttl && addDays(l.date, l.ttl) < now;

export function remember(agent: string, lessons: string[] | undefined, source: string) {
  // a single lesson the model sent as a bare string (not the array the spec asks for) is still a lesson
  const list = (Array.isArray(lessons) ? lessons : typeof lessons === "string" ? [lessons] : [])
    .map(asText).map((l) => l.trim()).filter(Boolean);
  if (!list.length) return;
  const f = P("agents", agent, "memory.md");
  if (!existsSync(f)) { mkdirSync(dirname(f), { recursive: true }); writeFileAtomic(f, `# ${agent} memory\n\n`); }
  const lines = readFileSync(f, "utf8").split("\n");
  const seen = new Map<string, number>(); // normalized text -> line index of the lesson already on file
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p) seen.set(normLesson(p.text), i); });
  const fresh: string[] = [];
  let touched = false;
  for (const raw of list) {
    const m = TTL_PREFIX.exec(raw);
    const ttl = m ? Number(m[1]) : undefined;
    const text = raw.replace(TTL_PREFIX, "").trim();
    if (!text) continue;
    const key = normLesson(text);
    const at = seen.get(key);
    if (at !== undefined && at < 0) continue; // repeated within this very call
    if (at !== undefined) { // a repeat only refreshes the date (and a ttl, if the repeat carries one); the original text stays
      const p = parseLessonLine(lines[at])!;
      lines[at] = lessonLine({ ...p, date: today(), ttl: ttl ?? p.ttl });
      touched = true;
    } else {
      seen.set(key, -1 - fresh.length);
      fresh.push(lessonLine({ text, source, date: today(), ttl }));
    }
  }
  if (touched) writeFileAtomic(f, lines.join("\n"));
  if (fresh.length) appendFileSync(f, fresh.join("\n") + "\n");
  archiveExpiredLessons(f, source);
  archiveAgentMemory(f, source);
}

/** Moves lessons whose ttl ran out to the archive, verbatim (the ttl tag included): archived, never deleted. */
export function archiveExpiredLessons(f: string, source: string, now = today()): string[] {
  const lines = readFileSync(f, "utf8").split("\n");
  const moved = new Set<number>();
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p && lessonExpired(p, now)) moved.add(i); });
  if (!moved.size) return [];
  const written = writeArchive(f, lines.filter((_, i) => moved.has(i)), `${source}, expired ttl`);
  writeFileAtomic(f, lines.filter((_, i) => !moved.has(i)).join("\n"));
  return written;
}

export type ConsolidationCluster = { remove: string[]; replacement?: string };
export type ConsolidationReport = { ok: boolean; errors: string[]; removed: string[]; added: string[]; before: number; after: number };
/** evolve-style consolidation, previewable. Each cluster names lessons (their text, any case/punctuation) to replace by one
 *  synthesized lesson. Invariant: a cluster is never deleted without a synthesized replacement; an unknown lesson or an empty
 *  replacement aborts the whole plan. Removed lessons go to the archive verbatim. With `dryRun` nothing on disk changes. */
export function consolidateMemory(f: string, clusters: ConsolidationCluster[], source: string, opts: { dryRun?: boolean } = {}): ConsolidationReport {
  const text = readFileSync(f, "utf8");
  const lines = text.split("\n");
  const idx = new Map<string, number>();
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p) idx.set(normLesson(p.text), i); });
  const errors: string[] = [];
  const moved = new Set<number>();
  const added: string[] = [];
  clusters.forEach((c, n) => {
    const rep = (c.replacement ?? "").trim();
    if (!c.remove?.length) { errors.push(`cluster ${n}: nothing to remove`); return; }
    if (!rep) { errors.push(`cluster ${n}: would delete ${c.remove.length} lesson(s) without a synthesized replacement`); return; }
    for (const t of c.remove) {
      const i = idx.get(normLesson(t));
      if (i === undefined) errors.push(`cluster ${n}: no such lesson: ${t.slice(0, 60)}`);
      else moved.add(i);
    }
    added.push(rep);
  });
  const removed = [...moved].sort((a, b) => a - b).map((i) => lines[i]);
  const report: ConsolidationReport = { ok: !errors.length, errors, removed, added: added.map((a) => lessonLine({ text: a, source, date: today() })), before: text.length, after: text.length };
  if (errors.length) { report.removed = []; report.added = []; return report; }
  const kept = lines.filter((_, i) => !moved.has(i));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  const out = kept.join("\n") + "\n" + report.added.join("\n") + (report.added.length ? "\n" : "");
  report.after = out.length;
  if (opts.dryRun) return report;
  writeArchive(f, removed, `${source}, consolidated`);
  writeFileAtomic(f, out);
  return report;
}

/** An agent's memory.md reaches its prompt through readTail(…, 8000) in runner.ts, so a longer file loses its oldest
 *  lessons without a trace. It used to be trimmed by hand on every evolve run: lead and rust-maintainer grew by 30–70 KB
 *  a day (T-10957, T-11568, T-11791). Over AGENT_MEMORY_BUDGET characters — the unit the 8000-character prompt tail
 *  counts in; bytes would archive a CJK file at a third of the room the prompt has (a 7500-byte Chinese memory is only
 *  ~2500 characters, so the agent would see 2500 of its 8000) — the oldest "- " entries move verbatim to
 *  memory-archive-<date>[-n].md next to it until the file is back under AGENT_MEMORY_KEEP; headings and any other lines
 *  stay. A lesson is a "- " line ending in the " _(source, date)_" tag remember() adds: a hand-curated "- " rule (an
 *  architect's consolidated standing rules, usually at the top and so the oldest) is not one, so it is not the first
 *  thing to go. Archive files hold < 150 lines each, like the hand-made ones. */
export const AGENT_MEMORY_BUDGET = 7500;
export const AGENT_MEMORY_KEEP = 6000;
const ARCHIVE_LINES = 140;
const isLesson = (line: string) => line.startsWith("- ") && /_\([^()]*\)_\s*$/.test(line);

/** Appends lines verbatim to memory-archive-<date>[-n].md next to `f` (< ~150 lines per file); returns the files written. */
function writeArchive(f: string, old: string[], source: string): string[] {
  const written: string[] = [];
  const day = today();
  let n = 0;
  for (let k = 0; k < old.length; k += ARCHIVE_LINES) {
    let out: string;
    do out = join(dirname(f), `memory-archive-${day}${n++ ? `-${n}` : ""}.md`);
    while (existsSync(out) && readFileSync(out, "utf8").split("\n").length + Math.min(ARCHIVE_LINES, old.length - k) > ARCHIVE_LINES + 10);
    const chunk = old.slice(k, k + ARCHIVE_LINES).join("\n") + "\n";
    if (existsSync(out)) appendFileSync(out, chunk);
    else writeFileAtomic(out, `# archived memory (oldest entries, moved verbatim; ${source}, ${day})\n\n${chunk}`);
    written.push(out);
  }
  return written;
}

export function archiveAgentMemory(f: string, source: string): string[] {
  const text = readFileSync(f, "utf8");
  if (text.length <= AGENT_MEMORY_BUDGET) return [];
  const lines = text.split("\n");
  const moved = new Set<number>();
  let size = text.length;
  for (let i = 0; i < lines.length && size > AGENT_MEMORY_KEEP; i++) {
    if (!isLesson(lines[i])) continue;
    moved.add(i);
    size -= lines[i].length + 1;
  }
  if (!moved.size) return [];
  const written = writeArchive(f, lines.filter((_, i) => moved.has(i)), source);
  writeFileAtomic(f, lines.filter((_, i) => !moved.has(i)).join("\n"));
  return written;
}

export const readIf = (p: string, tail = 12000) => (existsSync(p) ? readFileSync(p, "utf8").slice(-tail) : "");

/** The last `tail` characters of a file, for a prompt. A cut start is announced: the opening of a file is usually where
 *  its standing rules sit, and dropping it silently leaves the reader with no idea there is more to read. */
export function readTail(p: string, tail = 12000): string {
  if (!existsSync(p)) return "";
  const s = readFileSync(p, "utf8");
  if (s.length <= tail) return s;
  return `[… the first ${s.length - tail} of ${s.length} characters are cut; read ${p} for them]\n${s.slice(-tail)}`;
}

/** The memory files every prompt is built around: the owner's profile, current focus and the principles the judge decides
 *  by (sessions.ts tells the learner to record per-category rules there "so the judge can decide them next time"). */
export const MEMORY_KEEP = ["focus.md", "owner.md", "principles.md"];
/** memory/ for every task and judge prompt. Kept files go last, in MEMORY_KEEP order, so principles.md is the last one cut.
 *  At 12000 characters the window held focus.md (9.4k) and owner.md whole and only the first ~1000 characters of
 *  principles.md (15.9k): the judge decided with almost none of the owner's principles (T-16282, 2026-12-20).
 *  work-style.md is where the owner's standing instructions from chat go; it sorts last by name, so it is the next file kept
 *  whole. At 16000 most of it was cut, and a machine whose Claude does not load rules.md broke rules nobody had shown it:
 *  12 of 47 NSH PRs from that machine named no model in their commits, 1 of 41 from one that loads it (T-17529, 2026-12-28). */
export const MEMORY_BUDGET = 28000;
/** Memory files that only the judge needs: execution prompts skip them and point at the file instead. */
export const JUDGE_ONLY_MEMORY = new Set(["judge.md"]);
/** Remove judge-calibration sections from a memory file before it reaches an execution prompt. */
export function stripJudgeSections(text: string): string {
  const JUDGE_SECTION = /judge\s*(calibration|rules)|per-category judge|判官校准|判官规则/i;
  const out: string[] = [];
  let skip = false, omitted = false;
  for (const line of text.split("\n")) {
    const h = line.match(/^#{1,2}\s+(.+)/);
    if (h) {
      if (/^##\s+/.test(line) && JUDGE_SECTION.test(h[1] ?? "")) {
        skip = true;
        if (!omitted) { out.push("[judge calibration sections omitted; read memory/principles.md if needed]"); omitted = true; }
        continue;
      }
      skip = false;
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
/** memory/ for every task and judge prompt. `forJudge` includes judge.md and the judge sections of principles.md;
 *  execution prompts skip judge.md (named as not inlined) and strip its sections from principles.md. */
export const readMemory = (loaded = "", opts?: { forJudge?: boolean }) => {
  const forJudge = opts?.forJudge === true;
  return readAll(P("memory"), MEMORY_BUDGET, loaded ? [] : MEMORY_KEEP, loaded, forJudge ? {} : {
    skip: JUDGE_ONLY_MEMORY,
    transform: (name, text) => name === "principles.md" ? stripJudgeSections(text) : text,
  });
};

/** policies/ for every task and judge prompt. autonomy.md holds the must-ask list and the hard limits, and it sorts first by
 *  name, so once the folder outgrew the old 12000-character window it was the file cut away whole (15.5k on 2026-12-20,
 *  T-16282): keep it. Every policy is in force for every task, so the budget only guards against a runaway file: raised
 *  just past the folder's size it was outgrown again within days (22.5k on 2026-12-28, 27.8k on 2026-12-31), and each time
 *  whole rules were missing from every prompt. */
export const POLICY_KEEP = ["autonomy.md"];
export const POLICY_BUDGET = 40000;
export const readPolicies = (loaded = "") => readAll(P("policies"), POLICY_BUDGET, POLICY_KEEP, loaded);

/** Append-only logs (merged by line union across hosts) and archives of superseded entries: never inlined into a prompt
 *  or rules.md, only named, so they do not crowd out the files in force. */
export const MEMORY_LOGS = new Set(["lessons.md", "judge-feedback.md"]);
export const isMemoryArchive = (name: string) => /archive/i.test(name);

/** Every .md of a folder, joined, last `tail` characters. The files that fall into the cut part are named, so a folder
 *  that outgrows its budget does not lose whole files (the alphabetically first ones) without a trace. Files named in
 *  `keep` go last, in that order, so the cut takes the other files first instead of whichever sort first by name.
 *  Logs and archives are skipped (named only). A kept file that is cut loses its end, not its start: principles.md opens
 *  with its standing rules, and a tail cut had left every prompt with only its closing statistics (T-12079).
 *  `loaded` is text the reader already has (rules.md, see loadedRules in rules.ts): a file found whole in it is named
 *  instead of repeated, except the kept ones. */
export function readAll(dir: string, tail = 12000, keep: string[] = [], loaded = "",
  opts: { skip?: Set<string>; transform?: (name: string, text: string) => string } = {}): string {
  const rank = (name: string) => keep.indexOf(name); // -1 for the rest: they stay first, in name order
  const skipped: string[] = [];
  const extraSkipped: string[] = [];
  const known: string[] = [];
  const cache = new Map<string, string>();
  const files = list(dir).filter((p) => {
    const name = basename(p);
    if (opts.skip?.has(name)) { extraSkipped.push(name); return false; }
    if (!keep.includes(name) && (MEMORY_LOGS.has(name) || isMemoryArchive(name))) { skipped.push(name); return false; }
    if (loaded && !keep.includes(name)) {
      const text = readFileSync(p, "utf8");
      if (loaded.includes(text.trim())) { known.push(name); return false; }
      cache.set(p, text);
    }
    return true;
  });
  const parts = files.map((p) => {
    const name = basename(p);
    const raw = (cache.get(p) ?? readFileSync(p, "utf8")).trim();
    const text = opts.transform ? opts.transform(name, raw) : raw;
    return { name, text: `### ${name}\n${text}` };
  }).sort((a, b) => rank(a.name) - rank(b.name));
  const skippedAll = [...skipped, ...extraSkipped];
  const skipLabel = !extraSkipped.length ? "logs and archives" : skipped.length ? "logs, archives and judge-only files" : "judge-only files";
  const skipNote = (skippedAll.length ? `[not inlined (${skipLabel}): ${skippedAll.join(", ")}; read them in ${dir}]\n` : "")
    + (known.length ? `[in force, already in your user instructions (~/.claude/CLAUDE.md imports rules.md, where each starts with its path in brackets): ${known.join(", ")}; if you do not see them there, read them in ${dir} before you start]\n` : "");
  const joined = parts.map((x) => x.text).join("\n\n");
  if (joined.length <= tail) return skipNote + joined;
  const cut = joined.length - tail;
  const gone: string[] = [];
  let partly = "";
  let shown = "";
  let at = 0;
  for (const x of parts) {
    const end = at + x.text.length;
    if (end <= cut) gone.push(x.name);
    else if (at < cut) {
      partly = x.name;
      const room = end - cut;
      if (keep.includes(x.name)) {
        const more = `\n[… the rest of ${x.name} is cut; read ${join(dir, x.name)}]`;
        const head = x.text.slice(0, Math.max(0, room - more.length));
        shown = head.slice(0, Math.max(head.lastIndexOf("\n"), 0)) + more; // end on a whole line
      } else shown = x.text.slice(-room);
      shown += joined.slice(end, end + 2) + joined.slice(end + 2);
    }
    at = end + 2; // the blank line between two files
  }
  if (!partly) shown = joined.slice(-tail);
  const note = `[… cut to the last ${tail} of ${joined.length} characters; not shown: ${gone.join(", ") || "none"}${partly ? `; partly shown: ${partly}` : ""}; read them in ${dir}]`;
  return `${skipNote}${note}\n${shown}`;
}

/** The hub's daily journal files; agents may leave other notes in journal/ that sort after them by name. */
export const JOURNAL_DAY = /^\d{4}-\d{2}-\d{2}\.md$/;
/** Scheduler bookkeeping, about a third of the journal's lines and nothing an agent can act on: tasks parked, planned,
 *  requeued or handed between machines, routines queued or skipped, usage limits, daemon restarts, chat reconnects (a wait
 *  of 600 s is a rejected token, which someone must fix). Matched by wording, not by emoji alone: ↩️ also marks a card the judge sent back or an agent withdrew, ↻ a rerun with the owner's follow-up. */
const JOURNAL_NOISE = new RegExp("^- [\\d:]+ `[^`]*` (?:" + [
  "🅿️ \\S+ parked until", "🧭 \\S+ planned:", "♻️ (?:requeued|dropped the stale claim)", "💾 ",
  "↩️ (?:took back|收回|dropped the queued copy|删除 \\S+ 的排队副本|\\S+?[:：] ?(?:dropped this run|本次运行的结果不采用))",
  "⏰ (?:routine `[^`]*`(?: skipped:| →|: \\S+ supersedes)|\\S+ (?:wait over|等待结束))",
  "↻ \\S+ requeued \\(", "⏸ \\d", "🔄 daemon self-update", "🟢 daemon started", "\\S+ hit usage limit", "⚠️ (?:Discord|Slack) connection .*reconnecting in (?!600s)",
].join("|") + ")", "u");
export const recentJournal = (days = 2, tail = 3500) =>
  list(P("journal"), JOURNAL_DAY).slice(-days).map((p) => {
    const text = readFileSync(p, "utf8").split("\n").filter((l) => !JOURNAL_NOISE.test(l)).join("\n");
    if (text.length <= tail) return text;
    const end = text.slice(-tail);
    return end.slice(end.indexOf("\n") + 1) || end; // start on a whole line
  }).join("\n");

/** Compact per-task journal for a prompt: at most `days` days and `tail` chars, preferring lines about this task
 *  (repo / id / parent) plus the newest lines, followed by one pointer to the full journal folder. */
export function taskJournal(meta: Record<string, string>, days = 1, tail = 1500): string {
  const lines: string[] = [];
  for (const p of list(P("journal"), JOURNAL_DAY).slice(-days))
    for (const l of readFileSync(p, "utf8").split("\n")) if (l.trim() && !JOURNAL_NOISE.test(l)) lines.push(l);
  const keys = [meta.repo, meta.id, meta.parent].filter((k): k is string => !!k && k.length > 1);
  const chosen = new Set<number>();
  let used = 0;
  const pick = (i: number) => {
    if (chosen.has(i)) return;
    const cost = lines[i]!.length + 1;
    if (used + cost > tail) return;
    chosen.add(i); used += cost;
  };
  for (let i = 0; i < lines.length; i++) if (keys.some((k) => lines[i]!.includes(k))) pick(i);
  for (let i = lines.length - 1; i >= 0; i--) pick(i);
  const text = [...chosen].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
  return [text, `Full journal: ${P("journal")}`].filter(Boolean).join("\n");
}

const metaCache = new Map<string, { stamp: string; meta: Record<string, string> }>();
/** Front-matter of a decision file, cached by (mtimeMs, size): precedents() only needs the headers. */
function metaCached(p: string): Record<string, string> {
  let stamp = "-";
  try { const st = statSync(p); stamp = `${st.mtimeMs}:${st.size}`; } catch { return {}; }
  const hit = metaCache.get(p);
  if (hit?.stamp === stamp) return hit.meta;
  const meta = readDoc(p).meta;
  metaCache.set(p, { stamp, meta });
  return meta;
}
export function precedents(n = 30): string {
  // the latest answers, not the last file names: by name every P-… batch and D-C… card sorts after every D-0… card
  const at = (m: Record<string, string>) => m.answered ?? m.created ?? "";
  return list(P("decisions", "closed")).map((p) => metaCached(p))
    .filter((m) => !m.superseded_by && m.answered_by !== "system")
    .sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0)).slice(-n)
    .map((meta) => `- ${meta.id} [${meta.agent}] Q: ${meta.question}\n  → **${meta.answer}** (by ${meta.answered_by})`).join("\n");
}

/** The GitHub login `templates/config.toml` ships with. It is a real account, so signing "@your-github" pings a stranger
 *  on every comment an instance posts before its owner edits [owner] github. */
const TEMPLATE_GITHUB = "your-github";

export function signature(agent: string, host: string, cfg: Cfg) {
  const gh = (cfg.owner?.github ?? "").trim().replace(/^@/, "");
  const who = gh && gh !== TEMPLATE_GITHUB ? `@${gh}` : "its owner"; // no login → no mention at all
  return `🤖 [Noop](https://github.com/jinzhongjia/noop) (${agent}) · AI agent acting for ${who}`;
}

export function agentName(agent: string): string {
  const p = P("agents", agent, "profile.md");
  const m = existsSync(p) ? readFileSync(p, "utf8").match(/^Name:\s*(.+)$/m) : null;
  return m ? m[1].trim() : agent;
}

/** A prompt as a child's stdin, through a private file rather than a pipe. Bun writes a `Blob` stdin from the event
 *  loop, so a daemon busy in synchronous work (a sync scan of the data folder) leaves the pipe empty, and Claude's
 *  `-p` gives up after 3s without stdin ("Input must be provided ..."). A file is readable at once. Bun opens it during
 *  `spawn`, so call `done()` right after spawning: the child keeps its descriptor, the path disappears. */
export function promptStdin(text: string): { stdin: ReturnType<typeof Bun.file>; done: () => void } {
  const dir = join(HOME_DIR, "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `prompt-${crypto.randomUUID()}.txt`);
  writeFileSync(file, text, { mode: 0o600 });
  return { stdin: Bun.file(file), done: () => { try { rmSync(file, { force: true }); } catch {} } };
}
