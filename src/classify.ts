// Account gateway detection and CLI failure classification (split out of accounts.ts).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AccountKind = { cli: string; auth?: "oauth" | "api" };
export type AccountRef = Pick<AccountKind, "cli" | "auth">;

const userHome = () => process.env.HOME || homedir();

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

export function usesGateway(a: Pick<AccountKind, "cli">): boolean {
  // Antigravity's own Gemini API-key mode: `modelProvider` in its settings, a key from GEMINI_API_KEY
  if (a.cli === "agy") { try { return !!JSON.parse(readFileSync(join(userHome(), ".gemini", "antigravity-cli", "settings.json"), "utf8"))?.modelProvider; } catch { return false; } }
  if (a.cli !== "claude" && a.cli !== "codex") return false;
  if (a.cli === "claude") return !!gatewayAuth(join(userHome(), ".claude"));
  if (a.cli === "codex") return !!codexGatewayAuth(join(userHome(), ".codex"));
  return false;
}


export function accountGateway(a: AccountRef): boolean {
  return a.auth ? a.auth === "api" : usesGateway(a);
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
export const ACCOUNT_WIDE_QUOTA = /credit|billing|payment|\b402\b|out of credits|workspace|provider\.(?:go-limit|go-access|budget-limit|free-limit|chatgpt-limit|chatgpt-workspace-limit)|GoUsageLimitError|FreeUsageLimitError|OpenCode Go\b.*usage limit/i;
export const CORE_QUOTA_WINDOWS = new Set(["five_hour", "weekly", "monthly", "primary", "secondary"]);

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
export function classifyFor(account: AccountRef, output: string): Failure {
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
