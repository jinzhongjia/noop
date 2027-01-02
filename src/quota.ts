// Remaining-quota observation (passive Claude stream events) and on-demand fetchers (Claude, Codex, Antigravity).
// Zero background timers or polling: external checks run only on explicit owner action (`noop quota` or Settings button).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Account,
  type AccountQuota,
  type QuotaBackoff,
  type QuotaWindow,
  accountEnv,
  accountGateway,
  accounts,
  claudeOAuthToken,
  codexGatewayAuth,
  getQuotaBackoff,
  recordObservedQuota,
  setQuotaBackoff,
} from "./accounts";
import { Database } from "bun:sqlite";
import { AGENT_CLIS, type Cfg, L, stripHubEnv, which as hasBin } from "./core";
import { spawnBounded } from "./spawn";

export { parseAgyTurnError } from "./acp-run";

export type QuotaRefreshResult = {
  cli: string;
  name: string;
  ok: boolean;
  quota?: AccountQuota;
  error?: string;
  backoffUntil?: string;
  skipped?: string;
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const CLAUDE_BACKOFF_STEPS_MS = [5, 15, 30, 60].map((m) => m * 60_000);
const MAX_RETRY_AFTER_MS = 2 * 3600_000;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

function toIsoReset(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    const ms = v > 1e12 ? v : v * 1000;
    return ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return undefined;
}

function windowMeta(rawId: string): { id: string; label: string; window_mins?: number } {
  switch (rawId) {
    case "five_hour":
      return { id: "five_hour", label: "5h", window_mins: 300 };
    case "seven_day":
      return { id: "weekly", label: "7d", window_mins: 10080 };
    case "seven_day_sonnet":
      return { id: "seven_day_sonnet", label: "7d Sonnet", window_mins: 10080 };
    case "seven_day_opus":
      return { id: "seven_day_opus", label: "7d Opus", window_mins: 10080 };
    case "overage":
      return { id: "overage", label: "Overage" };
    default:
      return { id: rawId, label: rawId.replace(/_/g, " ") };
  }
}

function deriveStatus(windows: QuotaWindow[], extraRejected = false, warnHint = false): AccountQuota["status"] {
  if (extraRejected || windows.some((w) => w.used_pct >= 100)) return "exhausted";
  if (warnHint || windows.some((w) => w.used_pct >= 80)) return "warning";
  return "ok";
}

function fractionToPct(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const pct = v <= 1 ? v * 100 : v;
  return Math.round(clamp(pct, 0, 100));
}

function percentToPct(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.round(clamp(v, 0, 100));
}

/** Parse Claude Code's passive `rate_limit_event.rate_limit_info` payload (utilization is a 0..1 fraction). */
export function parseClaudeRateLimitEvent(
  info: unknown,
  now = new Date(),
): { quota: AccountQuota; rejected: boolean; rejectedResetAt: string | null } | null {
  if (!info || typeof info !== "object") return null;
  const d = info as Record<string, any>;
  const statusStr = typeof d.status === "string" ? d.status : "";
  const rejected = statusStr === "rejected";
  const warnHint = statusStr === "allowed_warning";
  const windows: QuotaWindow[] = [];

  const unified = d.unifiedWindows ?? d.unified_windows;
  if (unified && typeof unified === "object") {
    for (const [k, raw] of Object.entries(unified as Record<string, any>)) {
      if (!raw || typeof raw !== "object") continue;
      const pct = fractionToPct(raw.utilization);
      if (pct === null) continue;
      const meta = windowMeta(k);
      const resetAt = toIsoReset(raw.resetsAt ?? raw.resets_at);
      windows.push({ ...meta, used_pct: pct, ...(resetAt ? { reset_at: resetAt } : {}) });
    }
  }

  const topType = typeof d.rateLimitType === "string" ? d.rateLimitType
    : typeof d.rate_limit_type === "string" ? d.rate_limit_type : "";
  const topReset = toIsoReset(d.resetsAt ?? d.resets_at);
  const topPct = fractionToPct(d.utilization);

  if (!windows.length && topPct !== null) {
    const meta = windowMeta(topType || "five_hour");
    windows.push({ ...meta, used_pct: rejected ? 100 : topPct, ...(topReset ? { reset_at: topReset } : {}) });
  }

  if (rejected) {
    const matchId = topType ? windowMeta(topType).id : "";
    const target = (matchId ? windows.find((w) => w.id === matchId) : undefined) ?? windows[0];
    if (target) {
      target.used_pct = 100;
      if (!target.reset_at && topReset) target.reset_at = topReset;
    } else {
      const meta = windowMeta(topType || "five_hour");
      windows.push({ ...meta, used_pct: 100, ...(topReset ? { reset_at: topReset } : {}) });
    }
  }

  if (!windows.length) return null;
  const rejectedResetAt = rejected ? (topReset ?? windows.find((w) => w.used_pct >= 100 && w.reset_at)?.reset_at ?? null) : null;
  return {
    quota: {
      source: "stream",
      updated_at: now.toISOString(),
      windows,
      status: deriveStatus(windows, rejected, warnHint),
    },
    rejected,
    rejectedResetAt,
  };
}

/** Parse Anthropic's `GET /api/oauth/usage` response (utilization is already a 0..100 percentage). */
export function parseClaudeOAuthUsage(body: unknown, now = new Date()): AccountQuota | null {
  if (!body || typeof body !== "object") return null;
  const d = body as Record<string, any>;
  const windows: QuotaWindow[] = [];

  for (const key of ["five_hour", "seven_day", "seven_day_sonnet", "seven_day_opus"]) {
    const w = d[key];
    if (!w || typeof w !== "object") continue;
    const pct = percentToPct(w.utilization);
    if (pct === null) continue;
    const meta = windowMeta(key);
    const resetAt = toIsoReset(w.resets_at ?? w.resetsAt);
    windows.push({ ...meta, used_pct: pct, ...(resetAt ? { reset_at: resetAt } : {}) });
  }

  if (Array.isArray(d.limits)) {
    for (const item of d.limits) {
      if (!item || typeof item !== "object") continue;
      const pct = percentToPct(item.utilization);
      if (pct === null) continue;
      const rawId = String(item.type ?? item.name ?? "").trim();
      if (!rawId) continue;
      const meta = windowMeta(rawId);
      if (windows.some((x) => x.id === meta.id)) continue;
      const resetAt = toIsoReset(item.resets_at ?? item.resetsAt);
      windows.push({ ...meta, used_pct: pct, ...(resetAt ? { reset_at: resetAt } : {}) });
    }
  }

  if (!windows.length) return null;
  return {
    source: "api",
    updated_at: now.toISOString(),
    windows,
    status: deriveStatus(windows),
  };
}

function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | null {
  if (!header?.trim()) return null;
  const raw = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const ts = Date.parse(raw);
  return Number.isFinite(ts) && ts > nowMs ? ts - nowMs : null;
}

/** Paseo-style exponential backoff ([5, 15, 30, 60] min + up to 20% jitter capped at 2 min; decays by 1 on 2xx). */
export function computeQuotaBackoff(
  prev: QuotaBackoff,
  status: number,
  opts?: { retryAfter?: string | null; now?: number; rand?: () => number },
): QuotaBackoff {
  const nowMs = opts?.now ?? Date.now();
  const rand = opts?.rand ?? Math.random;
  if (status >= 200 && status < 300) {
    return { strikes: Math.max(0, (prev.strikes || 0) - 1) };
  }
  if (status === 429) {
    const strikes = (prev.strikes || 0) + 1;
    const base = CLAUDE_BACKOFF_STEPS_MS[Math.min(strikes - 1, CLAUDE_BACKOFF_STEPS_MS.length - 1)]!;
    const jitter = Math.round(rand() * Math.min(base * 0.2, 120_000));
    const retryAfter = parseRetryAfterMs(opts?.retryAfter, nowMs);
    const delay = Math.min(MAX_RETRY_AFTER_MS, Math.max(base + jitter, retryAfter ?? 0));
    return { strikes, until: new Date(nowMs + delay).toISOString() };
  }
  return prev;
}

function parseClaudeCredToken(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
    const oauth = parsed?.claudeAiOauth;
    if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return null;
    if (typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt) && oauth.expiresAt < Date.now()) return null;
    return oauth.accessToken;
  } catch {
    return null;
  }
}

