// 2026-12-29: the owner switched an account off at 08:56 and on again at 14:01 with new credit. A machine that had never
// hit its limit took 15 tasks at once; the one that had stayed on "cooldown until 00:02" with the reviews queued.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accounts, reportFailure, usable } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";
import { _resetSecretCache, sharedSecrets } from "../src/secrets";
import { stampSwitchedOn } from "../src/server";
import { noteServerDate } from "../src/sync";

const DIR = join(HOME_DIR, "accounts"), STATE = join(DIR, "state.json");
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const cfg = (pref: Record<string, unknown> = {}) => ({ server: { token: "t" }, cloud: { url: "http://hub.test" }, accounts: [], clis: { preference: ["claude"] },
  claude_accounts: { gw: { priority: 2, ...pref } } }) as any;
const gw = (c: any) => accounts(c, "claude").find((a) => a.name === "gw");
const ok = (c: any) => usable(gw(c)!);
const limited = (more = {}) => writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: { "claude-gw": {
  cooldown_until: new Date(Date.now() + 8 * 3600_000).toISOString(), key: Bun.hash("k1").toString(36), ...more } } }));

beforeEach(async () => {
  mkdirSync(P("journal"), { recursive: true }); mkdirSync(DIR, { recursive: true });
  _resetSecretCache();
  await sharedSecrets(cfg(), (async () => Response.json({ values: { CLAUDE_ACCOUNT_GW_API_KEY: "k1" } })) as any);
});
afterEach(() => { _resetSecretCache(); rmSync(STATE, { force: true }); });

test("a limit from before the owner switched the account back on is dropped, seen off or not", () => {
  limited({ limited_at: ago(360) });
  expect(ok(cfg())).toBe(false);
  expect(gw(cfg({ enabled: false }))).toBeUndefined();
  expect(ok(cfg({ enabled: true, on_at: ago(1) }))).toBe(true);
  limited(); // set by a version that kept no time
  expect(ok(cfg({ enabled: true, on_at: ago(1) }))).toBe(true);
});

test("a limit hit since then counts, also for a run holding older settings", async () => {
  const on = cfg({ enabled: true, on_at: ago(5) });
  limited({ limited_at: ago(360) });
  const a = gw(on)!;
  await reportFailure(a, "quota", "You've hit your usage limit, try again in 3h", on);
  expect(ok(on)).toBe(false);
  gw(cfg({ enabled: false }));
  expect(ok(on)).toBe(false);
  expect(JSON.parse(readFileSync(STATE, "utf8")).accounts["claude-gw"].limited_at).toBeString();
});

test("a limit hit since then counts on a machine whose clock is 8 hours behind", async () => {
  const t = Date.now(), eight = 8 * 3600_000;
  try {
    noteServerDate(new Date(t + eight).toUTCString(), t, t);
    const on = cfg({ enabled: true, on_at: new Date(t + eight - 5 * 60_000).toISOString() }); // stamped by a hub with the right clock
    await reportFailure(gw(on)!, "quota", "You've hit your usage limit, try again in 3h", on);
    expect(ok(on)).toBe(false);
  } finally { noteServerDate(new Date(t).toUTCString(), t, t); }
});

test("a login the account still needs is not forgotten", () => {
  limited({ needs_login: true });
  expect(ok(cfg({ enabled: true, on_at: ago(1) }))).toBe(false);
});

test("only a save that switches an account from off to on is stamped", () => {
  const now = new Date("2026-12-29T06:01:00Z"), on_at = now.toISOString();
  expect(stampSwitchedOn({ gw: { enabled: false } }, { gw: { enabled: true } }, now)).toEqual({ gw: { enabled: true, on_at } });
  expect(stampSwitchedOn({ gw: { enabled: true } }, { gw: { enabled: true, label: "x" } }, now)).toEqual({ gw: { enabled: true, label: "x" } });
  expect(stampSwitchedOn(undefined, { gw: { enabled: true } }, now)).toEqual({ gw: { enabled: true } });
  expect(stampSwitchedOn({ gw: { enabled: true } }, { gw: { enabled: false } }, now)).toEqual({ gw: { enabled: false } });
});
