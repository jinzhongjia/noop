import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR, P } from "../src/core";
import { type Account, formatQuotaCompact, getQuotaBackoff, recordObservedQuota, setQuotaBackoff, usable } from "../src/accounts";
import {
  computeQuotaBackoff,
  fetchClaudeQuota,
  fetchOpenCodeQuota,
  parseAgyTurnError,
  parseAgyUsage,
  parseClaudeOAuthUsage,
  parseClaudeRateLimitEvent,
  parseCodexUsage,
  parseOpenCodeConsoleGo,
  parseOpenCodeUsageLimits,
  parseOpenCodeZenGo,
} from "../src/quota";

const STATE = join(HOME_DIR, "accounts", "state.json");

function withState(data: unknown, fn: () => Promise<void> | void) {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify(data));
  const restore = () => {
    if (prev === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prev);
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
  } catch (e) {
    restore();
    throw e;
  }
}

test("parseClaudeRateLimitEvent handles unifiedWindows, top-level fallback, warning, and rejected", () => {
  const unified = parseClaudeRateLimitEvent({
    status: "allowed_warning",
    unifiedWindows: {
      five_hour: { utilization: 0.82, resetsAt: 1800000000 },
      seven_day: { utilization: 0.45, resetsAt: 1800500000 },
    },
  });
  expect(unified).not.toBeNull();
  expect(unified!.rejected).toBe(false);
  expect(unified!.quota.status).toBe("warning");
  expect(unified!.quota.source).toBe("stream");
  expect(unified!.quota.windows).toEqual([
    { id: "five_hour", label: "5h", used_pct: 82, window_mins: 300, reset_at: new Date(1800000000 * 1000).toISOString() },
    { id: "weekly", label: "7d", used_pct: 45, window_mins: 10080, reset_at: new Date(1800500000 * 1000).toISOString() },
  ]);

  const fallback = parseClaudeRateLimitEvent({
    status: "allowed",
    rateLimitType: "five_hour",
    utilization: 0.73,
    resetsAt: 1800003600,
  });
  expect(fallback!.quota.windows[0]).toMatchObject({ id: "five_hour", label: "5h", used_pct: 73 });
  expect(fallback!.quota.status).toBe("ok");

  const rejected = parseClaudeRateLimitEvent({
    status: "rejected",
    rateLimitType: "five_hour",
    utilization: 1,
    resetsAt: 1800007200,
  });
  expect(rejected!.rejected).toBe(true);
  expect(rejected!.rejectedResetAt).toBe(new Date(1800007200 * 1000).toISOString());
  expect(rejected!.quota.status).toBe("exhausted");
  expect(rejected!.quota.windows[0]!.used_pct).toBe(100);
});

test("parseClaudeOAuthUsage treats utilization as 0..100 percentage, not fraction", () => {
  const q = parseClaudeOAuthUsage({
    five_hour: { utilization: 1, resets_at: "2030-01-01T05:00:00Z" },
    seven_day: { utilization: 73.4, resets_at: "2030-01-05T00:00:00Z" },
    seven_day_sonnet: { utilization: 12.2, resets_at: "2030-01-05T00:00:00Z" },
  });
  expect(q).not.toBeNull();
  expect(q!.source).toBe("api");
  expect(q!.status).toBe("ok");
  expect(q!.windows).toEqual([
    { id: "five_hour", label: "5h", used_pct: 1, window_mins: 300, reset_at: "2030-01-01T05:00:00.000Z" },
    { id: "weekly", label: "7d", used_pct: 73, window_mins: 10080, reset_at: "2030-01-05T00:00:00.000Z" },
    { id: "seven_day_sonnet", label: "7d Sonnet", used_pct: 12, window_mins: 10080, reset_at: "2030-01-05T00:00:00.000Z" },
  ]);
  expect(formatQuotaCompact(q!)).toBe("5h 99% left · 7d 27% left · 7d Sonnet 88% left");
});

