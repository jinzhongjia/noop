// Task capabilities, agent CLI constants, host tags and fleet heartbeats (split out of core.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as sync from "./sync";
import { type ModelOption, loadModelCatalog } from "./models";
import { simulatorFault, simulatorFaultSince } from "./simulator";
import { COMPILED } from "./self";
import { DEFAULT_REPO, REV, VERSION } from "./version";
import { OFFLINE_AFTER_MINUTES } from "../cloud/src/budget";
import { hardware, type Hardware } from "./hardware";
import { type Cfg, CODE, HOME_DIR, P, L, hostName, loadConfig, now } from "./config";
import { asText, list, nextId, writeDoc } from "./docs";
import { writeFileAtomic } from "./integrity";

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
  /** Its model, processor and kind of case (hardware.ts); older heartbeats omit it. */ hw?: Hardware;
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
  writeFileAtomic(f, JSON.stringify({ host, caps: hostCaps(cfg), paused: pausedTags(), paused_since: pausedSince(), seen: new Date(Date.now() + sync.clockSkewMs()).toISOString().replace(/\.\d+Z$/, "Z"), busy, version: "1", worker_disabled: workerDisabled(cfg) || undefined, stats, ...runningRev(), release: runningRelease(), lan: lanAddress(), hw: hardware(), activity: agentActivity.size ? Object.fromEntries(agentActivity) : undefined, accounts, models } satisfies HostBeat, null, 2));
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

const AWAY_DAYS = 14;
/** Worker machines that are offline now but were seen in the last two weeks: a laptop asleep, a PC switched off. Later
 *  than that a machine counts as given up. */
export const awayHosts = (online: Set<string>, hosts = knownHosts(), now = Date.now()): HostBeat[] =>
  hosts.filter((h) => !h.worker_disabled && !online.has(h.host) && now - Date.parse(h.seen) < AWAY_DAYS * 86_400_000);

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
