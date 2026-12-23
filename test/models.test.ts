import { afterAll, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MODEL_REFRESH_MS,
  loadModelCatalog,
  parseAcpSessionModels,
  parseCodexModelPage,
  parseOpencodeModels,
  refreshModelCatalogs,
  type ModelOption,
} from "../src/models";

// app/hub.ts reaches "nsh" only through i18n's language signal; a plain stand-in is enough here
mock.module("nsh", () => ({
  signal: <T>(v: T) => Object.assign(() => v, { set: (n: T) => { v = n; } }),
  localeSettings: () => ({ languages: ["en-US"] }),
}));
const { MODEL_PRESETS, modelOptionsFor } = await import("../app/hub");

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "noop-models-test-"));
  dirs.push(d);
  return d;
};
afterAll(() => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch {} });

test("parseOpencodeModels: one id per line, trimmed and deduped", () => {
  const raw = [
    "opencode-go/beam-contributor",
    "opencode-go/claude-haiku-5-5",
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/deepseek-v4.1-flash-fast",
    "",
    "  opencode-go/deepseek-v4.1-flash  ",
  ].join("\r\n");
  expect(parseOpencodeModels(raw)).toEqual([
    { id: "opencode-go/beam-contributor" },
    { id: "opencode-go/claude-haiku-5-5" },
    { id: "opencode-go/deepseek-v4.1-flash" },
    { id: "opencode-go/deepseek-v4.1-flash-fast" },
  ]);
  expect(parseOpencodeModels("")).toEqual([]);
});

test("parseCodexModelPage: skips hidden entries, keeps display names and next cursor", () => {
  const page = {
    data: [
      { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", hidden: false, isDefault: true },
      { id: "hidden-model", model: "hidden-model", displayName: "Hidden", hidden: true, isDefault: false },
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", hidden: false, isDefault: false },
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "Duplicate", hidden: false, isDefault: false },
    ],
    nextCursor: "cursor-2",
  };
  expect(parseCodexModelPage(page)).toEqual({
    models: [
      { id: "gpt-6.3-astra", name: "GPT-6.3-Astra" },
      { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
    ],
    nextCursor: "cursor-2",
  });
  expect(parseCodexModelPage(JSON.stringify({ data: [], nextCursor: null }))).toEqual({ models: [] });
});

test("parseAcpSessionModels: model select options first, then extra availableModels", () => {
  const session = {
    sessionId: "enshrined-mambo",
    models: {
      availableModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
        { modelId: "gemini-4-neon", name: "Gemini Neon Duplicate" },
        { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
    },
    configOptions: [
      { id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits", name: "Code" }] },
      {
        id: "model", category: "model", type: "select", options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          { value: "gemini-4-neon", name: "Duplicate" },
        ],
      },
    ],
  };
  expect(parseAcpSessionModels(session)).toEqual([
    { id: "gemini-4-neon", name: "Gemini Neon" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "gemini-4-neon-high", name: "Gemini Neon (High)" },
  ]);
  expect(parseAcpSessionModels({})).toEqual([]);
});

const bin = (dir: string, name: string): string => {
  const p = join(dir, "bin", name);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(p, `#!/bin/sh\n# ${name}\n`);
  return p;
};

test("refreshModelCatalogs: skips fresh unchanged CLIs, rediscovers on force / new fingerprint / older than 30 min", async () => {
  const dir = tempDir();
  const file = join(dir, "run", "models.json");
  const paths: Record<string, string> = { codex: bin(dir, "codex"), opencode: bin(dir, "opencode") };
  const which = (cli: string) => paths[cli] ?? null;
  const calls: string[] = [];
  const discover = {
    codex: async (): Promise<ModelOption[]> => { calls.push("codex"); return [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }]; },
    opencode: async (): Promise<ModelOption[]> => { calls.push("opencode"); return [{ id: "opencode-go/deepseek-v4.1-flash" }]; },
    devin: async (): Promise<ModelOption[]> => { calls.push("devin"); return []; },
    agy: async (): Promise<ModelOption[]> => { calls.push("agy"); return []; },
  };
  const base = Date.parse("2026-12-23T00:00:00Z");
  let now = base;
  const opts = { which, now: () => now, discover };

  const first = await refreshModelCatalogs(file, opts);
  expect(first).toEqual([
    { cli: "codex", count: 1 },
    { cli: "opencode", count: 1 },
  ]);
  expect(calls).toEqual(["codex", "opencode"]);
  expect(loadModelCatalog(file)).toEqual({
    codex: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }],
    opencode: [{ id: "opencode-go/deepseek-v4.1-flash" }],
  });

  // same fingerprint and younger than MODEL_REFRESH_MS: no discovery
  now = base + MODEL_REFRESH_MS - 1;
  const fresh = await refreshModelCatalogs(file, opts);
  expect(fresh).toEqual([{ cli: "codex", count: 1 }, { cli: "opencode", count: 1 }]);
  expect(calls).toEqual(["codex", "opencode"]);

  // 30 minutes old: rediscover
  now = base + MODEL_REFRESH_MS;
  await refreshModelCatalogs(file, opts);
  expect(calls).toEqual(["codex", "opencode", "codex", "opencode"]);

  // force ignores freshness
  now = base + MODEL_REFRESH_MS + 1;
  await refreshModelCatalogs(file, { ...opts, force: true });
  expect(calls).toEqual(["codex", "opencode", "codex", "opencode", "codex", "opencode"]);

  // fingerprint changed: only the changed CLI is rediscovered
  calls.length = 0;
  paths.codex = bin(dir, "codex-new");
  await refreshModelCatalogs(file, { ...opts, now: () => now });
  expect(calls).toEqual(["codex"]);
});

