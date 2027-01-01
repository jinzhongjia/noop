// Gateway 403 responses fail over per account instead of failing the whole run.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify, classifyFor, failoverAccount, reportFailure, usable } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";

const STATE = join(HOME_DIR, "accounts", "state.json");
const withState = async (fn: () => Promise<void>) => {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
  try { await fn(); } finally {
    if (prev === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prev);
  }
};

test("classifyFor treats a gateway 403 as an account auth failure only for gateway accounts", async () => {
  const msg = "API Error: 403 Forbidden — model not granted for this gateway key";
  expect(classify(msg)).toBeNull();
  expect(classifyFor({ cli: "claude", auth: "api" }, msg)).toBe("auth");
  expect(classifyFor({ cli: "claude", auth: "oauth" }, msg)).toBeNull();
  // network-refused 403 stays a network problem, not an account problem
  const net = "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed";
  expect(classifyFor({ cli: "claude", auth: "api" }, net)).toBeNull();
});

test("a gateway 403 cools its account and failover moves to another CLI", async () => {
  await withState(async () => {
    const acct = { cli: "claude", name: "default", dir: "", default: true, auth: "api" as const };
    const msg = "API Error: 403 Forbidden (gateway rejected this key)";
    const kind = classifyFor(acct, msg);
    expect(kind).toBe("auth");
    await reportFailure(acct, kind!, msg, {} as any);
    expect(usable(acct)).toBe(false);
    const next = failoverAccount({ fallbacks: { execution: [{ cli: "claude", model: "" }, { cli: "codex", model: "" }] } } as any, acct, ["claude"], () => true);
    expect(next?.cli).toBe("codex");
    const saved = JSON.parse(readFileSync(STATE, "utf8"));
    expect(saved.accounts["claude-default"]?.cooldown_until).toBeTruthy();
  });
});