test("fetchClaudeQuota applies Paseo exponential backoff on 429, respects Retry-After, decays on 200, and never sets needs_login", async () => {
  const acct: Account = { cli: "claude", name: "q-backoff", dir: "/tmp/q-backoff" };
  let clock = Date.parse("2030-01-01T00:00:00Z");

  // pure schedule check: 5m, 15m, 30m, 60m + jitter
  const b1 = computeQuotaBackoff({ strikes: 0 }, 429, { now: clock, rand: () => 0 });
  const b2 = computeQuotaBackoff(b1, 429, { now: clock, rand: () => 0 });
  const b3 = computeQuotaBackoff(b2, 429, { now: clock, rand: () => 0 });
  const b4 = computeQuotaBackoff(b3, 429, { now: clock, rand: () => 0 });
  expect(Date.parse(b1.until!) - clock).toBe(5 * 60_000);
  expect(Date.parse(b2.until!) - clock).toBe(15 * 60_000);
  expect(Date.parse(b3.until!) - clock).toBe(30 * 60_000);
  expect(Date.parse(b4.until!) - clock).toBe(60 * 60_000);
  const bRetry = computeQuotaBackoff({ strikes: 0 }, 429, { now: clock, rand: () => 0, retryAfter: "1200" });
  expect(Date.parse(bRetry.until!) - clock).toBe(1200 * 1000);

  await withState({ seq: 0, accounts: {} }, async () => {
    let calls = 0;
    const r429 = await fetchClaudeQuota(acct, {
      token: "tok",
      now: () => clock,
      rand: () => 0,
      fetch: async () => {
        calls++;
        return new Response("too many", { status: 429, headers: { "retry-after": "600" } });
      },
    });
    expect(r429.ok).toBe(false);
    expect(calls).toBe(1);
    expect(Date.parse(r429.backoffUntil!) - clock).toBe(10 * 60_000);

    // active backoff skips HTTP call
    const skipped = await fetchClaudeQuota(acct, {
      token: "tok",
      now: () => clock + 60_000,
      fetch: async () => { calls++; return new Response("{}", { status: 200 }); },
    });
    expect(skipped.ok).toBe(false);
    expect(calls).toBe(1);

    // after backoff expires, 200 decays strikes by 1
    setQuotaBackoff(acct, { strikes: 2, until: new Date(clock + 1000).toISOString() });
    clock += 2000;
    const r200 = await fetchClaudeQuota(acct, {
      token: "tok",
      now: () => clock,
      fetch: async () => {
        calls++;
        return Response.json({ five_hour: { utilization: 25, resets_at: "2030-01-01T05:00:00Z" } });
      },
    });
    expect(r200.ok).toBe(true);
    expect(r200.quota!.windows[0]!.used_pct).toBe(25);
    expect(getQuotaBackoff(acct)).toEqual({ strikes: 1 });

    // 401/403 must never park the account as needs_login
    const r403 = await fetchClaudeQuota(acct, {
      token: "tok",
      now: () => clock,
      fetch: async () => new Response("forbidden", { status: 403 }),
    });
    expect(r403.ok).toBe(false);
    expect(r403.error).toBe("HTTP 403");
    const saved = JSON.parse(readFileSync(STATE, "utf8"));
    expect(saved.accounts["claude-q-backoff"]?.needs_login).toBeFalsy();
  });
});

test("parseCodexUsage reads primary/secondary windows, labels, credits, and limit_reached", () => {
  const q = parseCodexUsage({
    plan_type: "pro",
    rate_limit: {
      limit_reached: false,
      primary_window: { used_percent: 36, limit_window_seconds: 18000, reset_at: 1800000000 },
      secondary_window: { used_percent: 18, limit_window_seconds: 604800, reset_at: 1800500000 },
    },
    credits: { balance: "12.5" },
  });
  expect(q).not.toBeNull();
  expect(q!.plan).toBe("Pro");
  expect(q!.credits).toBe("$12.50");
  expect(q!.status).toBe("ok");
  expect(q!.windows).toEqual([
    { id: "primary", label: "5h", used_pct: 36, window_mins: 300, reset_at: new Date(1800000000 * 1000).toISOString() },
    { id: "secondary", label: "7d", used_pct: 18, window_mins: 10080, reset_at: new Date(1800500000 * 1000).toISOString() },
  ]);

  const capped = parseCodexUsage({
    rate_limit: { limit_reached: true, primary_window: { used_percent: 99, limit_window_seconds: 3600 } },
  });
  expect(capped!.status).toBe("exhausted");
  expect(capped!.windows[0]!.label).toBe("1h");
});