test("refreshModelCatalogs: skips CLIs that are not installed", async () => {
  const dir = tempDir();
  const file = join(dir, "run", "models.json");
  const codex = bin(dir, "codex");
  const calls: string[] = [];
  const discover = {
    codex: async (): Promise<ModelOption[]> => { calls.push("codex"); return [{ id: "gpt-6.3-astra" }]; },
    opencode: async (): Promise<ModelOption[]> => { calls.push("opencode"); return [{ id: "x" }]; },
    devin: async (): Promise<ModelOption[]> => { calls.push("devin"); return [{ id: "y" }]; },
    agy: async (): Promise<ModelOption[]> => { calls.push("agy"); return [{ id: "z" }]; },
  };
  const results = await refreshModelCatalogs(file, {
    which: (cli) => cli === "codex" ? codex : null,
    now: () => Date.parse("2026-12-23T00:00:00Z"),
    discover,
  });
  expect(calls).toEqual(["codex"]);
  expect(results).toEqual([{ cli: "codex", count: 1 }]);
  expect(Object.keys(loadModelCatalog(file))).toEqual(["codex"]);
});

test("refreshModelCatalogs: keeps previous models and records error on failure", async () => {
  const dir = tempDir();
  const file = join(dir, "run", "models.json");
  const codex = bin(dir, "codex");
  let now = Date.parse("2026-12-23T00:00:00Z");
  let fail = false;
  const discover = {
    codex: async (): Promise<ModelOption[]> => {
      if (fail) throw new Error("codex not logged in");
      return [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }];
    },
  };
  const opts = { which: (cli: string) => cli === "codex" ? codex : null, now: () => now, discover };
  await refreshModelCatalogs(file, opts);
  fail = true;
  now += 1000;
  const failed = await refreshModelCatalogs(file, { ...opts, force: true });
  expect(failed).toEqual([{ cli: "codex", count: 1, error: "codex not logged in" }]);
  expect(loadModelCatalog(file).codex).toEqual([{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }]);
  const entry = JSON.parse(readFileSync(file, "utf8")).codex;
  expect(entry.error).toBe("codex not logged in");
  expect(entry.at).toBe(new Date(now).toISOString());
  // a later successful refresh clears the error
  fail = false;
  await refreshModelCatalogs(file, { ...opts, force: true });
  expect(JSON.parse(readFileSync(file, "utf8")).codex.error).toBeUndefined();
});

