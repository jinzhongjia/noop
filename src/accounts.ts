// One account per CLI: the CLI's own login on this machine, plus remote-assisted login via Slack/Discord and the app.
// Accounts are per machine (credentials never enter the shared data repo):
//   ~/.noop/accounts/state.json      → cooldowns, auth status, pending logins
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync, rmSync, statSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Cfg, AGENT_CLIS, L, P, allowedClis, cliName, commitPush, executionClis, executionModel, failoverAllowed, hm, hostAllowsCli, hostName, journal, refreshHeartbeat, setBeatAccounts, which, HOME_DIR } from "./core";
import { notify } from "./notify";
import { serverNow } from "./sync";
import { writeFileAtomic } from "./integrity";
import { cliCommand, startModel } from "./runner";
import { spawnBounded } from "./spawn";

const HOME = join(HOME_DIR, "accounts");
const STATE = join(HOME, "state.json");

export type Account = { cli: string; name: string; dir: string; default?: boolean; auth?: "oauth" | "api" };
export type QuotaWindow = {
  id: string;
  label: string;
  used_pct: number; // 0..100 integer
  reset_at?: string; // ISO-8601
  window_mins?: number;
};
export type AccountQuota = {
  source: "stream" | "api" | "cli";
  updated_at: string;
  plan?: string;
  windows: QuotaWindow[];
  credits?: string;
  status?: "ok" | "warning" | "exhausted";
  error?: string;
};
export type QuotaBackoff = { strikes: number; until?: string };
type ModelCooldown = { cooldown_until?: string; last_error?: string };
type LoginState = { id: string; url: string; code?: string; needs_code: boolean; started: number };
type AState = {
  cooldown_until?: string;
  models?: Record<string, ModelCooldown>;
  quota?: AccountQuota;
  quota_backoff?: QuotaBackoff;
  needs_login?: boolean; last_error?: string; login_id?: string; token?: string;
  /** The live assisted login while pending (url may still be empty until the CLI prints it). */
  login?: LoginState;
  /** Why the last login attempt could not start or did not finish, kept briefly for the app. */
  login_error?: string; login_error_at?: number;
  /** When the cooldown was last set, on the server's clock. */ limited_at?: string;
  cred?: number; told?: string; login_fails?: number; login_tried?: number;
};
type State = { accounts: Record<string, AState>; seq: number; alerted?: Record<string, string>; login_seq?: Record<string, number> };

const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { accounts: {}, seq: 0 });
const save = (s: State) => {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { chmodSync(HOME, 0o700); } catch {}
  writeFileAtomic(STATE, JSON.stringify(s, null, 2), { mode: 0o600 });
  try { chmodSync(STATE, 0o600); } catch {}
};
const key = (a: Account) => `${a.cli}-${a.name}`;
const userHome = () => process.env.HOME || homedir();

/** One read-change-write of accounts/state.json at a time across processes (daemon, CLI login helpers). */
export function updateState<T>(fn: (s: State) => T): T {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const lock = join(HOME, "state.lock");
  let denied = 0;
  for (;;) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM" && process.platform === "win32") {
        denied ||= Date.now();
        if (Date.now() - denied > 2000) throw e;
        Bun.sleepSync(5);
        continue;
      }
      if (code !== "EEXIST") throw e;
      denied = 0;
      try { if (Math.abs(Date.now() - statSync(lock).mtimeMs) > 5000) rmSync(lock, { force: true }); } catch {}
      Bun.sleepSync(5);
    }
  }
  try { const s = load(), out = fn(s); save(s); return out; } finally { rmSync(lock, { force: true }); }
}

/** Model the CLI is actually configured to run: an explicit model, else the CLI's own config default. */
export function resolvedModel(cfg: Cfg, cli: string, model?: string): string {
  const chosen = (model ?? executionModel(cfg, cli)).trim();
  if (chosen) return chosen;
  try { return startModel(cli, cliCommand(cli, cfg, false, [], { model: "" })) ?? ""; } catch { return ""; }
}

/** The single account a CLI on this machine has: its own login. */
export function defaultAccount(cli: string): Account {
  const base: Account = { cli, name: "default", dir: "", default: true };
  return { ...base, auth: usesGateway(base) ? "api" : "oauth" };
}
/** Accounts this machine may use for a CLI: [] when the owner switched that CLI off here (`fleet.host_clis`). */
export function accounts(cfg: Cfg, cli: string): Account[] {
  return hostAllowsCli(cfg, cli) ? [defaultAccount(cli)] : [];
}

/** Claude API credentials from this machine's ~/.claude/settings.json (the CLI's own config; Noop just uses it). */
export function claudeApiEnv(dir = join(userHome(), ".claude")): Record<string, string> {
  try {
    const env = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))?.env ?? {};
    return Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]
      .map((key) => [key, env[key]])
      .filter(([, value]) => typeof value === "string" && value.length));
  } catch { return {}; }
}

/** The subscription token this machine's assisted `claude setup-token` login saved. */
export function claudeOAuthToken(a: Account): string | undefined {
  return load().accounts[key(a)]?.token;
}

/** Claude Code can authenticate through an API gateway instead of an Anthropic OAuth login: the `env` block of
 *  settings.json (or the inherited environment) sets ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN. `claude
 *  setup-token` only performs the OAuth dance and cannot finish there, so an auth-shaped failure must not park
 *  the account behind a login link that can never complete. Returns what makes the account gateway-backed. */
export function gatewayAuth(dir: string, env: Record<string, string | undefined> = process.env): string | null {
  let fileEnv: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))?.env;
    if (parsed && typeof parsed === "object") fileEnv = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {}
  const merged = { ...fileEnv, ...env };
  if (merged.ANTHROPIC_AUTH_TOKEN) return "auth-token";
  if (merged.ANTHROPIC_API_KEY) return "api-key";
  const base = merged.ANTHROPIC_BASE_URL;
  return base && !/^https?:\/\/api\.anthropic\.com(\/|$)/.test(base) ? "base-url" : null;
}

/** Codex can authenticate through a gateway too: `model_provider` in ~/.codex/config.toml names an entry of
 *  `[model_providers.*]` that carries a bearer token / env key / non-OpenAI base URL. `codex login --device-auth`
 *  only performs the ChatGPT OAuth dance and exits immediately against such a config, so it can never renew the
 *  key. Returns what makes the account gateway-backed. */
export function codexGatewayAuth(dir: string): string | null {
  let conf: { model_provider?: string; model_providers?: Record<string, Record<string, unknown>> };
  try { conf = Bun.TOML.parse(readFileSync(join(dir, "config.toml"), "utf8")) as typeof conf; } catch { return null; }
  const id = conf.model_provider;
  if (!id || id === "openai") return null;
  const p = conf.model_providers?.[id];
  if (!p) return null;
  if (p.experimental_bearer_token || p.env_key) return "api-key";
  const base = typeof p.base_url === "string" ? p.base_url : "";
  return base && !/^https?:\/\/api\.openai\.com(\/|$)/.test(base) ? "base-url" : null;
}

export function usesGateway(a: Pick<Account, "cli">): boolean {
  // Antigravity's own Gemini API-key mode: `modelProvider` in its settings, a key from GEMINI_API_KEY
  if (a.cli === "agy") { try { return !!JSON.parse(readFileSync(join(userHome(), ".gemini", "antigravity-cli", "settings.json"), "utf8"))?.modelProvider; } catch { return false; } }
  if (a.cli !== "claude" && a.cli !== "codex") return false;
  if (a.cli === "claude") return !!gatewayAuth(join(userHome(), ".claude"));
  if (a.cli === "codex") return !!codexGatewayAuth(join(userHome(), ".codex"));
  return false;
}

/** OpenCode v2 keeps its logins in its SQLite database (`credential` rows), not in a file: when one was last written,
 *  and the providers signed in (`integration_id`; `mcp_*` rows are MCP sign-ins). Never reads `value`, the secret. */
/** Whether this account signs in through an API key/gateway rather than an OAuth login. */
export function accountGateway(a: Pick<Account, "cli" | "auth">): boolean {
  return a.auth ? a.auth === "api" : usesGateway(a);
}
export function opencodeCredentials(db = join(process.env.XDG_DATA_HOME || join(userHome(), ".local", "share"), "opencode", "opencode.db")): { stamp: number; providers: string[] } {
  if (!existsSync(db)) return { stamp: 0, providers: [] };
  let d: Database | undefined;
  try {
    d = new Database(db, { readonly: true });
    const rows = d.query("SELECT integration_id AS id, active, time_updated AS at FROM credential").all() as { id: string | null; active: number | null; at: number }[];
    const providers = [...new Set(rows.filter((r) => r.active && r.id && !r.id.startsWith("mcp_")).map((r) => r.id!))].sort();
    return { stamp: Math.max(0, ...rows.map((r) => r.at)), providers };
  } catch { return { stamp: 0, providers: [] }; } finally { d?.close(); }
}

