import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanFallbackSteps, executionClis, executionModel, HOME_DIR, P, roleChain } from "../src/core";
import { failoverAccount, onAccounts, reportFailure, usable } from "../src/accounts";
import { ChatBrainModel, ClaudeProcessModel, OneShotCliModel } from "../src/brain";
import { saveSettings } from "../src/server";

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

test("cleanFallbackSteps validates, trims, rejects bad models, and deduplicates", () => {
  expect(cleanFallbackSteps([{ cli: "codex", model: " gpt-6-luna " }, { cli: "bad", model: "x" }, { cli: "claude", model: "bad model!" }, { cli: "codex", model: "gpt-6-luna" }])).toEqual([
    { cli: "codex", model: "gpt-6-luna" },
  ]);
  expect(cleanFallbackSteps([{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "claude", model: "claude-sonnet-5-5" }], { uniqueCli: true })).toEqual([
    { cli: "claude", model: "claude-haiku-5-5" },
  ]);
  expect(cleanFallbackSteps([{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "claude", model: "claude-sonnet-5-5" }])).toEqual([
    { cli: "claude", model: "claude-haiku-5-5" },
    { cli: "claude", model: "claude-sonnet-5-5" },
  ]);
  expect(cleanFallbackSteps([{ cli: "invalid", model: "x" }])).toBeNull();
  expect(cleanFallbackSteps([])).toBeNull();
});

test("roleChain, executionClis, and executionModel honor legacy config and custom fallbacks", () => {
  const legacy = {
    clis: { preference: ["codex", "claude"], codex: { model: "gpt-5" }, claude: { model: "claude-sonnet-5-5" } },
    router: { cli: "codex", model: "gpt-6-luna", fallback: ["gpt-6-pro"] },
    judge: { cli: "agy", model: "gemini-pro" },
  };
  expect(executionClis(legacy)).toEqual(["codex", "claude", "agy", "opencode", "devin"]);
  expect(executionModel(legacy, "codex")).toBe("gpt-5");
  expect(executionModel(legacy, "claude")).toBe("claude-sonnet-5-5");
  expect(roleChain(legacy, "chat").slice(0, 3)).toEqual([
    { cli: "codex", model: "gpt-6-luna" },
    { cli: "codex", model: "gpt-6-pro" },
    { cli: "claude", model: "claude-haiku-5-5" },
  ]);
  expect(roleChain(legacy, "planner")[0]).toEqual({ cli: "codex", model: "gpt-6-luna" });
  expect(roleChain(legacy, "judge")[0]).toEqual({ cli: "agy", model: "gemini-pro" });

  const custom = {
    ...legacy,
    fallbacks: {
      execution: [{ cli: "agy", model: "" }, { cli: "opencode", model: "o1" }],
      chat: [{ cli: "devin", model: "d1" }, { cli: "codex", model: "" }],
    },
  };
  expect(executionClis(custom)).toEqual(["agy", "opencode"]);
  // explicit empty model on a custom execution entry means CLI default, not legacy model
  expect(executionModel(custom, "agy")).toBe("");
  expect(executionModel(custom, "opencode")).toBe("o1");
  expect(executionModel(custom, "codex")).toBe("gpt-5");
  expect(roleChain(custom, "chat")).toEqual([
    { cli: "devin", model: "d1" },
    { cli: "codex", model: "" },
  ]);
});

test("failoverAccount respects custom fallbacks.execution order and omits excluded CLIs", () => {
  const cfg = {
    accounts: [
      { cli: "claude", name: "a", dir: "/tmp/a" },
      { cli: "codex", name: "b", dir: "/tmp/b" },
      { cli: "agy", name: "c", dir: "/tmp/c" },
      { cli: "opencode", name: "d", dir: "/tmp/d" },
    ],
    fallbacks: {
      execution: [{ cli: "claude", model: "" }, { cli: "opencode", model: "" }],
    },
  };
  const all = () => true;
  expect(failoverAccount(cfg, { cli: "claude", name: "a", dir: "" }, ["claude"], all)?.cli).toBe("opencode");
  expect(failoverAccount(cfg, { cli: "claude", name: "a", dir: "" }, ["claude"], (c) => c !== "opencode")).toBeNull();
  // accounts this run already tried are skipped, so a broken CLI cannot be picked again
  expect(failoverAccount(cfg, { cli: "claude", name: "a", dir: "" }, ["claude"], all, undefined, (a) => a.cli === "opencode")).toBeNull();
  const base = { accounts: cfg.accounts };
  expect(failoverAccount(base, { cli: "claude", name: "a", dir: "" }, ["claude"], all, undefined, (a) => a.cli === "codex")?.cli).toBe("agy");
  expect(failoverAccount(base, { cli: "claude", name: "a", dir: "" }, ["claude"], all, undefined, (a) => a.cli !== "claude")).toBeNull();
});

