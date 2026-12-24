import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const mem = async (name: string) => {
  const core = await import("../src/core");
  const f = core.P("agents", name, "memory.md");
  rmSync(dirname(f), { recursive: true, force: true });
  return { core, f };
};
const archives = (f: string) => readdirSync(dirname(f)).filter((n) => n.startsWith("memory-archive-")).map((n) => readFileSync(join(dirname(f), n), "utf8")).join("\n");

test("remember: a repeat (case/punctuation aside) only refreshes the date, original text stays", async () => {
  const { core, f } = await mem("dedupe-test");
  core.remember("dedupe-test", ["Use bun test, not jest."], "T-1");
  writeFileSync(f, readFileSync(f, "utf8").replace(/\d{4}-\d{2}-\d{2}/, "2020-01-01"));
  core.remember("dedupe-test", ["use  BUN test not jest", "A second one", "a second one!"], "T-2");
  const body = readFileSync(f, "utf8");
  expect(body.match(/^- /gm)?.length).toBe(2);
  expect(body).toContain(`- Use bun test, not jest. _(T-1, ${core.today()})_`);
  expect(body).toContain("- A second one _(T-2");
  rmSync(dirname(f), { recursive: true, force: true });
});

test("remember: distinct CJK lessons are not collapsed", async () => {
  const { core, f } = await mem("dedupe-cjk");
  core.remember("dedupe-cjk", ["合并前先真测", "合并前先看 CI"], "T-1");
  expect(readFileSync(f, "utf8").match(/^- /gm)?.length).toBe(2);
  rmSync(dirname(f), { recursive: true, force: true });
});

test("ttl lessons expire into the archive with their original text", async () => {
  const { core, f } = await mem("ttl-test");
  core.remember("ttl-test", ["[ttl 7d] release freeze this week", "keep forever"], "T-1");
  expect(readFileSync(f, "utf8")).toContain("- release freeze this week _(T-1, " + core.today() + ", ttl 7d)_");
  expect(core.archiveExpiredLessons(f, "t", core.today())).toEqual([]); // not due yet
  const old = readFileSync(f, "utf8").replace(core.today(), "2020-01-01");
  writeFileSync(f, old);
  core.remember("ttl-test", ["another"], "T-2"); // any write sweeps expired ones
  const body = readFileSync(f, "utf8");
  expect(body).not.toContain("release freeze");
  expect(body).toContain("keep forever"); // no ttl on it... but its date was also changed
  expect(archives(f)).toContain("- release freeze this week _(T-1, 2020-01-01, ttl 7d)_");
  rmSync(dirname(f), { recursive: true, force: true });
});

test("consolidation preview does not mutate; applying archives originals; a cluster without replacement aborts", async () => {
  const { core, f } = await mem("consolidate-test");
  core.remember("consolidate-test", ["Run tests before merging", "Always test before merge", "Unrelated"], "T-1");
  const before = readFileSync(f, "utf8");
  const plan = [{ remove: ["Run tests before merging", "Always test before merge"], replacement: "Run the tests locally before any merge" }];
  const dry = core.consolidateMemory(f, plan, "evolve", { dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.removed.length).toBe(2);
  expect(readFileSync(f, "utf8")).toBe(before);
  expect(archives(f)).toBe("");

  const bad = core.consolidateMemory(f, [{ remove: ["Unrelated"] }], "evolve");
  expect(bad.ok).toBe(false);
  expect(bad.errors[0]).toContain("without a synthesized replacement");
  const typo = core.consolidateMemory(f, [{ remove: ["Run tests before merging", "nope"], replacement: "x" }], "evolve");
  expect(typo.ok).toBe(false);
  expect(readFileSync(f, "utf8")).toBe(before); // all-or-nothing

  const real = core.consolidateMemory(f, plan, "evolve");
  expect(real.ok).toBe(true);
  const after = readFileSync(f, "utf8");
  expect(after).toContain("Run the tests locally before any merge");
  expect(after).toContain("Unrelated");
  expect(after).not.toContain("Always test before merge");
  expect(archives(f)).toContain("Always test before merge");
  rmSync(dirname(f), { recursive: true, force: true });
});