/** When the CLI's login was last written: a new login changes it. */
function credStamp(a: Account): number {
  const data = process.env.XDG_DATA_HOME || join(userHome(), ".local", "share");
  if (a.cli === "opencode") return opencodeCredentials(join(data, "opencode", "opencode.db")).stamp;
  if (a.cli === "devin") { try { return statSync(join(data, "devin", "credentials.toml")).mtimeMs; } catch { return 0; } }
  // Antigravity CLI keeps its Google login in the macOS Keychain
  if (a.cli === "agy") return process.platform === "darwin" ? keychainStamp("gemini", "antigravity") : 0;
  const dir = join(userHome(), a.cli === "claude" ? ".claude" : ".codex");
  const f = join(dir, a.cli === "claude" ? ".credentials.json" : "auth.json");
  try { return statSync(f).mtimeMs; } catch {}
  // On macOS Claude Code keeps its default login in the Keychain, not .credentials.json: without this the stamp is
  // always 0, a stale needs_login never clears after the owner logs in again, and the fleet stays paused for good.
  if (a.cli === "claude" && process.platform === "darwin") return keychainStamp("Claude Code-credentials");
  return 0;
}

/** Modification time of a macOS Keychain generic password (no secret is read), 0 if missing. */
function keychainStamp(service: string, account?: string): number {
  try {
    const r = Bun.spawnSync(["security", "find-generic-password", "-s", service, ...(account ? ["-a", account] : [])], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 ? parseKeychainMdat(r.stdout.toString()) : 0;
  } catch { return 0; }
}

/** `"mdat"<timedate>=0x… "20261126020914Z\000"` → epoch ms, 0 if absent. */
export function parseKeychainMdat(out: string): number {
  const m = out.match(/"mdat"<timedate>=\S*\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
}

export function usable(a: Account, model?: string): boolean {
  const all = load();
  const s = all.accounts[key(a)] ?? {};
  if (s.cooldown_until && !s.needs_login && s.last_error && /API Error: 50[234]\b/.test(s.last_error) && classify(s.last_error) === null) {
    // Older versions treated the gateway's vague retry hint as exhausted credits.
    all.accounts[key(a)] = { ...s, cooldown_until: undefined, told: undefined };
    save(all);
    return true;
  }
  if ((s.needs_login || s.cooldown_until || s.models) && s.cred !== undefined && credStamp(a) > s.cred) {
    // the owner logged in again (maybe another account): try it right away instead of waiting out the old limit
    all.accounts[key(a)] = { ...s, needs_login: false, cooldown_until: undefined, models: undefined, cred: undefined, told: undefined };
    save(all);
    return true;
  }
  if (s.needs_login) return false;
  if (s.cooldown_until && Date.parse(s.cooldown_until) >= Date.now()) return false;
  const m = model?.trim();
  if (m) {
    const mc = s.models?.[m]?.cooldown_until;
    if (mc && Date.parse(mc) >= Date.now()) return false;
  }
  return true;
}

/** The command that signs a CLI in on a machine, for notices. */
export const loginHint = (cli: string) => LOGIN_HINTS[cli] ?? `${cli} login`;
const LOGIN_HINTS: Record<string, string> = { claude: "claude /login", codex: "codex login", opencode: "opencode auth login", devin: "devin auth login", agy: "agy login" };

/** Pick an available (cli, account) honoring preference order. */
export function pickAccount(cfg: Cfg, clis: string[], modelOrMeta?: string | Record<string, string>): Account | null {
  for (const cli of clis) {
    const raw = typeof modelOrMeta === "string" ? modelOrMeta : executionModel(cfg, cli, modelOrMeta);
    const model = resolvedModel(cfg, cli, raw);
    for (const a of accounts(cfg, cli)) if (usable(a, model)) return a;
  }
  return null;
}

/** Where a CLI's work goes when all its accounts are spent, in order: the other agent CLIs in their default order. */
const OTHER_CLI: Record<string, string[]> = Object.fromEntries(AGENT_CLIS.map((c) => [c, AGENT_CLIS.filter((o) => o !== c)]));

/** After `failed` hit a quota/login wall (or nothing in `wanted` is usable when failed is null):
 *  another usable account of the same CLI first, else the other CLI when `crossOk` allows it. `exclude` skips
 *  accounts this run already tried, so a CLI that dies before answering cannot bounce the run back to itself. */
export function failoverAccount(cfg: Cfg, failed: Account | null, wanted: string[], installed: (cli: string) => boolean = (c) => hostAllowsCli(cfg, c) && which(c), crossOk: (cli: string) => boolean = () => true, exclude: (a: Account) => boolean = () => false, meta?: Record<string, string>): Account | null {
  const same = failed ? [failed.cli] : wanted;
  const first = same.filter(installed);
  for (const cli of first) {
    const model = resolvedModel(cfg, cli, executionModel(cfg, cli, meta));
    for (const a of accounts(cfg, cli)) if (usable(a, model) && !(failed && key(a) === key(failed)) && !exclude(a)) return a;
  }
  const execOrder = executionClis(cfg);
  const others = [...new Set([
    ...wanted.filter((c) => c && !first.includes(c) && installed(c) && crossOk(c)),
    ...execOrder.filter((c) => c && !first.includes(c) && installed(c) && crossOk(c)),
  ])];
  for (const cli of others) {
    const model = resolvedModel(cfg, cli, executionModel(cfg, cli, meta));
    for (const a of accounts(cfg, cli)) if (usable(a, model) && !exclude(a)) return a;
  }
  return null;
}

/** The account a task would start on here right now: a usable account of one of its own CLIs, else the failover
 *  its member policy allows. The picker asks this before claiming and processTask starts on it, so both follow one
 *  rule. Before they shared it the picker only checked that the CLI was installed: a Claude-only task with every
 *  Claude account cooling, on a host whose Codex was usable, was claimed, found unrunnable and put back on every
 *  tick — T-J0506 went inbox ↔ active over 4,100 times in an evening, ~95% of the Durable Object's rows written. */
export function taskAccount(cfg: Cfg, meta: Record<string, string>, installed: (cli: string) => boolean = (c) => hostAllowsCli(cfg, c) && which(c)): Account | null {
  const wanted = allowedClis(meta, cfg);
  return pickAccount(cfg, wanted.filter(installed), meta) ?? failoverAccount(cfg, null, wanted, installed, failoverAllowed(meta, cfg), undefined, meta);
}

/** Runs `attempt` on the CLI's usable accounts in order, the first configured one when none is usable. An attempt that
 *  hit a quota or login wall parks that account (as a task's would) and the next one is tried; any other miss stops,
 *  since another account would fail the same way. Used by one-shot calls (the judge) that have no task to requeue. */
export async function onAccounts<T>(cfg: Cfg, cli: string, attempt: (a: Account) => Promise<{ result: T | null; output: string }>, opts?: { onlyUsable?: boolean; model?: string }): Promise<T | null> {
  const list = accounts(cfg, cli);
  const model = resolvedModel(cfg, cli, opts?.model);
  const tries = list.filter((a) => usable(a, model));
  if (opts?.onlyUsable && !tries.length) return null;
  for (const a of tries.length ? tries : list.slice(0, 1)) {
    const { result, output } = await attempt(a);
    if (result !== null) return result;
    const kind = classifyFor(a, output);
    if (!kind) break;
    await reportFailure(a, kind, output, cfg, { model: model || undefined });
  }
  return null;
}

export function accountEnv(a: Account): Record<string, string> {
  const env: Record<string, string> = {};
  const gateway = accountGateway(a);
  // setup-token is this machine's own Claude login done through Noop; a gateway/API-key machine uses its own config.
  if (a.cli === "claude" && !gateway) {
    const tok = claudeOAuthToken(a);
    if (tok) env.CLAUDE_CODE_OAUTH_TOKEN = tok;
  }
  // Antigravity's ACP server ignores --settings and starts with the sign-in it saved last, so run it with the machine's
  // own mode when that is the Google login. API-key mode uses the machine's own settings/env.
  if (a.cli === "agy" && !gateway) env.NOOP_AGY_AUTH = "oauth-personal";
  return env;
}

// ------------------------------------------------------------------ failure classification
// "try again at/in <time>" is a quota reset hint. A vague "try again in a moment" is what a gateway 5xx says
// ("a server-side issue, usually temporary"): counting it as quota put the account on a one-hour cooldown
// and moved all its work to the other CLI over a blip.
const QUOTA = /usage limit|rate[ -]?limit|limit reached|quota|credit balance is too low|no credits remaining|insufficient credits|purchase more credits|out of credits|\b402\b|add credits to continue|payment is past due|too many requests|\b429\b|overloaded|resource_exhausted|model_capacity_exhausted|capacity exhausted|\bat capacity\b|(?:api error[:\s]+|http[:\s]+|status[:\s=]+|code[:\s=]+)529\b|\b529\s+(?:overloaded|service|error)|\[api_error_status=(?:402|429|529)\]|\[claude_error=(?:rate_limit|billing_error)\]|provider\.(?:go-limit|go-access|free-limit|budget-limit|model-budget-limit|rate-limit|quota|chatgpt-limit|chatgpt-workspace-limit)|GoUsageLimitError|FreeUsageLimitError|BudgetLimitError|billing[_ ]error|billing[_ ]hard[_ ]limit(?:_reached)?|spend(?:ing)? limit|exceeded your (?:current )?(?:usage|quota|limit)|out of acus?|acu limit|用量已达上限|额度已用完|额度不足|余额不足|配额(?:已用完|不足|超限)|请求过于频繁|触发限流|hit your .*limit|try again (at|in)(?! (?:a|a few|some) (?:moments?|bit|while|seconds?|minutes?)\b)/i;
// "Please log in to use Devin" is Devin's not-signed-in error; "API key not valid" a rejected Gemini key (Antigravity).
// "login reached its time limit" is Claude Code's wording for a subscription login that expired and cannot be renewed.
// Unrecognised, it is not an auth failure: the account is never parked and chat never fails over to the next account.
const AUTH = /not logged in|please run \/login|invalid api key|authentication[_ ]error|authentication_failed|\[api_error_status=401\]|\[claude_error=authentication_failed\]|\bUNAUTHENTICATED\b|\b401\b|oauth (token|session) (has )?expired|login reached its time limit|login required|unauthorized|codex login|opencode auth login|devin auth login|agy login|provider\.auth(?:entication|orization)?\b|no valid authentication found|please sign in|please log in|api key not valid|API_KEY_INVALID|matches no signed-in account/i;

const TRANSIENT_OVERLOAD = /overloaded(?:_error)?|MODEL_CAPACITY_EXHAUSTED|capacity exhausted|\bat capacity\b|(?:api error[:\s]+|http[:\s]+|status[:\s=]+|code[:\s=]+)529\b|\b529\s+(?:overloaded|service|error)|\[api_error_status=529\]/i;
const GENUINE_QUOTA_OR_BILLING = /usage limit|rate[ -]?limit|limit reached|quota|credit|billing|payment|\b402\b|spend(?:ing)? limit|hit your .*limit|用量已达上限|额度|余额不足|配额|out of acus?|acu limit|\[claude_error=(?:rate_limit|billing_error)\]/i;
const ACCOUNT_WIDE_QUOTA = /credit|billing|payment|\b402\b|out of credits|workspace|provider\.(?:go-limit|go-access|budget-limit|free-limit|chatgpt-limit|chatgpt-workspace-limit)|GoUsageLimitError|FreeUsageLimitError|OpenCode Go\b.*usage limit/i;
const CORE_QUOTA_WINDOWS = new Set(["five_hour", "weekly", "monthly", "primary", "secondary"]);

/** Transient upstream overload (529 / overloaded / capacity exhausted) with no explicit reset or quota/billing error. */
export function isTransientOverload(output: string): boolean {
  const tail = output.slice(-4000);
  if (!TRANSIENT_OVERLOAD.test(tail)) return false;
  if (statedReset(tail) !== null) return false;
  if (GENUINE_QUOTA_OR_BILLING.test(tail)) return false;
  return true;
}

export type Failure = "quota" | "auth" | null;

/** The model API's edge refusing this machine's egress IP: a VPN, proxy or hosting network, or an unsupported
 *  region. It is not an account problem — "signing in again won't change this" — so it must never park the
 *  account behind a login link, and the medic cannot repair it either: only the owner's network can. */
const NETWORK = /blocked before it reached [^.\n]*API|the reply came from a network proxy, not Anthropic|network this request came from isn't allowed|supported-countries|not currently available in your location|a web page, not an API reply[^\n]*?(?:Unable to load site|using a VPN)|Unable to load site[^\n]*?using a VPN/i;

export function networkBlocked(output: string): boolean {
  return NETWORK.test(output.slice(-4000));
}

/** A CLI that could not start or reach its own backend (bad model config, TLS/DNS/connection failure): its login may
 *  be fine, so it must not park the account, but another CLI on the same host may still work. */
const CLI_UNAVAILABLE = /failed to construct executor|plan model not specified|agent executor error|TLS handshake timeout|Can't reach the API server|workspace routing discovery (?:failed|timed out)/i;
export function cliUnavailable(output: string): boolean {
  return CLI_UNAVAILABLE.test(output.slice(-4000));
}

export function classify(output: string): Failure {
  const tail = output.slice(-4000);
  if (NETWORK.test(tail)) return null; // the same network carries every account: no login, cooldown or failover helps
  if (AUTH.test(tail)) return "auth";
  if (QUOTA.test(tail)) return "quota";
  return null;
}

/** A gateway 403 (forbidden / no available accounts / model not granted) is account-specific: cool this account and
 *  fail over instead of failing the run on every CLI behind the same gateway. */
const GATEWAY_403 = /(?:API Error[:\s]+|HTTP|status(?:\s*code)?[:\s=]+|\[api_error_status=)?\s*403\b|\b403\s+Forbidden\b|\bForbidden\b[^\n]*(?:gateway|account|model|token|permission)/i;
export function classifyFor(account: Pick<Account, "cli" | "auth">, output: string): Failure {
  const kind = classify(output);
  if (kind) return kind;
  const tail = output.slice(-4000);
  if (networkBlocked(tail)) return null;
  if (accountGateway(account) && GATEWAY_403.test(tail)) return "auth";
  return null;
}

/** Try to read the reset time from messages like "resets at 3pm", "resets 7:20pm", "try again in 2h 13m". */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export function resetTime(output: string, now = new Date()): Date {
  return statedReset(output, now) ?? new Date(now.getTime() + 60 * 60_000);
}

/** The reset time the message itself names; null when it names none (the caller then guesses 1h). */
export function statedReset(output: string, now = new Date()): Date | null {
  // only the end of a run is its failure message: earlier log lines ("passed in 812ms") are not reset hints
  const text = output.slice(-4000);
  // Explicit ISO-8601 reset timestamps (OpenCode Go `resetsAt`, Claude `rate_limit_event`, etc.)
  const iso = text.match(/(?:resets?(?:At)?|again\s+at)[\s:=("']*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (iso) {
    const ms = Date.parse(iso[1]!);
    if (Number.isFinite(ms) && ms > now.getTime()) return new Date(ms + 60_000);
  }
  // Claude names its zone: "resets 7:20pm (Asia/Singapore)". Read the clock in that zone, not this machine's,
  // so a host on another zone does not park the account hours too long or too short.
  const zone = text.match(/\(([A-Za-z]+\/[A-Za-z_+\-\/]+)\)/)?.[1];
  let shift = 0, wall = now;
  if (zone) try { wall = new Date(now.toLocaleString("en-US", { timeZone: zone })); wall.setMilliseconds(now.getMilliseconds()); shift = now.getTime() - wall.getTime(); } catch { wall = now; }
  const back = (d: Date) => new Date(d.getTime() + shift);
  // A weekly limit names a date: "resets Dec 1, 4pm (Asia/Singapore)". Without this the account got a 1h cooldown
  // and every hour another run was spent finding out the subscription was still out.
  // Codex names the date and year on this machine's clock: "try again at Dec 10th, 2026 3:38 PM". Unparsed, a Codex
  // out for two days was retried, and the owner told it was "back in an hour", after every task.
  const day = text.match(/(?:resets?|again\s+at)\s+(?:on\s+)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  const mon = day ? MONTHS.indexOf(day[1].toLowerCase()) : -1;
  if (day && mon >= 0) {
    const h = day[6] ? +day[4] % 12 + (day[6].toLowerCase() === "pm" ? 12 : 0) : +day[4];
    const d = new Date(wall); d.setFullYear(day[3] ? +day[3] : wall.getFullYear(), mon, +day[2]); d.setHours(h, +(day[5] ?? 0) + 2, 0, 0);
    if (!day[3] && d.getTime() < wall.getTime() - 86_400_000) d.setFullYear(d.getFullYear() + 1);
    if (d > wall) return back(d);
  }
  // The API gateway's daily budget: "今日 Claude 模型的用量已达上限 $600（分组 vip），明天 0 点恢复". Unparsed it fell to a 1h
  // cooldown, so every machine spent another run on a key that stays refused until midnight (T-13928).
  const cn = text.match(/(今天|明天)\s*(\d{1,2})\s*[点時时](?:\s*(\d{1,2})\s*分)?\s*恢复/);
  if (cn) {
    const d = new Date(now); d.setHours(+cn[2], +(cn[3] ?? 0) + 2, 0, 0);
    if (cn[1] === "明天") d.setDate(d.getDate() + 1);
    if (d > now) return d;
  }
  // Claude's 5-hour limit says "resets 7:20pm (Asia/Singapore)" with no "at": unparsed it fell to a 1h cooldown,
  // so Settings showed "back at 16:35" for a subscription that stayed out until 19:20 (T-14132). Without am/pm
  // the hour must carry minutes ("resets 19:20"), so a bare number elsewhere is not read as a time.
  const at = text.match(/(?:resets?|again)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
    ?? text.match(/(?:resets?|again)\s+at\s+(\d{1,2})(?::(\d{2}))?()/i)
    ?? text.match(/(?:resets?|again)\s+(\d{1,2}):(\d{2})()/i);
  if (at) {
    const h = at[3] ? +at[1] % 12 + (at[3].toLowerCase() === "pm" ? 12 : 0) : +at[1];
    const d = new Date(wall); d.setHours(h, +(at[2] ?? 0) + 2, 0, 0);
    // a time just gone (a late report, clock skew) is now, not tomorrow
    if (d < wall) d.setTime(wall.getTime() - d.getTime() < 30 * 60_000 ? wall.getTime() + 2 * 60_000 : d.getTime() + 86_400_000);
    return back(d);
  }
  const m = text.match(/\bin\s+(?=\d)(?:(\d+)\s*h(?:ours?)?(?![a-z]))?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?(?![a-z]))?/i);
  if (m && (m[1] || m[2])) return new Date(now.getTime() + ((+m[1] || 0) * 60 + (+m[2] || 0) + 2) * 60_000);
  return null;
}

/** Keep concurrent failures in the same cooldown episode so they share one notification; a later failure that
 *  names a reset well past the current one (the first only got the 1h guess) moves the cooldown to it. */
export function quotaCooldownUntil(current: string | undefined, output: string): string {
  const now = new Date();
  if (!current || Date.parse(current) <= now.getTime()) return resetTime(output, now).toISOString();
  const stated = statedReset(output, now);
  return stated && stated.getTime() - Date.parse(current) > 5 * 60_000 ? stated.toISOString() : current;
}

export async function reportFailure(a: Account, kind: Failure, output: string, cfg: Cfg, opts?: { model?: string; resetsAt?: string }) {
  if (!kind) return;
  const { st, gateway } = updateState((s) => {
  const st = (s.accounts[key(a)] ??= {});
  const host = hostName(cfg);
  const model = opts?.model?.trim() || "";
  st.last_error = output.slice(-300);
  st.cred = credStamp(a);
  const gateway = kind === "auth" && accountGateway(a);
  if (kind === "quota") {
    st.limited_at = serverNow().toISOString();
    const explicitReset = opts?.resetsAt && Date.parse(opts.resetsAt) > Date.now()
      ? new Date(Date.parse(opts.resetsAt) + 60_000).toISOString()
      : undefined;
    if (isTransientOverload(output)) {
      const until = new Date(Date.now() + 3 * 60_000).toISOString();
      if (model) (st.models ??= {})[model] = { cooldown_until: until, last_error: output.slice(-300) };
      else st.cooldown_until = until;
      journal(host, `${key(a)}${model ? `/${model}` : ""} overloaded → brief cooldown 3m until ${hm(until)}`);
    } else if ((a.cli === "agy" || a.cli === "opencode") && model && !ACCOUNT_WIDE_QUOTA.test(output.slice(-4000))) {
      const until = explicitReset ?? quotaCooldownUntil(st.models?.[model]?.cooldown_until, output);
      (st.models ??= {})[model] = { cooldown_until: until, last_error: output.slice(-300) };
      journal(host, `${key(a)}/${model} hit usage limit → model cooldown until ${hm(until)}`);
    } else {
      st.cooldown_until = explicitReset ?? quotaCooldownUntil(st.cooldown_until, output);
      journal(host, `${key(a)} hit usage limit → cooldown until ${hm(st.cooldown_until)}`);
      if (st.told !== st.cooldown_until) {
        st.told = st.cooldown_until;
        const same = accounts(cfg, a.cli).filter((other) => key(other) !== key(a) && usable(other)).map((other) => `${other.cli}/${other.name}`);
        const others = [...same, ...executionClis(cfg).filter((c: string) => c !== a.cli && which(c) && accounts(cfg, c).some((other) => usable(other, executionModel(cfg, c))))];
        const until = new Date(st.cooldown_until), loc = L("en-US", "zh-CN");
        // Include the date when the cooldown ends on a different day.
        const day = until.toDateString() === new Date().toDateString() ? "" : `${until.toLocaleDateString(loc, { month: "short", day: "numeric" })} `;
        const at = day + until.toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" });
        void notify([L(`${cliName(a.cli)} (${host}) is out of quota. This account is on cooldown until ${at}.`, `${cliName(a.cli)}（${host}）额度用完了。此账号冷却至 ${at}。`),
          others.length
            ? L(`This machine can use ${others.join(", ")} where the member's CLI settings allow it.`, `本机的其他可用选项为 ${others.join("、")}，任务仍按角色配置分配。`)
            : L("No other configured account is available on this machine.", "本机配置的其他账号当前均不可用。"),
          L(`To recover now: run ${loginHint(a.cli)} on this machine to switch account; it is picked up automatically.`, `想马上恢复：在这台机器上运行 ${loginHint(a.cli)} 换个账号，登录后会自动接着用，不用等。`)].join("\n"),
          cfg, { kind: "notice" });
      }
    }
  } else if (gateway) {
    // Gateway/API-key auth has no OAuth login to refresh. Retrying `claude setup-token` / `codex login --device-auth`
    // against a gateway 401s or exits at once, which used to mail a dead login link every 30 minutes while parking
    // the account forever (L-0288…L-0310 for claude, L-0019…L-0073 for a codex gateway).
    st.needs_login = false;
    st.cooldown_until = new Date(Date.now() + 60 * 60_000).toISOString();
    st.limited_at = serverNow().toISOString();
    const day = new Date().toISOString().slice(0, 10);
    if (st.told !== `gateway:${day}`) {
      st.told = `gateway:${day}`;
      journal(host, `${key(a)} gateway auth failed → cooldown 1h (no OAuth login for gateway accounts)`);
      const alertCli = executionClis(cfg).find((c) => c !== a.cli && which(c)) ?? OTHER_CLI[a.cli]?.find((c) => which(c)) ?? OTHER_CLI[a.cli]?.[0] ?? AGENT_CLIS.find((c) => c !== a.cli)!;
      const other = cliName(alertCli);
      const where = a.cli === "claude" ? "~/.claude/settings.json (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN)"
        : a.cli === "codex" ? "~/.codex/config.toml ([model_providers.*]: experimental_bearer_token / env_key / base_url)"
        : a.cli === "agy" ? "GEMINI_API_KEY (modelProvider in ~/.gemini/antigravity-cli/settings.json)" : `${a.cli}'s own settings`;
      void notify([L(`${cliName(a.cli)} (${host}) authenticates through an API gateway and the gateway rejected the token. Tasks go to ${other} for now. No login link will be sent: replace the token in ${where}.`,
        `${cliName(a.cli)}（${host}）使用 API 网关鉴权，网关拒绝了令牌，任务暂时交给 ${other}。这里不适用 OAuth 登录，不会再发登录链接；请更换 ${where} 里的令牌。`)].join("\n"), cfg, { kind: "notice" });
    }
  } else {
    if (!st.needs_login) {
      st.login_tried = undefined;
      st.login_fails = undefined;
      // Once per episode: with every account parked, onAccounts still retries the first one on each router and judge
      // call, so journaling every refusal wrote this line ~1,400 times in a 25-hour outage and crowded every other
      // event out of the recent-journal block in agent prompts. Login attempts and their failures are journaled apart.
      journal(host, `🔑 ${key(a)} needs login`);
    }
    st.needs_login = true;
  }
  return { st, gateway };
  });
  if (kind === "auth" && !gateway && loginRetryDue(st)) await startLogin(a, cfg);
  await alertIfAllExhausted(cfg);
}

/** The model API refused this machine's network. Retrying is worth it (a proxy picks a different exit next
 *  time) but nothing on this machine can fix it, so tell the owner at most once every 6 hours instead of
 *  waking the medic on every run. */
export async function reportNetworkBlock(cfg: Cfg, host: string) {
  const changed = updateState((s) => {
    const last = s.alerted?.network ? Date.parse(s.alerted.network) : 0;
    if (Date.now() - last < 6 * 3600_000) return false;
    (s.alerted ??= {}).network = new Date().toISOString();
    return true;
  });
  if (!changed) return;
  journal(host, `🌐 the model API refused this machine's network (VPN / proxy / unsupported region); runs keep retrying`);
  await notify(L(`${host} cannot reach the model API: it refuses this machine's network (a VPN, proxy, or an unsupported region). Signing in again does not help — check the VPN or proxy on that machine and pick an exit in a supported country.`,
    `${host} 连不上模型 API：对方拒绝了这台机器的网络（VPN、代理或不支持的地区）。重新登录没用——请检查那台机器上的 VPN/代理，换一个受支持地区的节点。`), cfg, { kind: "notice" });
}

async function alertIfAllExhausted(cfg: Cfg) {
  const clis: string[] = executionClis(cfg);
  const installed = clis.filter((c) => hostAllowsCli(cfg, c) && which(c));
  if (pickAccount(cfg, installed)) return;
  // no allowed CLI is the owner's own pause, not an outage to report
  const on = installed.flatMap((c) => accounts(cfg, c));
  if (!on.length) return;
  const s = load();
  const last = s.alerted?.all ? Date.parse(s.alerted.all) : 0;
  if (Date.now() - last < 3 * 3600_000) return;
  (s.alerted ??= {}).all = new Date().toISOString();
  save(s);
  const lines = on.map((a) => {
    const st = load().accounts[key(a)] ?? {};
    return L(`• ${key(a)}: ${st.needs_login ? "needs login" : st.cooldown_until ? `out of quota, back around ${new Date(st.cooldown_until).toLocaleTimeString()}` : "?"}`, `• ${key(a)}：${st.needs_login ? "需要登录" : st.cooldown_until ? `额度用尽，约 ${new Date(st.cooldown_until).toLocaleTimeString()} 恢复` : "?"}`);
  });
  await notify([L(`All AI accounts on ${hostName(cfg)} are unavailable, the fleet is paused:`, `${hostName(cfg)} 上所有 AI 账户都不可用，fleet 暂停中：`), ...lines,
    L(`Options: sign in again from the app (Settings → AI accounts), or run the CLI's login command on this machine.`, `可以：在 App 的「设置 → AI 账号」里重新登录，或在这台机器上运行对应 CLI 的登录命令。`)].join("\n"), cfg);
}

// ------------------------------------------------------------------ remote-assisted login
type Pending = { id: string; account: string; proc: ReturnType<typeof Bun.spawn>; started: number };
const pending = new Map<string, Pending>();
const cancelled = new Set<string>();
/** Push this machine's heartbeat with its changed account/login state right away (owner-visible, budget: one per change). */
async function pushLoginChange(cfg: Cfg, msg: string) {
  try { refreshHeartbeat(cfg); } catch {}
  await commitPush(msg, { force: true }).catch(() => {});
}
function setLoginError(cfg: Cfg, a: Account, text: string, journalLine: string) {
  const k = key(a), s = load(), prev = s.accounts[k] ?? {};
  s.accounts[k] = { ...prev, login: undefined, login_id: undefined, login_error: text, login_error_at: Date.now() };
  save(s);
  journal(hostName(cfg), journalLine);
  void pushLoginChange(cfg, `[${hostName(cfg)}] ${k} login error`);
}

/** OpenCode sign-in methods that finish without a browser on this machine: a device code entered on any device.
 *  Browser and PKCE methods redirect to localhost here, and key methods would need the secret sent over chat. */
const OPENCODE_DEVICE_METHODS = ["device", "chatgpt-headless"];

type OpencodeIntegration = { id: string; methods: { type: string; id?: string }[] };
/** Which OpenCode integration to sign in again, and with which device-code method. With a configured model it is that
 *  model's: its provider's integration (`opencode-go` models sign in through the `opencode` integration), and none when
 *  that one has no device code, since another provider's login would not fix the failing runs. Without one, the first
 *  integration that already holds a login (`credential` rows) and offers a device code. */
export function opencodeLoginTarget(integrations: OpencodeIntegration[], signedIn: string[], model = "", providers: { id: string; integrationID?: string }[] = []): [string, string] | null {
  const device = (id: string) => integrations.find((i) => i.id === id)?.methods.find((m) => m.type === "oauth" && OPENCODE_DEVICE_METHODS.includes(m.id ?? ""));
  const provider = model.includes("/") ? model.split("/")[0]! : "";
  if (provider) {
    const id = providers.find((p) => p.id === provider)?.integrationID || provider;
    const m = device(id);
    return m ? [id, m.id!] : null;
  }
  for (const id of signedIn) { const m = device(id); if (m) return [id, m.id!]; }
  return null;
}

/** A list from OpenCode's background service (`opencode api <operation>`), without blocking the daemon. A service that
 *  just started answers with an empty list while its catalogue loads, so an empty answer is asked again. */
async function opencodeList(operation: string): Promise<any[]> {
  for (let i = 0; i < 3; i++) {
    try {
      const p = await spawnBounded(["opencode", "api", operation], { timeoutMs: 60_000 });
      const list = p.code === 0 && !p.timedOut ? JSON.parse(p.out).data ?? [] : [];
      if (Array.isArray(list) && list.length) return list;
    } catch {}
    await Bun.sleep(3000);
  }
  return [];
}

async function loginCommand(a: Account, cfg?: Cfg): Promise<{ cmd: string[]; needsCode: boolean } | null> {
  // codex prints a device code: the owner enters it on any device and the CLI finishes by itself
  if (a.cli === "codex") return { cmd: ["codex", "login", "--device-auth"], needsCode: false };
  // claude setup-token prints an OAuth URL, waits for the pasted code, then prints a long-lived token
  if (a.cli === "claude") return { cmd: ["claude", "setup-token"], needsCode: true };
  // agy prints a Google sign-in URL and reads the authorization code (or the callback URL) from stdin
  if (a.cli === "agy") return { cmd: ["agy", "login", "--no-browser"], needsCode: true };
  // devin prints a sign-in URL and reads the code from the page in its TUI
  if (a.cli === "devin") return { cmd: ["devin", "auth", "login", "--force-manual-token-flow"], needsCode: true };
  if (a.cli === "opencode") {
    const model = cfg ? resolvedModel(cfg, "opencode", executionModel(cfg, "opencode")) : "";
    const [integrations, providers] = await Promise.all([opencodeList("integration.list"), model.includes("/") ? opencodeList("provider.list") : []]);
    const t = opencodeLoginTarget(integrations, opencodeCredentials().providers, model, providers);
    return t ? { cmd: ["opencode", "auth", "login", t[0], "--method", t[1]], needsCode: false } : null;
  }
  return null;
}

/** How to run a login command so it can print its link without a monitor.
 * - codex `login --device-auth` prints plain text: run it as is. Wrapping it in BSD `script` on macOS broke it,
 *   because Bun's stdin pipe is a socket and `script` exits 1 with "tcgetattr/ioctl: Operation not supported on socket".
 * - claude `setup-token` and devin `auth login` are TUIs that need a terminal: give them a real pseudo-terminal
 *   (Bun's `terminal` spawn option) on macOS, `script` on Linux, the bare command elsewhere. */
export function loginSpawn(cli: string, cmd: string[], platform: string = process.platform, hasScript = which("script")): { argv: string[]; pty: boolean } {
  // codex, opencode and agy print plain text and read a code from stdin; devin, like claude, needs a terminal
  // (from a pipe it reads EOF and cancels)
  if (cli === "codex" || cli === "opencode" || cli === "agy") return { argv: cmd, pty: false };
  if (platform === "linux" && hasScript) {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return { argv: ["script", "-qfec", cmd.map(q).join(" "), "/dev/null"], pty: false };
  }
  if (platform === "darwin") return { argv: cmd, pty: true };
  return { argv: cmd, pty: false };
}

export async function loginArgv(a: Account, cfg?: Cfg): Promise<string[]> {
  const lc = await loginCommand(a, cfg);
  return lc ? lc.cmd : [];
}

/** Terminal escapes out of a login command's output. OSC sequences end in BEL or ST (ESC \): devin wraps its link
 *  in an OSC 8 hyperlink ended by ST, which an only-BEL pattern ran past, swallowing the link itself. */
export const stripTerminal = (t: string): string => t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]|\x1b[=>]/g, "");
/** A login command's output so far as plain text: whole escapes stripped, one still open at the end held back. */
export const loginText = (raw: string): string => stripTerminal(raw).replace(/\x1b(?:\][^\x07\x1b]*|\[[0-9;?]*)?$/, "");

const preparing = new Set<string>();
export async function startLogin(a: Account, cfg: Cfg, opts?: { manual?: boolean }) {
  const k = key(a);
  const host = hostName(cfg);
  if (accountGateway(a)) {
    const msg = L(`${cliName(a.cli)} on ${host} signs in through its own API key/gateway config, not an OAuth login`,
      `${host} 上的 ${cliName(a.cli)} 使用自己的 API Key/网关配置登录，不走 OAuth 登录`);
    setLoginError(cfg, a, msg, `🔑 ${k} login refused: gateway/API-key account`);
    return;
  }
  if (!which(a.cli)) {
    const msg = L(`${cliName(a.cli)} is not installed on ${host}`, `${host} 上没有安装 ${cliName(a.cli)}`);
    setLoginError(cfg, a, msg, `🔑 ${k} login refused: CLI not installed`);
    return;
  }
  if ([...pending.values()].some((p) => p.account === k) || preparing.has(k)) return;
  preparing.add(k);
  let lc: Awaited<ReturnType<typeof loginCommand>>;
  try { lc = await loginCommand(a, cfg); } finally { preparing.delete(k); }
  if (!lc) {
    // no device-code sign-in (an opencode provider with keys or a browser redirect only): parked for the machine. Count
    // it as a failed attempt, so the next try waits out the backoff instead of asking OpenCode again on the next tick.
    const st = load();
    const prev = st.accounts[k] ?? {};
    st.accounts[k] = { ...prev, login_tried: Date.now(), login_fails: nextLoginFails(prev.login_fails ?? 0, false),
      login_error: L("No device-code sign-in is available for this CLI", "这个 CLI 没有可用的设备码登录方式"), login_error_at: Date.now() };
    save(st);
    journal(host, `🔑 ${k} login refused: no device-code sign-in method is available`);
    void pushLoginChange(cfg, `[${host}] ${k} login error`);
    return;
  }
  if ([...pending.values()].some((p) => p.account === k)) return;
  const s = load();
  const id = `L-${String(++s.seq).padStart(4, "0")}`;
  const started = Date.now();
  const prevAtStart = s.accounts[k] ?? {};
  s.accounts[k] = { ...prevAtStart, login_id: id,
    login_tried: opts?.manual && !prevAtStart.needs_login ? prevAtStart.login_tried : started,
    login: { id, url: "", needs_code: lc.needsCode, started }, login_error: undefined, login_error_at: undefined };
  save(s);
  const { needsCode } = lc;
  const env: Record<string, string | undefined> = { ...process.env, ...accountEnv(a), BROWSER: "/bin/false", TERM: "xterm-256color", COLUMNS: "500" };
  if (a.cli === "claude") delete env.CLAUDE_CODE_OAUTH_TOKEN;
  const { argv, pty } = loginSpawn(a.cli, lc.cmd);
  const dec = new TextDecoder();
  const proc = pty
    ? Bun.spawn(argv, { env, terminal: { cols: 500, rows: 50, data: (_t, d) => void onData(dec.decode(d, { stream: true })) } })
    : Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  pending.set(id, { id, account: k, proc, started });
  let buf = "", raw = "";
  let sent = false;
  const onData = async (chunk: string) => {
    // strip the whole output so far: an escape split across chunks is only whole here, and one still open at the end
    // waits for the next chunk
    raw += chunk;
    buf = loginText(raw);
    const url = buf.match(/https:\/\/\S+(?=\s)/)?.[0]; // whole: a link split across chunks was sent cut
    const code = buf.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/)?.[1]; // device code (codex)
    if (url && !sent && (needsCode || code || buf.length > 2000 || /enter|code/i.test(buf))) {
      sent = true;
      const st = load();
      const cur = st.accounts[k];
      if (cur?.login?.id === id) { cur.login = { ...cur.login, url, ...(code ? { code } : {}) }; save(st); }
      journal(host, `🔑 ${id} login link sent for ${k}`);
      void pushLoginChange(cfg, `[${host}] ${k} login link ${id}`);
      void notify([
        L(`🔑 *${id}* · the ${a.cli} account "${a.name}" on ${host} needs to log in again`, `🔑 *${id}* · ${host} 上的 ${a.cli} 账户「${a.name}」需要重新登录`),
        L(`1. Open: ${url}`, `1. 打开：${url}`),
        code ? L(`2. Enter the device code: \`${code}\` (takes effect automatically, no reply needed)`, `2. 输入设备码：\`${code}\`（完成后会自动生效，无需回复）`) : L(`2. After logging in, reply with the code the page gives you: \`${id} <code>\``, `2. 登录后把页面给出的授权码回复：\`${id} <code>\``),
      ].join("\n"), cfg).catch((e) => console.error(`login notify: ${e}`));
    }
    const token = buf.match(/\b(sk-ant-oat[\w-]+)/)?.[1];
    if (token) { const st = load(); const prev = st.accounts[k] ?? {}; st.accounts[k] = { ...prev, token, login_error: undefined, login_error_at: undefined }; save(st); }
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const c of stream) await onData(dec.decode(c));
  };
  if (!pty) void Promise.all([pump(proc.stdout as ReadableStream), pump(proc.stderr as ReadableStream)]);
  proc.exited.then(async (code) => {
    const started = pending.get(id)?.started; // this attempt's own start, kept across a mid-flight backoff reset
    pending.delete(id);
    const wasCancelled = cancelled.delete(id);
    const st = load();
    const prev = st.accounts[k] ?? {};
    if (wasCancelled) {
      st.accounts[k] = { ...prev, login_id: undefined, login: undefined, login_error: undefined, login_error_at: undefined };
      save(st);
      journal(host, `🔑 ${id} login canceled for ${k}`);
      await pushLoginChange(cfg, `[${host}] ${k} login canceled ${id}`);
      return;
    }
    const ok = code === 0;
    const failedText = L(`Login did not finish (exit ${code})`, `登录未完成（exit ${code}）`);
    const preserveWorking = !ok && !!opts?.manual && !prev.needs_login;
    let fails = 0;
    if (ok) {
      st.accounts[k] = { ...prev, needs_login: false, cooldown_until: undefined, models: undefined, told: undefined,
        login_id: undefined, login: undefined, login_fails: undefined, login_error: undefined, login_error_at: undefined };
    } else if (preserveWorking) {
      // A manual "Log in again" on a working (or only cooling) account failed: do not park it or arm backoff.
      st.accounts[k] = { ...prev, needs_login: false, cooldown_until: prev.cooldown_until,
        login_id: undefined, login: undefined, login_error: failedText, login_error_at: Date.now() };
    } else {
      fails = nextLoginFails(prev.login_fails ?? 0, false);
      st.accounts[k] = { ...prev, needs_login: true, login_id: undefined, login: undefined, cooldown_until: undefined,
        login_fails: fails || undefined, login_error: failedText, login_error_at: Date.now() };
      // A reportFailure while this login was pending resets login_tried, and startLogin's pending guard then records
      // nothing: a failed attempt must still re-arm the backoff from when it began, or the next retry skips it.
      st.accounts[k].login_tried = started ?? prev.login_tried ?? Date.now();
    }
    save(st);
    if (ok) {
      resetIdentityCache();
      await refreshIdentities(cfg, { force: true }).catch(() => {});
    }
    const next = fails && !preserveWorking ? ` → next try in ${Math.round(loginBackoffMs(fails) / 60_000)}m` : "";
    journal(host, ok ? `${k} logged in (${id})` : `${k} login ${id} failed (exit ${code})${next}`);
    await pushLoginChange(cfg, `[${host}] ${k} login ${ok ? "finished" : "failed"} ${id}`);
    // The owner can act on a sent link or the first silent failure; repeating the same silent failure is noise.
    if (!preserveWorking && (ok || sent || fails === 1))
      await notify(ok ? L(`${k} logged in, the fleet continues`, `${k} 登录成功，fleet 继续运转`) : sent ? L(`${id} login did not finish (exit ${code}), a new link will follow`, `${id} 登录未完成（exit ${code}），稍后会再发新链接`) : L(`${id} login for ${k} exited (code ${code}) without printing a link; retrying with backoff, run \`${loginHint(a.cli)}\` on ${host} to fix it now`, `${id}：${k} 的登录命令没打出链接就退出了（exit ${code}），之后会逐步拉长重试间隔；可在 ${host} 上手动执行 \`${loginHint(a.cli)}\` 立即修复`), cfg);
  });
  setTimeout(() => { if (pending.has(id)) proc.kill(); }, 30 * 60_000); // link expiry
}

export const pendingLoginIds = () => new Set(pending.keys());

/** Type a pasted login code, then press Enter in a separate write. `claude setup-token` (an Ink TUI) reads one
 *  multi-character chunk as a paste and drops the "\r" inside it: the code sat in the field unsubmitted until the
 *  30-minute kill (exit 143), so every code the owner replied with was lost. */
export function typeLoginCode(write: (s: string) => void, code: string, enterDelayMs = 500): void {
  write(code.trim());
  setTimeout(() => write("\r"), enterDelayMs);
}

export function submitLoginCode(id: string, code: string): boolean {
  const p = pending.get(id);
  if (!p) return false;
  if (p.proc.terminal) { const t = p.proc.terminal; typeLoginCode((s) => t.write(s), code); return true; }
  const stdin = p.proc.stdin as import("bun").FileSink;
  typeLoginCode((s) => { stdin.write(s); stdin.flush(); }, code);
  return true;
}

/** fleet/login.json (synced): { "<host>": { "<cli>": { seq, action, id?, code?, at } } }. Only the primary writes it. */
export const LOGIN_FILE = () => P("fleet", "login.json");
export type LoginRequest = { seq: number; action: "start" | "code" | "cancel"; id?: string; code?: string; at: string };

/** Act on one owner login request for a CLI's default account on this machine. */
export async function handleLoginAction(cfg: Cfg, cli: string, action: string, id?: string, code?: string): Promise<void> {
  if (!AGENT_CLIS.includes(cli)) return;
  const a = defaultAccount(cli), k = key(a), host = hostName(cfg);
  if (action === "start") {
    await startLogin(a, cfg, { manual: true });
    return;
  }
  if (action === "code") {
    if (!id || typeof code !== "string") return;
    const p = pending.get(id);
    if (p && p.account === k && submitLoginCode(id, code)) {
      journal(host, `🔑 ${id} login code submitted from the app`);
      // clear the code from the synced file as soon as it is consumed: it must not travel to the cloud again
      try {
        const all = JSON.parse(readFileSync(LOGIN_FILE(), "utf8")) ?? {};
        if (all?.[host]?.[cli]?.code !== undefined) {
          delete all[host][cli].code;
          writeFileAtomic(LOGIN_FILE(), JSON.stringify(all, null, 2));
          await commitPush(`[${host}] login code consumed ${cli}`).catch(() => {});
        }
      } catch {}
    }
    return;
  }
  if (action === "cancel") {
    const ids = id ? [id] : [...pending.values()].filter((p) => p.account === k).map((p) => p.id);
    let n = 0;
    for (const pid of ids) {
      const p = pending.get(pid);
      if (!p || p.account !== k) continue;
      cancelled.add(pid);
      try { p.proc.kill(); } catch {}
      n++;
    }
    journal(host, n ? `🔑 ${cli} login canceled from the app` : `🔑 ${cli} login cancel ignored: nothing pending`);
  }
}

/** Every machine, each tick after its pull: act on its own entry in fleet/login.json once per seq. */
export async function processLoginRequests(cfg: Cfg): Promise<void> {
  const file = LOGIN_FILE();
  if (!existsSync(file)) return;
  let all: Record<string, Record<string, Partial<LoginRequest>>>;
  try { all = JSON.parse(readFileSync(file, "utf8")) ?? {}; } catch { return; }
  const row = all?.[hostName(cfg)];
  if (!row || typeof row !== "object") return;
  for (const [cli, req] of Object.entries(row)) {
    if (!AGENT_CLIS.includes(cli) || !req || typeof req !== "object") continue;
    const seq = Number(req.seq);
    const st = load();
    const handled = st.login_seq ??= {};
    if (!Number.isFinite(seq) || seq <= (handled[cli] ?? 0)) continue;
    const at = Date.parse(String(req.at ?? ""));
    if (!Number.isFinite(at) || Date.now() - at > 30 * 60_000) continue; // stale request: ignore
    handled[cli] = seq;
    save(st);
    const action = String(req.action ?? "");
    if (action !== "start" && action !== "code" && action !== "cancel") continue;
    await handleLoginAction(cfg, cli, action, typeof req.id === "string" ? req.id : undefined, typeof req.code === "string" ? req.code : undefined);
  }
}

/** Consecutive logins that did not finish. Both kinds back off: a command that dies before printing a link
 * (L-0001…L-0019 overnight), and a link that expires unanswered — once the link could be sent, a fresh one every
 * 30 minutes meant two owner notifications per half hour while nobody was at the machine (L-0009…L-0022 overnight). */
export function nextLoginFails(prev: number, ok: boolean): number {
  return ok ? 0 : prev + 1;
}

/** Retry delay after `fails` consecutive logins that did not finish: 30m, 1h, 2h … capped at 12h. */
export function loginBackoffMs(fails: number): number {
  return Math.min(30 * 60_000 * 2 ** Math.max(0, fails - 1), 12 * 3600_000);
}

function loginRetryDue(st: AState): boolean {
  // startLogin persists the attempt before spawning, so the schedule survives daemon restarts.
  return st.login_tried === undefined || Date.now() - st.login_tried >= loginBackoffMs(st.login_fails ?? 0);
}

/** Periodically retry logins for accounts still flagged (e.g. after an expired link). */
export async function retryLogins(cfg: Cfg) {
  const s = load();
  for (const cli of AGENT_CLIS) for (const a of accounts(cfg, cli)) {
    const st = s.accounts[key(a)];
    if (!st?.needs_login || pending.size || !which(cli)) continue;
    if (accountGateway(a)) {
      // A gateway account signs in with its gateway token; setup-token can never finish. Clear a stale flag
      // (left by an older build) and let the next task try instead of sending another dead link.
      const cur = load();
      cur.accounts[key(a)] = { ...st, needs_login: false, told: undefined };
      save(cur);
      journal(hostName(cfg), `${key(a)} is gateway-authenticated; cleared the stale login flag instead of sending an OAuth link`);
      continue;
    }
    if (loginRetryDue(st)) await startLogin(a, cfg);
  }
}

const IDENTITY_TTL_MS = 10 * 60_000;
const cliIdentityCache = new Map<string, { at: number; value?: string }>();
const identityInflight = new Map<string, Promise<void>>();
let identityGen = 0;
/** Forget the cached identity lookups (after a login finished). */
export function resetIdentityCache(): void {
  identityGen++;
  cliIdentityCache.clear();
  identityInflight.clear();
}
function cachedIdentity(cli: string): { fresh: boolean; value?: string } {
  const e = cliIdentityCache.get(cli);
  return e && Date.now() - e.at < IDENTITY_TTL_MS ? { fresh: true, value: e.value } : { fresh: false };
}

/** Devin `auth status` output: `User:\n  Name: …\n  Email: …`; no User ID, token or path ever. */
export function parseDevinAuthStatus(out: string): string | undefined {
  const email = out.match(/^\s*Email:\s*([^\s@]+@[^\s@]+\.[^\s@]+)\s*$/im)?.[1];
  if (email) return email;
  const name = out.match(/^\s*Name:\s*(.+?)\s*$/m)?.[1]?.trim();
  if (!name || /[\\/]/.test(name)) return undefined;
  return name.slice(0, 120);
}
/** Antigravity `login --status`: `Signed in as user@example.com (Google OAuth).` */
export function parseAgyLoginStatus(out: string): string | undefined {
  const m = out.match(/^\s*Signed in as\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?=\s|$|[).,;])/im);
  return m?.[1];
}
/** Claude `auth status` JSON: only the email field, when present. */
export function parseClaudeAuthStatus(out: string): string | undefined {
  try {
    const j = JSON.parse(out) as { email?: unknown };
    return typeof j?.email === "string" && j.email.trim() ? j.email.trim() : undefined;
  } catch { return undefined; }
}

