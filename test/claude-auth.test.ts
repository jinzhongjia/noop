import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountEnv, claudeApiEnv } from "../src/accounts";
import { HOME_DIR } from "../src/core";
import { FallbackModel, type Model } from "../src/brain";

test("claudeApiEnv reads the CLI's own settings.json env without rewriting the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-api-"));
  const text = JSON.stringify({ env: { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "https://gateway.example", OTHER: "keep" } });
  writeFileSync(join(dir, "settings.json"), text);
  expect(claudeApiEnv(dir)).toEqual({ ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "https://gateway.example" });
  expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe(text);
  // the old parked underscore fallback account is ignored now
  const parked = mkdtempSync(join(tmpdir(), "noop-api-"));
  writeFileSync(join(parked, "settings.json"), JSON.stringify({ env: { _ANTHROPIC_API_KEY: "parked", _ANTHROPIC_BASE_URL: "https://gw.old" } }));
  expect(claudeApiEnv(parked)).toEqual({});
});

test("a subscription login saved by Noop setup-token receives CLAUDE_CODE_OAUTH_TOKEN", () => {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  const stateFile = join(HOME_DIR, "accounts/state.json");
  const prev = (() => { try { return readFileSync(stateFile, "utf8"); } catch { return null; } })();
  try {
    writeFileSync(stateFile, JSON.stringify({ seq: 0, accounts: { "claude-default": { token: "test-oauth-token" } } }));
    const env = accountEnv({ cli: "claude", name: "default", dir: "", default: true, auth: "oauth" });
    expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token" });
    const apiEnv = accountEnv({ cli: "claude", name: "default", dir: "", default: true, auth: "api" });
    expect(apiEnv).toEqual({});
  } finally {
    if (prev === null) writeFileSync(stateFile, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(stateFile, prev);
  }
});

function model(send: (text: string) => string): Model {
  return { open: async () => ({ send: async (text) => send(text), close() {} }) };
}

test("auth failover replays context and retries the failed turn on the next model", async () => {
  const seen: string[] = [];
  const first = model((t) => { if (t === "next") throw new Error("usage limit"); return "ok"; });
  const second = model((t) => { seen.push(t); return "api reply"; });
  const session = await new FallbackModel([first, second], undefined, (e) => /usage limit/.test(String(e))).open("system");
  await session.send("first");
  expect(await session.send("next")).toBe("api reply");
  expect(seen).toEqual(["first", "next"]);
  session.close();
});

test("an unrelated model error does not spend the next model", async () => {
  let spent = false;
  const session = await new FallbackModel([
    model(() => { throw new Error("model timeout"); }), model(() => { spent = true; return "api"; }),
  ], undefined, (e) => /usage limit/.test(String(e))).open("system");
  await expect(session.send("hello")).rejects.toThrow("model timeout");
  expect(spent).toBe(false);
  session.close();
});