test("onAccounts skips cooling accounts immediately when onlyUsable is true", async () => {
  await withState({
    seq: 0,
    accounts: { "claude-cool": { cooldown_until: new Date(Date.now() + 60_000).toISOString() } },
  }, async () => {
    let calls = 0;
    const res = await onAccounts(
      { accounts: [{ cli: "claude", name: "cool", dir: "/tmp/c" }] },
      "claude",
      async () => { calls++; return { result: "ok", output: "" }; },
      { onlyUsable: true },
    );
    expect(res).toBeNull();
    expect(calls).toBe(0);
  });
});

test("saveSettings validates fallbacks and deletes null reset entries", async () => {
  mkdirSync(P("agents"), { recursive: true });
  const file = P("settings.json");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
  try {
    writeFileSync(file, "{}\n");
    await saveSettings({
      fallbacks: {
        chat: [{ cli: "codex", model: "gpt-6-luna" }, { cli: "invalid", model: "x" }],
        execution: [{ cli: "agy", model: "" }, { cli: "agy", model: "dup" }],
        unknown: [{ cli: "claude", model: "" }],
      },
    });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.fallbacks).toEqual({
      chat: [{ cli: "codex", model: "gpt-6-luna" }],
      execution: [{ cli: "agy", model: "" }],
    });
    await saveSettings({ fallbacks: { chat: null } });
    const afterChatReset = JSON.parse(readFileSync(file, "utf8"));
    expect(afterChatReset.fallbacks).toEqual({ execution: [{ cli: "agy", model: "" }] });
    await saveSettings({ fallbacks: { execution: null } });
    const afterAllReset = JSON.parse(readFileSync(file, "utf8"));
    expect(afterAllReset.fallbacks).toBeUndefined();
  } finally {
    if (prev !== null) writeFileSync(file, prev);
    else if (existsSync(file)) writeFileSync(file, "{}\n");
  }
});

test("OneShotCliModel replays history across turns and classifies quota failures", async () => {
  const prompts: string[] = [];
  const model = new OneShotCliModel({
    cli: "codex",
    model: "gpt-6-luna",
    timeoutMs: 5000,
    account: { cli: "codex", name: "test-os", dir: "" },
    cfg: {},
    run: async (o) => {
      prompts.push(o.prompt);
      if (prompts.length === 1) return { out: '{"calls":[],"reply":"first"}', err: "", exitCode: 0, timedOut: false };
      return { out: '{"calls":[],"reply":"second"}', err: "", exitCode: 0, timedOut: false };
    },
  });
  const conv = await model.open("SYS");
  expect(await conv.send("hi")).toBe('{"calls":[],"reply":"first"}');
  expect(await conv.send("next")).toBe('{"calls":[],"reply":"second"}');
  expect(prompts[1]).toContain("User:\nhi");
  expect(prompts[1]).toContain('Assistant:\n{"calls":[],"reply":"first"}');
  expect(prompts[1]).toContain("# User message\nnext");

  await withState({ seq: 0, accounts: {} }, async () => {
    const failing = new OneShotCliModel({
      cli: "codex",
      model: "gpt-6-luna",
      timeoutMs: 5000,
      account: { cli: "codex", name: "quota-os", dir: "" },
      cfg: {},
      run: async () => ({ out: "", err: "rate limit exceeded, try again in 10m", exitCode: 1, timedOut: false }),
    });
    const c2 = await failing.open("SYS");
    await expect(c2.send("ping")).rejects.toThrow("quota");
    const state = JSON.parse(readFileSync(STATE, "utf8"));
    expect(state.accounts["codex-quota-os"]?.cooldown_until).toBeTruthy();
  });
});

