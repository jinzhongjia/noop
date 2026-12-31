import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_LIGHT_AGENTS, FALLBACK_ROLES, HOME_DIR, P, executionModel, isLightTask, lightAgents, lightChain } from "../src/core";
import { taskAccount } from "../src/accounts";
import { cliCommand } from "../src/runner";
import { saveSettings } from "../src/server";

const STATE = join(HOME_DIR, "accounts", "state.json");

function withState(data: unknown, fn: () => void) {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify(data));
  try {
    fn();
  } finally {
    if (prev === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prev);
  }
}

test("isLightTask honors light agents, explicit light weight/difficulty, hard/heavy overrides and the tier switch", () => {
  const cfg = {} as any;
  expect(lightAgents(cfg)).toEqual([...DEFAULT_LIGHT_AGENTS]);
  for (const agent of ["chief-of-staff", "dispatcher", "ops-watcher"]) expect(isLightTask({ agent }, cfg)).toBe(true);
  expect(isLightTask({ agent: "lead" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "rust-maintainer" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "lead", weight: "light" }, cfg)).toBe(true);
  expect(isLightTask({ agent: "lead", difficulty: "light" }, cfg)).toBe(true);
  expect(isLightTask({ agent: "lead", difficulty: "hard" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "lead", weight: "heavy" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "chief-of-staff", difficulty: "hard" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "chief-of-staff", weight: "heavy" }, cfg)).toBe(false);
  expect(isLightTask({ agent: "chief-of-staff" }, { clis: { light_tier: false } } as any)).toBe(false);
  expect(isLightTask(undefined, cfg)).toBe(false);

  const custom = { clis: { light_agents: ["  reviewer  ", "", "dispatcher"] } } as any;
  expect(lightAgents(custom)).toEqual(["reviewer", "dispatcher"]);
  expect(isLightTask({ agent: "reviewer" }, custom)).toBe(true);
  expect(isLightTask({ agent: "chief-of-staff" }, custom)).toBe(false);
});

test("lightChain derives fast models from the planner chain and honors explicit execution_light", () => {
  const cfg = {
    clis: {
      claude: { model: "claude-sonnet-5-5" },
      devin: { model: "devin/swe-2-1-medium" },
    },
    fallbacks: {
      execution: [
        { cli: "claude", model: "claude-sonnet-5-5" },
        { cli: "devin", model: "devin/swe-2-1-medium" },
      ],
      planner: [
        { cli: "claude", model: "claude-haiku-5-5" },
        { cli: "devin", model: "devin/swe-2-flash-medium" },
      ],
    },
  } as any;
  const light = { agent: "chief-of-staff" };
  expect(lightChain(cfg)).toEqual([
    { cli: "claude", model: "claude-haiku-5-5" },
    { cli: "devin", model: "devin/swe-2-flash-medium" },
  ]);
  expect(executionModel(cfg, "claude", light)).toBe("claude-haiku-5-5");
  expect(executionModel(cfg, "devin", light)).toBe("devin/swe-2-flash-medium");
  // normal tasks keep the execution model unchanged
  expect(executionModel(cfg, "claude")).toBe("claude-sonnet-5-5");
  expect(executionModel(cfg, "devin")).toBe("devin/swe-2-1-medium");
  expect(executionModel(cfg, "claude", { agent: "lead" })).toBe("claude-sonnet-5-5");

  const explicit = {
    ...cfg,
    fallbacks: {
      ...cfg.fallbacks,
      execution_light: [
        { cli: "claude", model: "claude-nano-1" },
        { cli: "claude", model: "claude-haiku-5-5" },
      ],
    },
  } as any;
  expect(lightChain(explicit)).toEqual([{ cli: "claude", model: "claude-nano-1" }]);
  expect(executionModel(explicit, "claude", light)).toBe("claude-nano-1");
  expect(executionModel(explicit, "devin", light)).toBe("devin/swe-2-1-medium");
  expect(executionModel(explicit, "claude")).toBe("claude-sonnet-5-5");
});

test("taskAccount picks Claude for a light task while only the normal model is cooling", () => {
  const cfg = {
    clis: { claude: { model: "claude-sonnet-5-5" } },
    fallbacks: {
      execution: [{ cli: "claude", model: "claude-sonnet-5-5" }],
      planner: [{ cli: "claude", model: "claude-haiku-5-5" }],
    },
  } as any;
  const installed = (cli: string) => cli === "claude";
  withState({
    seq: 0,
    accounts: {
      "claude-default": {
        models: { "claude-sonnet-5-5": { cooldown_until: new Date(Date.now() + 60 * 60_000).toISOString() } },
      },
    },
  }, () => {
    expect(taskAccount(cfg, { agent: "chief-of-staff" }, installed)?.cli).toBe("claude");
    expect(taskAccount(cfg, { agent: "chief-of-staff", cli: "claude" }, installed)?.cli).toBe("claude");
    expect(taskAccount(cfg, { agent: "lead" }, installed)).toBeNull();
  });
});

test("cliCommand passes the resolved light model to Claude", () => {
  const cfg = { clis: { claude: { model: "claude-opus-5-5" } } } as any;
  const cmd = cliCommand("claude", cfg, false, [], { model: "claude-haiku-5-5" });
  expect(cmd).toContain("--model");
  expect(cmd[cmd.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
  const normal = cliCommand("claude", cfg, false, [], {});
  expect(normal[normal.indexOf("--model") + 1]).toBe("claude-opus-5-5");
});

test("saveSettings persists and clears execution_light without touching FALLBACK_ROLES", async () => {
  mkdirSync(P("agents"), { recursive: true });
  const file = P("settings.json");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
  const rolesBefore = [...FALLBACK_ROLES];
  try {
    writeFileSync(file, "{}\n");
    await saveSettings({
      fallbacks: {
        execution: [{ cli: "codex", model: "gpt-6" }],
        execution_light: [
          { cli: "claude", model: "claude-haiku-5-5" },
          { cli: "claude", model: "claude-nano-1" },
          { cli: "bad", model: "x" },
        ],
      },
    });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.fallbacks).toEqual({
      execution: [{ cli: "codex", model: "gpt-6" }],
      execution_light: [{ cli: "claude", model: "claude-haiku-5-5" }],
    });
    expect(FALLBACK_ROLES).toEqual(rolesBefore);
    expect((FALLBACK_ROLES as string[]).includes("execution_light")).toBe(false);

    await saveSettings({ fallbacks: { execution_light: null } });
    const cleared = JSON.parse(readFileSync(file, "utf8"));
    expect(cleared.fallbacks).toEqual({ execution: [{ cli: "codex", model: "gpt-6" }] });
    expect(cleared.fallbacks.execution_light).toBeUndefined();
    expect(FALLBACK_ROLES).toEqual(rolesBefore);
  } finally {
    if (prev !== null) writeFileSync(file, prev);
    else if (existsSync(file)) writeFileSync(file, "{}\n");
  }
});
