import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { P, readMemory, stripJudgeSections } from "../src/core";
import { buildPrompt, cliCommand, supportsResume } from "../src/runner";

const saved = new Map<string, string | null>();
const remember = (p: string) => { if (!saved.has(p)) saved.set(p, existsSync(p) ? readFileSync(p, "utf8") : null); };
const restore = () => {
  for (const [p, text] of saved) {
    if (text === null) rmSync(p, { force: true });
    else writeFileSync(p, text);
  }
  saved.clear();
};

beforeAll(() => {
  mkdirSync(P("agents"), { recursive: true });
  mkdirSync(P("memory"), { recursive: true });
});

afterAll(restore);

test("buildPrompt orders the static prefix before semi-static and per-run dynamic sections", () => {
  const limits = { totalMinutes: 30, workMinutes: 20, checkpointMinutes: 10, checkpointAt: "2026-01-01T00:20:00.000Z", hardAt: "2026-01-01T00:30:00.000Z" };
  const p = buildPrompt({ id: "T-OPT", title: "ordering", agent: "lead", priority: "normal", source: "owner" }, "task body", {} as any, "RESOURCE-NOTE-MARKER", limits);
  const at = (s: string) => {
    const i = p.indexOf(s);
    expect(i).toBeGreaterThanOrEqual(0);
    return i;
  };
  expect(at("# Your profile")).toBeLessThan(at("# Fleet-wide policy"));
  expect(at("# Fleet-wide policy")).toBeLessThan(at("# Output contract"));
  expect(at("# Output contract")).toBeLessThan(at("# Interactive cards (optional)"));
  expect(at("# Output contract")).toBeLessThan(at("# External signature (MANDATORY)"));
  expect(at("# External signature (MANDATORY)")).toBeLessThan(at("# Fleet roster (for follow-up routing)"));
  expect(at("# Fleet roster (for follow-up routing)")).toBeLessThan(at("# Owner profile & principles"));
  expect(at("# Owner profile & principles")).toBeLessThan(at("# Your memory"));
  expect(at("# Your memory")).toBeLessThan(at("# Owner decision precedents"));
  expect(at("# Owner decision precedents")).toBeLessThan(at("# Channels (work topics the owner can drill into)"));
  expect(at("# Channels")).toBeLessThan(at("# Recent fleet journal"));
  expect(at("# Recent fleet journal")).toBeLessThan(at("RESOURCE-NOTE-MARKER"));
  expect(at("RESOURCE-NOTE-MARKER")).toBeLessThan(at("# Run deadline"));
  expect(at("# Run deadline")).toBeLessThan(at("# Task T-OPT: ordering"));
  expect(p).toContain("End your final reply with the single fenced ```json result block specified in # Output contract above.");
  expect(p).toContain("task body");
});

test("stripJudgeSections removes judge calibration blocks for execution prompts while judge memory keeps them", () => {
  const principles = join(P("memory"), "principles.md");
  const judge = join(P("memory"), "judge.md");
  remember(principles); remember(judge);
  writeFileSync(principles, "# Principles\n\n## Judge calibration\nSECRET-JUDGE-RULE\n\n## General\nKEEP-GENERAL-RULE\n");
  writeFileSync(judge, "JUDGE-ONLY-MEMORY\n");
  expect(stripJudgeSections("a\n## Judge rules\nhidden\n## Visible\nshown")).not.toContain("hidden");
  const exec = readMemory();
  expect(exec).not.toContain("SECRET-JUDGE-RULE");
  expect(exec).not.toContain("JUDGE-ONLY-MEMORY");
  expect(exec).toContain("KEEP-GENERAL-RULE");
  expect(exec).toContain("judge calibration sections omitted");
  expect(exec).toContain("judge.md");
  const judgeView = readMemory("", { forJudge: true });
  expect(judgeView).toContain("SECRET-JUDGE-RULE");
  expect(judgeView).toContain("JUDGE-ONLY-MEMORY");
  const prompt = buildPrompt({ id: "T-OPT2", title: "judge hidden", agent: "lead" }, "body", {} as any);
  expect(prompt).not.toContain("SECRET-JUDGE-RULE");
  expect(prompt).not.toContain("JUDGE-ONLY-MEMORY");
});

test("assigned channels use the compact channel note instead of the full prompt", () => {
  const compact = buildPrompt({ id: "T-OPT3", title: "channels", agent: "lead", channels: "omamail" }, "body", {} as any);
  expect(compact).toContain("# Channels\nAssigned: omamail. Keep these unless work belongs elsewhere");
  expect(compact).not.toContain("In the result JSON, set \"channels\"");
  const full = buildPrompt({ id: "T-OPT4", title: "channels", agent: "lead" }, "body", {} as any);
  expect(full).toContain("# Channels (work topics the owner can drill into)");
});

test("Claude system prompt file flag is generated and omitted when resuming a session", () => {
  const cmd = cliCommand("claude", {} as any, false, [], { systemPromptFile: "/tmp/rules.md" });
  expect(cmd).toContain("--append-system-prompt-file");
  expect(cmd[cmd.indexOf("--append-system-prompt-file") + 1]).toBe("/tmp/rules.md");
  const resumed = cliCommand("claude", {} as any, false, [], { systemPromptFile: "/tmp/rules.md", resumeSessionId: "sess-1" });
  expect(resumed).toContain("--resume");
  expect(resumed[resumed.indexOf("--resume") + 1]).toBe("sess-1");
  expect(resumed).not.toContain("--append-system-prompt-file");
  const custom = cliCommand("claude", { clis: { claude: { command: ["my-claude"] } } } as any, false, [], { systemPromptFile: "/tmp/rules.md" });
  expect(custom).toEqual(["my-claude"]);
  expect(supportsResume("claude")).toBe(true);
  expect(supportsResume("opencode")).toBe(true);
  expect(supportsResume("codex")).toBe(true);
  expect(supportsResume("devin")).toBe(false);
});