function emailFromJson(value: unknown, trustedKey = false): string | undefined {
  const secretKey = /token|secret|password|passwd|credential|api[_-]?key|private/i;
  const visit = (v: unknown, key: string): string | undefined => {
    if (typeof v === "string") {
      const s = v.trim();
      if (!s || secretKey.test(key)) return undefined;
      if (s.includes("@") && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return s;
      if (trustedKey && /^(user|username|user_name|account|account_name|login)$/i.test(key) && s.length <= 120) return s;
      return undefined;
    }
    if (Array.isArray(v)) for (const x of v) { const r = visit(x, key); if (r) return r; }
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (secretKey.test(k)) continue;
        const r = visit(x, k);
        if (r) return r;
      }
    }
    return undefined;
  };
  return visit(value, "");
}

function hostOf(base: string | undefined): string | undefined {
  if (!base) return undefined;
  try { return new URL(base).host || undefined; } catch { return base; }
}

const devinCredentialsFile = () => join(process.env.XDG_DATA_HOME || join(userHome(), ".local", "share"), "devin", "credentials.toml");
function devinFileIdentity(): string | undefined {
  try { return emailFromJson(Bun.TOML.parse(readFileSync(devinCredentialsFile(), "utf8")), true); } catch { return undefined; }
}
function agyFileIdentity(): string | undefined {
  const home = userHome();
  const dir = join(home, ".gemini", "antigravity-cli");
  const files = [join(dir, "google_accounts.json"), join(dir, "account.json"), join(dir, "settings.json"),
    join(home, ".gemini", "google_accounts.json")];
  try {
    for (const f of readdirSync(dir)) if (/account/i.test(f) && f.endsWith(".json")) files.push(join(dir, f));
  } catch {}
  for (const f of [...new Set(files)]) {
    try {
      const email = emailFromJson(JSON.parse(readFileSync(f, "utf8")));
      if (email) return email;
    } catch {}
  }
  return undefined;
}