test("parseAgyUsage converts remaining_fraction, drops epoch-0 reset and disabled buckets, and checks partial vs full exhaustion", () => {
  const partial = parseAgyUsage(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "gemini-3-pro", name: "Gemini 3 Pro", remaining_fraction: 0, reset_time: "2030-01-01T02:00:00Z", disabled: false },
              { id: "old", name: "Old Bucket", remaining_fraction: 0, reset_time: "1970-01-01T00:00:00Z", disabled: true },
            ],
          },
          {
            name: "Claude",
            buckets: [
              { id: "claude-sonnet", name: "Claude Sonnet", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z", disabled: false },
            ],
          },
        ],
      },
    },
  }));
  expect(partial).not.toBeNull();
  expect(partial!.status).toBe("warning");
  expect(partial!.windows).toEqual([
    { id: "gemini_3_pro", label: "Gemini 3 Pro", used_pct: 100, reset_at: "2030-01-01T02:00:00.000Z" },
    { id: "claude_sonnet", label: "Claude Sonnet", used_pct: 0 },
  ]);

  const full = parseAgyUsage(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "All", buckets: [{ id: "b1", name: "B1", remaining_fraction: 0, reset_time: "2030-01-01T03:00:00Z" }] },
        ],
      },
    },
  }));
  expect(full!.status).toBe("exhausted");
});

test("parseAgyTurnError catches embedded end_turn errors and ignores normal markdown or valid task JSON", () => {
  expect(parseAgyTurnError("⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded for model"))
    .toBe("⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded for model");
  expect(parseAgyTurnError("⚠ MODEL_CAPACITY_EXHAUSTED (code 429): Server busy"))
    .toBe("⚠ MODEL_CAPACITY_EXHAUSTED (code 429): Server busy");
  expect(parseAgyTurnError("agent executor error: upstream timeout"))
    .toBe("agent executor error: upstream timeout");
  expect(parseAgyTurnError("failed to construct executor: missing credentials"))
    .toBe("failed to construct executor: missing credentials");
  expect(parseAgyTurnError("Summary:\n⚠ Remember to check the changelog before tagging."))
    .toBeNull();
  expect(parseAgyTurnError("⚠ RESOURCE_EXHAUSTED noted in log\n```json\n{\"status\":\"done\",\"summary\":\"fixed\"}\n```"))
    .toBeNull();
});

test("recordObservedQuota cools down on rejected or 100% core window, clears stale cooldown on authoritative refresh, and skips redundant writes", async () => {
  const acct: Account = { cli: "claude", name: "q-obs", dir: "/tmp/q-obs" };
  const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
  await withState({ seq: 0, accounts: {} }, () => {
    recordObservedQuota(acct, {
      source: "stream",
      updated_at: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5h", used_pct: 40, reset_at: futureReset }],
      status: "ok",
    });
    const firstRaw = readFileSync(STATE, "utf8");
    // identical passive update skips disk write (updated_at unchanged)
    recordObservedQuota(acct, {
      source: "stream",
      updated_at: new Date(Date.now() + 5000).toISOString(),
      windows: [{ id: "five_hour", label: "5h", used_pct: 40, reset_at: futureReset }],
      status: "ok",
    });
    expect(readFileSync(STATE, "utf8")).toBe(firstRaw);

    // 100% core window proactively cools down account
    recordObservedQuota(acct, {
      source: "stream",
      updated_at: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5h", used_pct: 100, reset_at: futureReset }],
      status: "exhausted",
    });
    expect(usable(acct)).toBe(false);

    // authoritative < 100% refresh clears stale quota cooldown
    recordObservedQuota(acct, {
      source: "api",
      updated_at: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5h", used_pct: 12, reset_at: futureReset }],
      status: "ok",
    }, { authoritative: true });
    expect(usable(acct)).toBe(true);

    // rejected sets cooldown even without a 100% window
    recordObservedQuota(acct, {
      source: "stream",
      updated_at: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5h", used_pct: 100, reset_at: futureReset }],
      status: "exhausted",
    }, { rejected: true, rejectedResetAt: futureReset });
    expect(usable(acct)).toBe(false);
    const saved = JSON.parse(readFileSync(STATE, "utf8"));
    expect(Date.parse(saved.accounts["claude-q-obs"].cooldown_until)).toBeGreaterThanOrEqual(Date.parse(futureReset));
  });
});