test("refreshModelCatalogs: maxStale 1 picks never-discovered first, then the oldest stale CLI", async () => {
  const dir = tempDir();
  const file = join(dir, "run", "models.json");
  const paths: Record<string, string> = {};
  for (const cli of ["codex", "opencode", "devin", "agy"]) paths[cli] = bin(dir, cli);
  const base = Date.parse("2026-12-23T00:00:00Z");
  let now = base;
  const calls: string[] = [];
  const discover = Object.fromEntries(["codex", "opencode", "devin", "agy"].map((cli) => [
    cli,
    async (): Promise<ModelOption[]> => { calls.push(cli); return [{ id: `${cli}-model` }]; },
  ]));
  const which = (cli: string) => paths[cli] ?? null;
  await refreshModelCatalogs(file, { which, now: () => now, discover });
  expect(calls).toEqual(["codex", "opencode", "devin", "agy"]);

  // stagger cache ages: agy never discovered; opencode is the oldest existing timestamp
  const cache = JSON.parse(readFileSync(file, "utf8"));
  cache.codex.at = new Date(base - 20 * 60_000).toISOString();
  cache.opencode.at = new Date(base - 40 * 60_000).toISOString();
  cache.devin.at = new Date(base - 10 * 60_000).toISOString();
  delete cache.agy;
  writeFileSync(file, JSON.stringify(cache));

  calls.length = 0;
  now = base;
  // agy is not in the cache: never-discovered sorts first
  await refreshModelCatalogs(file, { which, now: () => now, discover, maxStale: 1 });
  expect(calls).toEqual(["agy"]);

  // now the oldest timestamp (opencode, 40 min) is picked alone
  calls.length = 0;
  now = base + 60_000;
  await refreshModelCatalogs(file, { which, now: () => now, discover, maxStale: 1 });
  expect(calls).toEqual(["opencode"]);
});

test("modelOptionsFor: unions machines, dedupes ids with the first name, then appends unlisted presets", () => {
  const hosts: { models?: Record<string, { id: string; name?: string }[]> }[] = [
    {
      models: {
        codex: [
          { id: "gpt-6.3-astra", name: "GPT-6.3-Astra" },
          { id: "gpt-dup", name: "First" },
          { id: "gpt-shared", name: "Host A" },
        ],
      },
    },
    {
      models: {
        codex: [
          { id: "gpt-dup", name: "Second" },
          { id: "gpt-paged", name: "GPT Paged" },
          { id: "gpt-shared", name: "Host B" },
        ],
        opencode: [{ id: "opencode-go/deepseek-v4.1-flash" }],
      },
    },
  ];
  expect(modelOptionsFor("codex", hosts)).toEqual([
    { id: "gpt-6.3-astra", name: "GPT-6.3-Astra" },
    { id: "gpt-dup", name: "First" },
    { id: "gpt-shared", name: "Host A" },
    { id: "gpt-paged", name: "GPT Paged" },
    { id: "gpt-6-luna" },
  ]);
  expect(modelOptionsFor("opencode", hosts)).toEqual([{ id: "opencode-go/deepseek-v4.1-flash" }]);
  expect(modelOptionsFor("claude", [])).toEqual(MODEL_PRESETS.claude.map((id) => ({ id })));
  expect(modelOptionsFor("devin", [{ models: { devin: [{ id: "swe-2-flash-medium", name: "SWE-2 Flash Medium" }] } }])).toEqual([
    { id: "swe-2-flash-medium", name: "SWE-2 Flash Medium" },
    { id: "swe-2-flash-high" },
  ]);
});

test("loadModelCatalog returns {} for missing or malformed files", () => {
  const dir = tempDir();
  expect(loadModelCatalog(join(dir, "missing.json"))).toEqual({});
  const file = join(dir, "bad.json");
  writeFileSync(file, "{not json");
  expect(loadModelCatalog(file)).toEqual({});
  writeFileSync(file, JSON.stringify({ codex: { models: "nope" }, opencode: { models: [{ id: "a" }] } }));
  expect(loadModelCatalog(file)).toEqual({ opencode: [{ id: "a" }] });
});