const streamText = async (s: unknown): Promise<string> => {
  if (!s) return "";
  if (typeof s === "string") return s;
  try { return await new Response(s as ReadableStream<Uint8Array>).text(); } catch { return ""; }
};
async function probeOutput(spawn: typeof Bun.spawn, argv: string[], env: Record<string, string | undefined>): Promise<string> {
  let proc: ReturnType<typeof Bun.spawn>;
  try { proc = spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env }); } catch { return ""; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = new Promise<string>((resolve) => {
    timer = setTimeout(() => { try { proc.kill(); } catch {} resolve(""); }, 5000);
  });
  try {
    const read = (async () => {
      const [out] = await Promise.all([
        streamText(proc.stdout),
        streamText(proc.stderr),
        Promise.resolve(proc.exited).catch(() => 0),
      ]);
      return out;
    })();
    return await Promise.race([read.catch(() => ""), timed]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function startIdentityProbe(cli: string, probe: () => Promise<string | undefined>): Promise<void> {
  const gen = identityGen;
  let task: Promise<void>;
  task = (async () => {
    let value: string | undefined;
    try { value = await probe(); } catch {}
    if (gen === identityGen) cliIdentityCache.set(cli, { at: Date.now(), value });
  })().finally(() => { if (identityInflight.get(cli) === task) identityInflight.delete(cli); });
  identityInflight.set(cli, task);
  return task;
}
/** Refresh the slow per-CLI identity probes off the heartbeat path (10-minute TTL per CLI, in-flight guarded). */
export async function refreshIdentities(cfg: Cfg, opts: { force?: boolean; spawn?: typeof Bun.spawn; which?: (c: string) => unknown } = {}): Promise<void> {
  void cfg;
  const force = opts.force === true;
  const spawn = opts.spawn ?? Bun.spawn;
  const installed = (c: string) => { try { return !!(opts.which ? opts.which(c) : which(c)); } catch { return false; } };
  const fresh = (cli: string) => !force && !!cliIdentityCache.get(cli) && Date.now() - cliIdentityCache.get(cli)!.at < IDENTITY_TTL_MS;
  const tasks: Promise<void>[] = [];
  const schedule = (cli: string, needed: boolean, probe: () => Promise<string | undefined>) => {
    const inflight = identityInflight.get(cli);
    if (inflight) { tasks.push(inflight); return; }
    if (!needed || fresh(cli)) return;
    tasks.push(startIdentityProbe(cli, probe));
  };
  const claude = defaultAccount("claude");
  const tok = accountGateway(claude) ? undefined : claudeOAuthToken(claude);
  schedule("claude", !!tok && installed("claude"), async () => {
    const out = await probeOutput(spawn, ["claude", "auth", "status"], { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: tok! });
    return parseClaudeAuthStatus(out);
  });
  const devin = devinCredentialsFile();
  schedule("devin", existsSync(devin) && !devinFileIdentity() && installed("devin"), async () => {
    return parseDevinAuthStatus(await probeOutput(spawn, ["devin", "auth", "status"], { ...process.env }));
  });
  const agy = defaultAccount("agy");
  schedule("agy", !accountGateway(agy) && !agyFileIdentity() && installed("agy"), async () => {
    return parseAgyLoginStatus(await probeOutput(spawn, ["agy", "login", "--status"], { ...process.env }));
  });
  await Promise.allSettled(tasks);
}

/** Who an account signs in as, without any secret or blocking process: local files first, cached probes second. */
export function accountIdentity(a: Account): string | undefined {
  const home = userHome();
  if (a.cli === "claude") {
    if (accountGateway(a)) return hostOf(claudeApiEnv().ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL) ?? "api.anthropic.com";
    if (claudeOAuthToken(a)) {
      const c = cachedIdentity("claude");
      return (c.fresh && c.value) || L("Subscription token (signed in through Noop)", "订阅令牌（通过 Noop 登录）");
    }
    try {
      const j = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
      return j?.oauthAccount?.emailAddress || undefined;
    } catch { return undefined; }
  }
  if (a.cli === "codex") {
    const dir = join(home, ".codex");
    if (codexGatewayAuth(dir)) {
      try {
        const conf = Bun.TOML.parse(readFileSync(join(dir, "config.toml"), "utf8")) as { model_provider?: string; model_providers?: Record<string, { base_url?: unknown }> };
        const base = conf.model_provider ? conf.model_providers?.[conf.model_provider]?.base_url : undefined;
        return hostOf(typeof base === "string" ? base : undefined) ?? "api.openai.com";
      } catch { return "api.openai.com"; }
    }
    try {
      const tok = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))?.tokens?.id_token;
      const claims = tok ? JSON.parse(Buffer.from(String(tok).split(".")[1], "base64url").toString()) : null;
      return claims?.email || undefined;
    } catch { return undefined; }
  }
  if (a.cli === "opencode") return opencodeCredentials().providers.join(", ") || undefined; // provider ids, never a secret
  if (a.cli === "devin") {
    const fileId = devinFileIdentity();
    if (fileId) return fileId;
    const c = cachedIdentity("devin");
    return c.fresh ? c.value : undefined;
  }
  if (a.cli === "agy") {
    if (accountGateway(a)) return L("Gemini API key", "Gemini API 密钥");
    const fileId = agyFileIdentity();
    if (fileId) return fileId;
    const c = cachedIdentity("agy");
    return c.fresh ? c.value : undefined;
  }
  return undefined;
}

export function getQuotaBackoff(a: Account): QuotaBackoff {
  return load().accounts[key(a)]?.quota_backoff ?? { strikes: 0 };
}

export function setQuotaBackoff(a: Account, backoff: QuotaBackoff | undefined): void {
  updateState((s) => {
    const st = (s.accounts[key(a)] ??= {});
    st.quota_backoff = backoff && (backoff.strikes > 0 || backoff.until) ? backoff : undefined;
  });
}

function quotaSignature(q?: AccountQuota): string {
  if (!q) return "";
  return JSON.stringify([q.status ?? "", q.plan ?? "", q.credits ?? "", q.error ?? "", q.windows.map((w) => [w.id, w.used_pct, w.reset_at ?? ""])]);
}

function maxIso(a: string | undefined, b: string): string {
  if (!a) return b;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Record passive stream or on-demand API/CLI quota observation without unnecessary disk writes. */
export function recordObservedQuota(a: Account, quota: AccountQuota, opts?: { rejected?: boolean; rejectedResetAt?: string | null; authoritative?: boolean }): void {
  const nowMs = Date.now();
  updateState((s) => {
    const st = (s.accounts[key(a)] ??= {});
    const unchanged = quotaSignature(st.quota) === quotaSignature(quota);
    if (unchanged && !opts?.rejected && !opts?.authoritative) return;
    st.quota = quota;
    let dirty = !unchanged;
    if (opts?.rejected) {
      const resetMs = opts.rejectedResetAt ? Date.parse(opts.rejectedResetAt) : NaN;
      const until = Number.isFinite(resetMs) && resetMs > nowMs
        ? new Date(resetMs + 60_000).toISOString()
        : new Date(nowMs + 60 * 60_000).toISOString();
      st.cooldown_until = maxIso(st.cooldown_until, until);
      st.last_error = "rate_limit_event: rejected";
      dirty = true;
    } else if (a.cli === "claude" || a.cli === "codex" || a.cli === "opencode") {
      const exhaustedResets = quota.windows
        .filter((w) => CORE_QUOTA_WINDOWS.has(w.id) && w.used_pct >= 100 && w.reset_at && Date.parse(w.reset_at) > nowMs)
        .map((w) => Date.parse(w.reset_at!));
      if (exhaustedResets.length) {
        const until = new Date(Math.max(...exhaustedResets) + 60_000).toISOString();
        st.cooldown_until = maxIso(st.cooldown_until, until);
        dirty = true;
      } else if (opts?.authoritative && !quota.error && quota.status !== "exhausted" && st.cooldown_until && !st.needs_login) {
        st.cooldown_until = undefined;
        st.told = undefined;
        dirty = true;
      }
    } else if (a.cli === "agy" && quota.windows.length > 0) {
      if (quota.windows.every((w) => w.used_pct >= 100)) {
        const resets = quota.windows
          .filter((w) => w.reset_at && Date.parse(w.reset_at) > nowMs)
          .map((w) => Date.parse(w.reset_at!));
        if (resets.length) {
          const until = new Date(Math.min(...resets) + 60_000).toISOString();
          st.cooldown_until = maxIso(st.cooldown_until, until);
          dirty = true;
        }
      } else if (opts?.authoritative && !quota.error && quota.status !== "exhausted" && st.cooldown_until && !st.needs_login) {
        st.cooldown_until = undefined;
        st.told = undefined;
        dirty = true;
      }
    }
    void dirty;
  });
}

export function formatQuotaCompact(q?: AccountQuota): string {
  if (!q?.windows?.length) return "";
  const parts = q.windows.slice(0, 3).map((w) => `${w.label} ${Math.max(0, 100 - w.used_pct)}% left`);
  if (q.credits) parts.push(q.credits);
  return q.plan ? `${q.plan} · ${parts.join(" · ")}` : parts.join(" · ");
}

function compactQuota(q?: AccountQuota): AccountQuota | undefined {
  if (!q) return undefined;
  return {
    ...q,
    windows: q.windows.slice(0, 6),
    error: q.windows.length > 0 ? undefined : q.error,
  };
}

function activeCoolingModels(st: AState): { model: string; until: string }[] | undefined {
  const nowMs = Date.now();
  const entries = Object.entries(st.models ?? {})
    .filter(([, v]) => v?.cooldown_until && Date.parse(v.cooldown_until) > nowMs)
    .map(([model, v]) => ({ model, until: v.cooldown_until! }))
    .sort((x, y) => x.until.localeCompare(y.until));
  return entries.length ? entries : undefined;
}

export type AccountInfo = { cli: string; name: string; auth: "oauth" | "api"; enabled: boolean; identity?: string; active?: boolean;
  state: "ok" | "cooldown" | "login" | "off"; until?: string; model?: string; quota?: AccountQuota; cooling_models?: { model: string; until: string }[];
  login?: LoginState; login_error?: string };

/** Structured account states for this machine (its heartbeat → the app): every installed CLI, whether enabled,
 *  who it is signed in as, its state, and a live login if one is running. */
export function accountsInfo(cfg: Cfg): AccountInfo[] {
  const s = load();
  const order = [...executionClis(cfg), ...AGENT_CLIS.filter((c) => !executionClis(cfg).includes(c))];
  return order.filter((c) => which(c)).map((c): AccountInfo => {
    const a = defaultAccount(c);
    const st = s.accounts[key(a)] ?? {};
    const cool = !!st.cooldown_until && Date.parse(st.cooldown_until) > Date.now();
    const enabled = hostAllowsCli(cfg, c);
    const using = enabled ? accounts(cfg, c).find((x) => usable(x, executionModel(cfg, c))) : undefined;
    const recentError = st.login_error && st.login_error_at && Date.now() - st.login_error_at < 10 * 60_000 ? st.login_error : undefined;
    const liveLogin = st.login && pending.has(st.login.id) ? st.login : undefined;
    return { cli: a.cli, name: a.name, auth: a.auth ?? (usesGateway(a) ? "api" : "oauth"), enabled, identity: accountIdentity(a),
      active: !!using && key(using) === key(a), state: st.needs_login ? "login" : cool ? "cooldown" : "ok", until: cool ? st.cooldown_until : undefined,
      quota: compactQuota(st.quota), cooling_models: activeCoolingModels(st), login: liveLogin, ...(recentError ? { login_error: recentError } : {}) };
  });
}

export function accountsStatus(cfg: Cfg): string[] {
  const s = load();
  return AGENT_CLIS.filter((c) => which(c)).map((c) => {
    const a = defaultAccount(c), st = s.accounts[key(a)] ?? {};
    const allowed = hostAllowsCli(cfg, c);
    const state = !allowed ? "off" : st.needs_login ? "needs login" : st.cooldown_until && Date.parse(st.cooldown_until) > Date.now()
      ? `cooldown → ${new Date(st.cooldown_until).toLocaleTimeString()}` : "ok";
    const q = formatQuotaCompact(st.quota);
    const coolModels = state === "ok" ? activeCoolingModels(st)?.map((m) => `${m.model} → ${new Date(m.until).toLocaleTimeString()}`).join(", ") : "";
    return `${key(a).padEnd(20)} ${state}${q ? ` (${q})` : ""}${coolModels ? ` [cooling: ${coolModels}]` : ""}`;
  });
}

setBeatAccounts(accountsInfo);
