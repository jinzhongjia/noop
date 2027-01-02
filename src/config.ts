import "./test-isolation";
// Machine-local paths and configuration loading (split out of core.ts and re-exported there).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { machineName } from "./machine";
import * as sync from "./sync";
import { BUILTIN_ROUTINES } from "./builtin-routines";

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
  if ((local as Cfg).screen?.enabled === false) cfg.screen = { ...cfg.screen, veto: true };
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