test("parseOpenCodeUsageLimits parses Go plan, limited flag, Console budgets, and null data", () => {
  const go = parseOpenCodeUsageLimits(JSON.stringify({
    location: { directory: "/tmp" },
    data: {
      workspace: { id: "wrk_1", name: "Default" },
      go: {
        rolling: { percent: 0, limited: false, resetsAt: 1800000000000 },
        weekly: { percent: 12, limited: false, resetsAt: 1800400000000 },
        monthly: { percent: 40, limited: false, resetsAt: 1800900000000 },
      },
      budgets: [],
    },
  }));
  expect(go).not.toBeNull();
  expect(go!.plan).toBe("Go");
  expect(go!.source).toBe("cli");
  expect(go!.status).toBe("ok");
  expect(go!.windows).toEqual([
    { id: "five_hour", label: "5h", used_pct: 0, window_mins: 300, reset_at: new Date(1800000000000).toISOString() },
    { id: "weekly", label: "7d", used_pct: 12, window_mins: 10080, reset_at: new Date(1800400000000).toISOString() },
    { id: "monthly", label: "30d", used_pct: 40, window_mins: 43200, reset_at: new Date(1800900000000).toISOString() },
  ]);
  expect(formatQuotaCompact(go!)).toBe("Go · 5h 100% left · 7d 88% left · 30d 60% left");

  const limited = parseOpenCodeUsageLimits({
    data: {
      go: {
        rolling: { percent: 95, limited: true, resetsAt: 1800000000000 },
        weekly: { percent: 50, limited: false, resetsAt: 1800400000000 },
      },
    },
  });
  expect(limited!.status).toBe("exhausted");
  expect(limited!.windows[0]!.used_pct).toBe(100);

  const budget = parseOpenCodeUsageLimits({
    data: {
      budgets: [{ coverage: "all", limit: 20, spent: 5, resetsAt: 1800900000000 }],
    },
  });
  expect(budget!.plan).toBe("Console");
  expect(budget!.credits).toBe("$15.00/$20");
  expect(budget!.windows[0]).toMatchObject({ id: "monthly", label: "30d", used_pct: 25 });

  expect(parseOpenCodeUsageLimits({ data: null })).toBeNull();
  expect(parseOpenCodeUsageLimits("not json")).toBeNull();
});

test("parseOpenCodeConsoleGo and parseOpenCodeZenGo parse Paseo HTTP payloads", () => {
  const consoleGo = parseOpenCodeConsoleGo({
    product: "go-plus",
    access: {
      meters: {
        fiveHour: { limitMicroCents: "100000", usedMicroCents: 25000, resetsAt: "2030-01-01T05:00:00.000Z" },
        week: { limitMicroCents: 200000, usedMicroCents: "100000", resetsAt: "2030-01-05T00:00:00.000Z" },
        month: { limitMicroCents: 500000, usedMicroCents: 450000, resetsAt: "2030-01-20T00:00:00.000Z" },
      },
    },
  });
  expect(consoleGo!.plan).toBe("Go Plus");
  expect(consoleGo!.source).toBe("api");
  expect(consoleGo!.status).toBe("warning");
  expect(consoleGo!.windows.map((w) => [w.id, w.used_pct])).toEqual([
    ["five_hour", 25],
    ["weekly", 50],
    ["monthly", 90],
  ]);

  expect(parseOpenCodeConsoleGo({ product: "go", access: null })).toBeNull();
  expect(parseOpenCodeConsoleGo({ product: "other", access: { meters: {} } })).toBeNull();

  const zenGo = parseOpenCodeZenGo({
    usage: {
      rolling: { status: "rate-limited", percent: 99, resetsAt: "2030-01-01T05:00:00.000Z" },
      weekly: { status: "ok", percent: 15, resetsAt: "2030-01-05T00:00:00.000Z" },
      monthly: { status: "ok", percent: 42, resetsAt: "2030-01-20T00:00:00.000Z" },
    },
  });
  expect(zenGo!.plan).toBe("Go");
  expect(zenGo!.status).toBe("exhausted");
  expect(zenGo!.windows[0]!.used_pct).toBe(100);
  expect(zenGo!.windows[1]!.used_pct).toBe(15);
  expect(zenGo!.windows[2]!.used_pct).toBe(42);
});

