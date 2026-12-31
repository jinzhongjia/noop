// The judge must run on a usable account like a task does: with one account per CLI, a quota wall parks that CLI's
// account and the judge still retries it when no usable account is left (other CLIs are handled by the fallback chain).
import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accounts, onAccounts, usable } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";

const STATE = join(HOME_DIR, "accounts", "state.json");
const cfg = {} as any;

beforeEach(() => {
  mkdirSync(P("journal"), { recursive: true });
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
});

test("onAccounts parks the CLI's account when it hits its usage limit", async () => {
  const seen: string[] = [];
  const attempt = async (a: { name: string }) => {
    seen.push(a.name);
    return { result: null, output: "Claude AI usage limit reached" };
  };
  expect(await onAccounts(cfg, "claude", attempt)).toBeNull();
  expect(seen).toEqual(["default"]);
  const [a] = accounts(cfg, "claude");
  expect(usable(a)).toBe(false);
});

test("onAccounts does not try again after a miss that is not an account wall", async () => {
  let calls = 0;
  expect(await onAccounts(cfg, "claude", async () => { calls++; return { result: null, output: "I am not sure." }; })).toBeNull();
  expect(calls).toBe(1);
});

test("onAccounts still tries the first account when every account is parked", async () => {
  await onAccounts(cfg, "claude", async () => ({ result: null, output: "usage limit reached" }));
  let calls = 0;
  expect(await onAccounts(cfg, "claude", async () => { calls++; return { result: 1, output: "" }; })).toBe(1);
  expect(calls).toBe(1);
});