test("ChatBrainModel skips cooling Claude accounts, falls back across CLIs, replays turns, and reloads config live", async () => {
  await withState({
    seq: 0,
    accounts: { "claude-cb-c": { cooldown_until: new Date(Date.now() + 60_000).toISOString() } },
  }, async () => {
    const calls: string[] = [];
    let cfg: Record<string, any> = {
      accounts: [
        { cli: "claude", name: "cb-c", dir: "/tmp/cb-c" },
        { cli: "codex", name: "cb-x", dir: "/tmp/cb-x" },
        { cli: "agy", name: "cb-a", dir: "/tmp/cb-a" },
      ],
      fallbacks: {
        chat: [
          { cli: "claude", model: "claude-haiku-5-5" },
          { cli: "codex", model: "gpt-6-luna" },
          { cli: "agy", model: "gemini-fast" },
        ],
      },
    };
    const model = new ChatBrainModel({
      load: () => cfg,
      which: () => true,
      run: async (o) => {
        calls.push(`${o.cli}:${o.model}`);
        if (o.cli === "codex" && o.prompt.includes("turn2")) {
          return { out: "", err: "HTTP 429 usage limit", exitCode: 1, timedOut: false };
        }
        return { out: `{"calls":[],"reply":"from-${o.cli}"}`, err: "", exitCode: 0, timedOut: false };
      },
    });
    const conv = await model.open("SYS");
    expect(await conv.send("turn1")).toBe('{"calls":[],"reply":"from-codex"}');
    expect(await conv.send("turn2")).toBe('{"calls":[],"reply":"from-agy"}');
    expect(calls).toEqual(["codex:gpt-6-luna", "codex:gpt-6-luna", "agy:gemini-fast", "agy:gemini-fast"]);

    // Live config reload without recreating ChatBrainModel
    calls.length = 0;
    cfg = {
      ...cfg,
      fallbacks: { chat: [{ cli: "agy", model: "gemini-2" }] },
    };
    const conv2 = await model.open("SYS");
    expect(await conv2.send("hello")).toBe('{"calls":[],"reply":"from-agy"}');
    expect(calls).toEqual(["agy:gemini-2"]);
  });
});

test("transient overload cools only the failed model for ~3m, leaving sibling models usable", async () => {
  const acct = { cli: "claude", name: "ov-c", dir: "/tmp/ov-c" };
  await withState({ seq: 0, accounts: {} }, async () => {
    const t0 = Date.now();
    await reportFailure(acct, "quota", "API Error: 529 overloaded", {}, { model: "claude-haiku-5-5" });
    expect(usable(acct, "claude-haiku-5-5")).toBe(false);
    expect(usable(acct, "claude-sonnet-5-5")).toBe(true);
    expect(usable(acct)).toBe(true);
    const st = JSON.parse(readFileSync(STATE, "utf8")).accounts["claude-ov-c"];
    const until = Date.parse(st.models["claude-haiku-5-5"].cooldown_until);
    expect(until - t0).toBeGreaterThan(2 * 60_000);
    expect(until - t0).toBeLessThan(5 * 60_000);
    expect(st.cooldown_until).toBeUndefined();
  });
});

test("multi-model CLI (agy) quota error cools only that model", async () => {
  const acct = { cli: "agy", name: "mm-a", dir: "/tmp/mm-a" };
  await withState({ seq: 0, accounts: {} }, async () => {
    await reportFailure(acct, "quota", "RESOURCE_EXHAUSTED (code 429): quota exceeded", {}, { model: "gemini-3-pro" });
    expect(usable(acct, "gemini-3-pro")).toBe(false);
    expect(usable(acct, "claude-sonnet-4-5")).toBe(true);
    expect(usable(acct)).toBe(true);
  });
});

test("ClaudeProcessModel captures stderr on early exit so quota/auth failures are classified", async () => {
  const sh = new ClaudeProcessModel("", "sh", 5000, undefined);
  // override spawn to run a tiny script that writes a quota error to stderr and exits 1
  (sh as any).spawn = () => {
    const proc = Bun.spawn(["sh", "-c", "echo 'API Error: 429 rate limit exceeded' >&2; exit 1"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return { proc, system: "SYS" };
  };
  const conv = await sh.open("SYS");
  try {
    await expect(conv.send("hi")).rejects.toThrow(/429 rate limit exceeded/);
  } finally {
    conv.close();
  }
});

test("ClaudeProcessModel still reports the real error when the stdin write hits EPIPE (Linux)", async () => {
  const sh = new ClaudeProcessModel("", "sh", 5000, undefined);
  // override spawn to run a tiny script that writes a quota error to stderr and exits 1
  (sh as any).spawn = () => {
    const proc = Bun.spawn(["sh", "-c", "echo 'API Error: 429 rate limit exceeded' >&2; exit 1"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Linux throws EPIPE from write() once the child is gone; macOS does not. Force it so the test is not timing dependent.
    const stdin = { write: () => { throw Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" }); }, flush() {}, end() {} };
    return { proc: { stdin, stdout: proc.stdout, stderr: proc.stderr, kill: () => proc.kill() } as any, system: "SYS" };
  };
  const conv = await sh.open("SYS");
  try {
    await expect(conv.send("hi")).rejects.toThrow(/429 rate limit exceeded/);
  } finally {
    conv.close();
  }
});