test("fetchOpenCodeQuota uses native CLI first and falls back to Console then Zen API", async () => {
  const acct: Account = { cli: "opencode", name: "oc-native", dir: "/tmp/oc-native" };
  const nativeRes = await fetchOpenCodeQuota(acct, {
    spawn: (() => ({
      stdout: new Response(JSON.stringify({
        data: { go: { rolling: { percent: 10, limited: false, resetsAt: 1800000000000 } } },
      })).body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
      kill() {},
    })) as unknown as typeof Bun.spawn,
  });
  expect(nativeRes.ok).toBe(true);
  expect(nativeRes.quota!.plan).toBe("Go");
  expect(nativeRes.quota!.source).toBe("cli");

  const apiAcct: Account = { cli: "opencode", name: "default", dir: "", default: true };
  const seenUrls: string[] = [];
  const fallbackRes = await fetchOpenCodeQuota(apiAcct, { key: "sk-go",
    spawn: (() => ({
      stdout: new Response("").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(1),
      kill() {},
    })) as unknown as typeof Bun.spawn,
    fetch: async (url) => {
      seenUrls.push(url);
      if (url.includes("/console/api/go/status")) return new Response("nope", { status: 502 });
      return Response.json({
        usage: {
          rolling: { status: "ok", percent: 20, resetsAt: "2030-01-01T05:00:00.000Z" },
          weekly: { status: "ok", percent: 30, resetsAt: "2030-01-05T00:00:00.000Z" },
          monthly: { status: "ok", percent: 40, resetsAt: "2030-01-20T00:00:00.000Z" },
        },
      });
    },
  });
  expect(seenUrls).toEqual(["https://opencode.ai/console/api/go/status", "https://opencode.ai/zen/go/v1/usage"]);
  expect(fallbackRes.ok).toBe(true);
  expect(fallbackRes.quota!.windows.map((w) => w.used_pct)).toEqual([20, 30, 40]);
});

test("recordObservedQuota cools down opencode Go on 100% monthly window and clears on authoritative refresh", async () => {
  const acct: Account = { cli: "opencode", name: "oc-obs", dir: "/tmp/oc-obs" };
  const futureReset = new Date(Date.now() + 3 * 3600_000).toISOString();
  await withState({ seq: 0, accounts: {} }, () => {
    recordObservedQuota(acct, {
      source: "cli",
      updated_at: new Date().toISOString(),
      plan: "Go",
      status: "exhausted",
      windows: [
        { id: "five_hour", label: "5h", used_pct: 10, reset_at: futureReset },
        { id: "monthly", label: "30d", used_pct: 100, reset_at: futureReset },
      ],
    }, { authoritative: true });
    expect(usable(acct)).toBe(false);

    recordObservedQuota(acct, {
      source: "cli",
      updated_at: new Date().toISOString(),
      plan: "Go",
      status: "ok",
      windows: [
        { id: "five_hour", label: "5h", used_pct: 10, reset_at: futureReset },
        { id: "monthly", label: "30d", used_pct: 40, reset_at: futureReset },
      ],
    }, { authoritative: true });
    expect(usable(acct)).toBe(true);
  });
});