export function readLocalClaudeOAuthToken(a: Account): string | null {
  if (accountGateway(a)) return null;
  const saved = claudeOAuthToken(a);
  if (saved) return saved;
  const credFile = join(homedir(), ".claude", ".credentials.json");
  if (existsSync(credFile)) {
    try {
      const tok = parseClaudeCredToken(readFileSync(credFile, "utf8"));
      if (tok) return tok;
    } catch {}
  }
  if (process.platform === "darwin") {
    try {
      const r = Bun.spawnSync(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"], { stdout: "pipe", stderr: "pipe" });
      if (r.exitCode === 0) return parseClaudeCredToken(r.stdout.toString().trim());
    } catch {}
  }
  return null;
}

export async function fetchClaudeQuota(
  a: Account,
  opts?: { token?: string; fetch?: FetchLike; now?: () => number; rand?: () => number },
): Promise<{ ok: boolean; quota?: AccountQuota; error?: string; backoffUntil?: string }> {
  const nowFn = opts?.now ?? Date.now;
  const nowMs = nowFn();
  const prevBackoff = getQuotaBackoff(a);
  if (prevBackoff.until && Date.parse(prevBackoff.until) > nowMs) {
    return { ok: false, backoffUntil: prevBackoff.until, error: "rate limited (backoff)" };
  }
  const token = opts?.token ?? readLocalClaudeOAuthToken(a);
  if (!token) return { ok: false, error: "no OAuth token" };
  const doFetch = opts?.fetch ?? fetch;
  try {
    const r = await doFetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
        "User-Agent": "noop",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status === 429) {
      const next = computeQuotaBackoff(prevBackoff, 429, { retryAfter: r.headers.get("retry-after"), now: nowMs, rand: opts?.rand });
      setQuotaBackoff(a, next);
      return { ok: false, backoffUntil: next.until, error: "HTTP 429" };
    }
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    const next = computeQuotaBackoff(prevBackoff, r.status, { now: nowMs, rand: opts?.rand });
    setQuotaBackoff(a, next);
    const body = await r.json();
    const quota = parseClaudeOAuthUsage(body, new Date(nowMs));
    return quota ? { ok: true, quota } : { ok: false, error: "unparseable usage response" };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

export function readLocalCodexAuth(a: Account): { accessToken: string; accountId?: string } | null {
  const dir = a.default ? join(homedir(), ".codex") : a.dir;
  if (codexGatewayAuth(dir)) return null;
  const authFile = join(dir, "auth.json");
  if (!existsSync(authFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(authFile, "utf8")) as { tokens?: { access_token?: unknown; account_id?: unknown } };
    const accessToken = typeof parsed?.tokens?.access_token === "string" ? parsed.tokens.access_token : "";
    if (!accessToken) return null;
    const accountId = typeof parsed?.tokens?.account_id === "string" && parsed.tokens.account_id ? parsed.tokens.account_id : undefined;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

function codexWindowLabel(seconds: unknown, fallback: string): string {
  const s = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (!s) return fallback;
  if (s <= 3600) return "1h";
  if (s <= 21600) return "5h";
  if (s <= 86400) return "1d";
  if (s >= 518400) return "7d";
  return `${Math.round(s / 3600)}h`;
}

function formatCredits(balance: unknown): string | undefined {
  if (typeof balance === "number" && Number.isFinite(balance)) return `$${balance.toFixed(2)}`;
  if (typeof balance === "string" && balance.trim()) {
    const n = Number(balance);
    return Number.isFinite(n) ? `$${n.toFixed(2)}` : balance.trim();
  }
  return undefined;
}

/** Parse Codex's `GET https://chatgpt.com/backend-api/wham/usage` response. */
export function parseCodexUsage(body: unknown, now = new Date()): AccountQuota | null {
  if (!body || typeof body !== "object") return null;
  const d = body as Record<string, any>;
  const windows: QuotaWindow[] = [];
  const rl = d.rate_limit;
  if (rl && typeof rl === "object") {
    for (const [key, id] of [["primary_window", "primary"], ["secondary_window", "secondary"]] as const) {
      const w = rl[key];
      if (!w || typeof w !== "object") continue;
      const pct = percentToPct(w.used_percent);
      if (pct === null) continue;
      const secs = typeof w.limit_window_seconds === "number" && Number.isFinite(w.limit_window_seconds) ? w.limit_window_seconds : undefined;
      const resetAt = toIsoReset(w.reset_at ?? w.resetAt);
      windows.push({
        id,
        label: codexWindowLabel(secs, id === "primary" ? "5h" : "7d"),
        used_pct: pct,
        ...(resetAt ? { reset_at: resetAt } : {}),
        ...(secs ? { window_mins: Math.round(secs / 60) } : {}),
      });
    }
  }
  if (Array.isArray(d.additional_rate_limits)) {
    for (const entry of d.additional_rate_limits) {
      if (!entry || typeof entry !== "object") continue;
      const w = entry.rate_limit?.primary_window ?? entry.primary_window;
      if (!w || typeof w !== "object") continue;
      const pct = percentToPct(w.used_percent);
      if (pct === null) continue;
      const name = String(entry.limit_name ?? entry.metered_feature ?? "extra").trim();
      const resetAt = toIsoReset(w.reset_at ?? w.resetAt);
      windows.push({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"), label: name, used_pct: pct, ...(resetAt ? { reset_at: resetAt } : {}) });
    }
  }
  const credits = formatCredits(d.credits?.balance);
  const rawPlan = typeof d.plan_type === "string" ? d.plan_type.trim() : "";
  const plan = rawPlan ? (/^[a-z]/.test(rawPlan) ? rawPlan[0]!.toUpperCase() + rawPlan.slice(1) : rawPlan) : undefined;
  const exhausted = rl?.limit_reached === true;
  if (!windows.length && !credits) return null;
  return {
    source: "api",
    updated_at: now.toISOString(),
    ...(plan ? { plan } : {}),
    windows,
    ...(credits ? { credits } : {}),
    status: deriveStatus(windows, exhausted),
  };
}

export async function fetchCodexQuota(
  a: Account,
  opts?: { auth?: { accessToken: string; accountId?: string }; fetch?: FetchLike; now?: () => number },
): Promise<{ ok: boolean; quota?: AccountQuota; error?: string }> {
  const auth = opts?.auth ?? readLocalCodexAuth(a);
  if (!auth) return { ok: false, error: "no ChatGPT auth" };
  const doFetch = opts?.fetch ?? fetch;
  const nowMs = (opts?.now ?? Date.now)();
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: "application/json",
      "User-Agent": "codex-cli",
    };
    if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;
    const r = await doFetch("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    const body = await r.json();
    const quota = parseCodexUsage(body, new Date(nowMs));
    return quota ? { ok: true, quota } : { ok: false, error: "unparseable usage response" };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

/** Parse `agy -p /usage --output-format json` stdout. Epoch-0 `reset_time` means unused (omitted). */
export function parseAgyUsage(raw: string, now = new Date()): AccountQuota | null {
  let doc: any;
  try { doc = JSON.parse(raw); } catch { return null; }
  if (doc?.status !== "SUCCESS" || doc?.command?.name !== "usage") return null;
  const groups = doc?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const windows: QuotaWindow[] = [];
  for (const g of groups) {
    const gName = typeof g?.name === "string" ? g.name.trim() : "";
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (!b || b.disabled === true) continue;
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) continue;
      const usedPct = Math.round((1 - clamp(b.remaining_fraction, 0, 1)) * 100);
      const resetAt = toIsoReset(b.reset_time);
      const bName = String(b.name || b.id || gName || "quota").trim();
      const id = String(b.id || `${gName}_${bName}`).toLowerCase().replace(/[^a-z0-9]+/g, "_");
      windows.push({
        id,
        label: bName,
        used_pct: usedPct,
        ...(resetAt ? { reset_at: resetAt } : {}),
      });
    }
  }
  if (!windows.length) return null;
  const status: AccountQuota["status"] = windows.every((w) => w.used_pct >= 100) ? "exhausted"
    : windows.some((w) => w.used_pct >= 80) ? "warning" : "ok";
  return {
    source: "cli",
    updated_at: now.toISOString(),
    windows,
    status,
  };
}

/** Manual/on-demand only: NEVER call on a background timer (per Google CLI maintainers' request). */
export async function fetchAgyQuota(
  a: Account,
  opts?: { spawn?: typeof Bun.spawn; now?: () => number },
): Promise<{ ok: boolean; quota?: AccountQuota; error?: string }> {
  if (accountGateway(a)) return { ok: false, error: "API key account has no subscription quota" };
  const nowMs = (opts?.now ?? Date.now)();
  if (!opts?.spawn) {
    try {
      const p = await spawnBounded(["agy", "-p", "/usage", "--output-format", "json"], { env: { ...stripHubEnv(), ...accountEnv(a) }, timeoutMs: 20_000 });
      if (p.code !== 0 || p.timedOut) return { ok: false, error: p.err.trim().slice(-200) || `exit ${p.code}` };
      const quota = parseAgyUsage(p.out, new Date(nowMs));
      return quota ? { ok: true, quota } : { ok: false, error: "unparseable /usage output" };
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) }; }
  }
  const spawn = opts.spawn;
  try {
    const proc = spawn(["agy", "-p", "/usage", "--output-format", "json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...accountEnv(a) },
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 20_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0) return { ok: false, error: err.trim().slice(-200) || `exit ${code}` };
    const quota = parseAgyUsage(out, new Date(nowMs));
    return quota ? { ok: true, quota } : { ok: false, error: "unparseable /usage output" };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

const OPENCODE_PRODUCTS: Record<string, string> = {
  go: "Go",
  "go-plus": "Go Plus",
  "go-teams": "Go Teams",
};

const OPENCODE_GO_WINDOWS = [
  ["rolling", "five_hour", "5h", 300],
  ["weekly", "weekly", "7d", 10080],
  ["monthly", "monthly", "30d", 43200],
] as const;

const OPENCODE_CONSOLE_WINDOWS = [
  ["fiveHour", "five_hour", "5h", 300],
  ["week", "weekly", "7d", 10080],
  ["month", "monthly", "30d", 43200],
] as const;

/** Parse `opencode api --standalone experimental.usage.limits` output (OpenCode v2 native Go & Console budgets). */
export function parseOpenCodeUsageLimits(raw: string | unknown, now = new Date()): AccountQuota | null {
  let doc: any = raw;
  if (typeof raw === "string") {
    try { doc = JSON.parse(raw); } catch { return null; }
  }
  const data = doc?.data;
  if (!data || typeof data !== "object") return null;

  if (data.go && typeof data.go === "object") {
    const windows: QuotaWindow[] = [];
    let anyLimited = false;
    for (const [field, id, label, window_mins] of OPENCODE_GO_WINDOWS) {
      const meter = data.go[field];
      if (!meter || typeof meter !== "object") continue;
      const pct = percentToPct(meter.percent);
      if (pct === null) continue;
      const limited = meter.limited === true;
      if (limited) anyLimited = true;
      const resetAt = toIsoReset(meter.resetsAt ?? meter.resets_at);
      windows.push({ id, label, used_pct: limited ? Math.max(pct, 100) : pct, window_mins, ...(resetAt ? { reset_at: resetAt } : {}) });
    }
    if (!windows.length) return null;
    return {
      source: "cli",
      updated_at: now.toISOString(),
      plan: "Go",
      windows,
      status: deriveStatus(windows, anyLimited),
    };
  }

  if (Array.isArray(data.budgets)) {
    const allBudget = data.budgets.find((b: any) =>
      b && typeof b === "object" && b.coverage === "all" && typeof b.limit === "number" && b.limit > 0 && typeof b.spent === "number" && Number.isFinite(b.spent),
    );
    if (allBudget) {
      const pct = Math.round(clamp((allBudget.spent / allBudget.limit) * 100, 0, 100));
      const resetAt = toIsoReset(allBudget.resetsAt ?? allBudget.resets_at);
      const windows: QuotaWindow[] = [{ id: "monthly", label: "30d", used_pct: pct, window_mins: 43200, ...(resetAt ? { reset_at: resetAt } : {}) }];
      const left = Math.max(0, allBudget.limit - allBudget.spent);
      return {
        source: "cli",
        updated_at: now.toISOString(),
        plan: "Console",
        windows,
        credits: `$${left.toFixed(2)}/$${allBudget.limit.toFixed(0)}`,
        status: deriveStatus(windows),
      };
    }
  }

  return null;
}

/** Parse OpenCode Console `GET https://opencode.ai/console/api/go/status` (micro-cents, exact percentages). */
export function parseOpenCodeConsoleGo(body: unknown, now = new Date()): AccountQuota | null {
  if (!body || typeof body !== "object") return null;
  const d = body as Record<string, any>;
  const plan = typeof d.product === "string" ? OPENCODE_PRODUCTS[d.product] : undefined;
  const meters = d.access?.meters;
  if (!plan || !meters || typeof meters !== "object") return null;
  const windows: QuotaWindow[] = [];
  for (const [field, id, label, window_mins] of OPENCODE_CONSOLE_WINDOWS) {
    const m = meters[field];
    if (!m || typeof m !== "object") continue;
    const limit = typeof m.limitMicroCents === "string" || typeof m.limitMicroCents === "number" ? Number(m.limitMicroCents) : NaN;
    const used = typeof m.usedMicroCents === "string" || typeof m.usedMicroCents === "number" ? Number(m.usedMicroCents) : NaN;
    if (!(Number.isFinite(limit) && limit > 0) || !(Number.isFinite(used) && used >= 0)) continue;
    const usedPct = Math.round(clamp((used / limit) * 100, 0, 100));
    const resetAt = toIsoReset(m.resetsAt ?? m.resets_at);
    windows.push({ id, label, used_pct: usedPct, window_mins, ...(resetAt ? { reset_at: resetAt } : {}) });
  }
  if (!windows.length) return null;
  return {
    source: "api",
    updated_at: now.toISOString(),
    plan,
    windows,
    status: deriveStatus(windows),
  };
}

/** Parse OpenCode Zen Go `GET https://opencode.ai/zen/go/v1/usage` fallback response. */
export function parseOpenCodeZenGo(body: unknown, now = new Date()): AccountQuota | null {
  if (!body || typeof body !== "object") return null;
  const usage = (body as Record<string, any>).usage;
  if (!usage || typeof usage !== "object") return null;
  const windows: QuotaWindow[] = [];
  let anyLimited = false;
  for (const [field, id, label, window_mins] of OPENCODE_GO_WINDOWS) {
    const m = usage[field];
    if (!m || typeof m !== "object") continue;
    const pct = percentToPct(m.percent);
    if (pct === null) continue;
    const limited = m.status === "rate-limited";
    if (limited) anyLimited = true;
    const resetAt = toIsoReset(m.resetsAt ?? m.resets_at);
    windows.push({ id, label, used_pct: limited ? Math.max(pct, 100) : pct, window_mins, ...(resetAt ? { reset_at: resetAt } : {}) });
  }
  if (!windows.length) return null;
  return {
    source: "api",
    updated_at: now.toISOString(),
    plan: "Go",
    windows,
    status: deriveStatus(windows, anyLimited),
  };
}

export function readLocalOpenCodeGoKey(a: Account): string | null {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  void a;
  const authFile = join(dataHome, "opencode", "auth.json");
  if (existsSync(authFile)) try {
    const parsed = JSON.parse(readFileSync(authFile, "utf8")) as { "opencode-go"?: { type?: unknown; key?: unknown } };
    const key = parsed?.["opencode-go"]?.key;
    if (typeof key === "string" && key) return key;
  } catch {}
  // OpenCode v2 keeps logins in SQLite (credential rows), not auth.json
  const dbFile = join(dataHome, "opencode", "opencode.db");
  if (existsSync(dbFile)) {
    let d: Database | undefined;
    try {
      d = new Database(dbFile, { readonly: true });
      const row = d.query("SELECT value FROM credential WHERE integration_id = 'opencode-go' AND (active IS NULL OR active = 1) ORDER BY time_updated DESC LIMIT 1").get() as { value?: unknown } | null;
      const raw = row?.value;
      if (typeof raw === "string" && raw) {
        try {
          const j = JSON.parse(raw);
          const k = j?.key ?? j?.apiKey ?? j?.api_key ?? j?.token;
          if (typeof k === "string" && k) return k;
          return null;
        } catch { return raw; }
      }
    } catch {} finally { try { d?.close(); } catch {} }
  }
  return null;
}

/** On-demand OpenCode Go quota check: native `opencode api --standalone experimental.usage.limits` first, then Console/Zen API fallback. */
export async function fetchOpenCodeQuota(
  a: Account,
  opts?: { spawn?: typeof Bun.spawn; fetch?: FetchLike; key?: string; now?: () => number },
): Promise<{ ok: boolean; quota?: AccountQuota; error?: string; skipped?: string }> {
  const doFetch = opts?.fetch ?? fetch;
  const nowMs = (opts?.now ?? Date.now)();
  const fallbackKey = opts?.key ?? readLocalOpenCodeGoKey(a);

  try {
    if (!opts?.spawn) {
      const p = await spawnBounded(["opencode", "api", "--standalone", "experimental.usage.limits"], {
        env: { ...stripHubEnv(), ...accountEnv(a), NO_COLOR: "1" }, timeoutMs: 15_000,
      });
      if (p.code === 0 && !p.timedOut) {
        let doc: any = undefined;
        try { doc = JSON.parse(p.out); } catch {}
        if (doc !== undefined) {
          const quota = parseOpenCodeUsageLimits(doc, new Date(nowMs));
          if (quota) return { ok: true, quota };
          if (doc?.data !== undefined && !fallbackKey) return { ok: false, skipped: "no OpenCode Go subscription" };
        }
      }
    } else {
    const spawn = opts.spawn;
    const proc = spawn(["opencode", "api", "--standalone", "experimental.usage.limits"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...accountEnv(a), NO_COLOR: "1" },
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 15_000);
    const [out, , code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code === 0) {
      let doc: any = undefined;
      try { doc = JSON.parse(out); } catch {}
      if (doc !== undefined) {
        const quota = parseOpenCodeUsageLimits(doc, new Date(nowMs));
        if (quota) return { ok: true, quota };
        if (doc?.data !== undefined && !fallbackKey) {
          return { ok: false, skipped: "no OpenCode Go subscription" };
        }
      }
    }
    }
  } catch {}

  if (!fallbackKey) return { ok: false, skipped: "no OpenCode Go subscription" };

  try {
    const r = await doFetch("https://opencode.ai/console/api/go/status", {
      headers: { Authorization: `Bearer ${fallbackKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    if (r.ok) {
      const quota = parseOpenCodeConsoleGo(await r.json(), new Date(nowMs));
      if (quota) return { ok: true, quota };
    }
  } catch {}

  try {
    const r = await doFetch("https://opencode.ai/zen/go/v1/usage", {
      headers: { Authorization: `Bearer ${fallbackKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `HTTP ${r.status}` };
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    const quota = parseOpenCodeZenGo(await r.json(), new Date(nowMs));
    return quota ? { ok: true, quota } : { ok: false, error: "unparseable usage response" };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

/** On-demand refresh across all installed, enabled Claude, Codex, Antigravity, and OpenCode accounts. */
export async function refreshAllQuotas(cfg: Cfg, which: (cli: string) => boolean = hasBin): Promise<QuotaRefreshResult[]> {
  const targets = ["claude", "codex", "agy", "opencode"]
    .filter((c) => AGENT_CLIS.includes(c) && which(c))
    .flatMap((cli) => accounts(cfg, cli));

  const settled = await Promise.allSettled(targets.map(async (a): Promise<QuotaRefreshResult> => {
    if (a.cli === "claude") {
      if (accountGateway(a)) return { cli: a.cli, name: a.name, ok: false, skipped: "api/gateway" };
      const r = await fetchClaudeQuota(a);
      if (r.ok && r.quota) recordObservedQuota(a, r.quota, { authoritative: true });
      return { cli: a.cli, name: a.name, ...r };
    }
    if (a.cli === "codex") {
      if (!readLocalCodexAuth(a)) return { cli: a.cli, name: a.name, ok: false, skipped: "no ChatGPT auth" };
      const r = await fetchCodexQuota(a);
      if (r.ok && r.quota) recordObservedQuota(a, r.quota, { authoritative: true });
      return { cli: a.cli, name: a.name, ...r };
    }
    if (a.cli === "agy") {
      if (accountGateway(a)) return { cli: a.cli, name: a.name, ok: false, skipped: "api/gateway" };
      const r = await fetchAgyQuota(a);
      if (r.ok && r.quota) recordObservedQuota(a, r.quota, { authoritative: true });
      return { cli: a.cli, name: a.name, ...r };
    }
    if (a.cli === "opencode") {
      const r = await fetchOpenCodeQuota(a);
      if (r.ok && r.quota) recordObservedQuota(a, r.quota, { authoritative: true });
      return { cli: a.cli, name: a.name, ...r };
    }
    return { cli: a.cli, name: a.name, ok: false, skipped: "unsupported" };
  }));

  return settled.map((s, i) => s.status === "fulfilled"
    ? s.value
    : { cli: targets[i]!.cli, name: targets[i]!.name, ok: false, error: String((s.reason as Error)?.message ?? s.reason) });
}

export function formatQuotaReport(results: QuotaRefreshResult[]): string {
  if (!results.length) return L("No supported AI accounts installed.", "未检测到支持额度查询的 AI 账号。");
  return results.map((r) => {
    const label = `${r.cli}/${r.name}`.padEnd(20);
    if (r.skipped) return `${label} ${L(`skipped (${r.skipped})`, `已跳过（${r.skipped}）`)}`;
    if (!r.ok || !r.quota) {
      const wait = r.backoffUntil ? L(` · backoff until ${new Date(r.backoffUntil).toLocaleTimeString()}`, ` · 退避至 ${new Date(r.backoffUntil).toLocaleTimeString()}`) : "";
      return `${label} ${L(`error: ${r.error ?? "failed"}`, `失败：${r.error ?? "未知错误"}`)}${wait}`;
    }
    const wins = r.quota.windows.map((w) => {
      const left = Math.max(0, 100 - w.used_pct);
      const reset = w.reset_at && Date.parse(w.reset_at) > Date.now()
        ? ` (${new Date(w.reset_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
        : "";
      return `${w.label} ${left}%${reset}`;
    });
    if (r.quota.credits) wins.push(r.quota.credits);
    const plan = r.quota.plan ? `[${r.quota.plan}] ` : "";
    return `${label} ${plan}${wins.join(" · ")}`;
  }).join("\n");
}
