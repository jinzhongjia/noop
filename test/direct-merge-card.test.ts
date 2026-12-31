import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { P, journal, readDoc, writeDoc } from "../src/core";
import { closeDecision, openDecision, parseDirectAction, tryDirectAction } from "../src/decisions";

const cfg = { github: { default_merge_method: "squash" } } as any;
const head = "a".repeat(40);
const action = { kind: "pr_merge" as const, repo: "acme/repo", pr: 12, head };

beforeEach(() => {
  for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox", "tasks/done", "journal", "memory"]) rmSync(P(d), { recursive: true, force: true });
  for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox", "tasks/done", "journal", "memory"]) mkdirSync(P(d), { recursive: true });
});
afterAll(() => {
  for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox", "tasks/done"]) rmSync(P(d), { recursive: true, force: true });
});

function card(tid: string, a: any, answer = "A"): string {
  writeDoc(P("tasks", "blocked", `${tid}.md`), { id: tid, title: "merge PR", agent: "lead", source: "owner" }, "work");
  const id = openDecision({ id: tid, agent: "lead", source: "owner" }, {
    status: "needs_decision", summary: "PR https://github.com/acme/repo/pull/12 is green", question: "Merge acme/repo #12?",
    recommendation: "A", options: ["A: merge", "B: wait"], action: a,
  } as any, "h");
  closeDecision(id, answer, "owner(chat)");
  return id;
}

test("a clean A answer merges directly and completes the task with zero AI wakeups", async () => {
  const id = card("T-8601", action);
  const calls: string[][] = [];
  const r = await tryDirectAction(id, "A", cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(true);
  expect(r.completed).toBe(true);
  expect(r.summary).toContain("acme/repo#12");
  expect(calls).toEqual([["pr", "merge", "12", "-R", "acme/repo", "--squash", "--match-head-commit", head]]);
  expect(existsSync(P("tasks", "inbox", "T-8601.md"))).toBe(false);
  const done = readDoc(P("tasks", "done", "T-8601.md"));
  expect(done.meta.status).toBe("done");
  expect(done.body).toContain("direct-merge");
  expect(readFileSync(P("journal", `${new Date().toLocaleDateString("sv-SE")}.md`), "utf8")).toContain("✅");
  expect(parseDirectAction(readDoc(P("decisions", "closed", `${id}.md`)).meta)?.repo).toBe("acme/repo");
});

test("B does not merge", async () => {
  const id = card("T-8602", action, "B");
  const calls: string[][] = [];
  const r = await tryDirectAction(id, "B", cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(false);
  expect(calls).toEqual([]);
  expect(existsSync(P("tasks", "inbox", "T-8602.md"))).toBe(true);
});

test("conditional free text does not direct-merge", async () => {
  const id = card("T-8603", action, "A, fix typo first");
  const calls: string[][] = [];
  const r = await tryDirectAction(id, "A, fix typo first", cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(false);
  expect(calls).toEqual([]);
  expect(existsSync(P("tasks", "inbox", "T-8603.md"))).toBe(true);
});

test("done_after false merges and keeps the task queued for post-merge steps", async () => {
  const id = card("T-8604", { ...action, done_after: false });
  const calls: string[][] = [];
  const r = await tryDirectAction(id, "A", cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(true);
  expect(r.completed).toBe(false);
  expect(calls).toHaveLength(1);
  expect(existsSync(P("tasks", "done", "T-8604.md"))).toBe(false);
  const queued = readDoc(P("tasks", "inbox", "T-8604.md"));
  expect(queued.body).toContain("Do not merge it again");
});

test("a gh pr merge error falls back to tasks/inbox with the exact error note", async () => {
  const id = card("T-8605", action);
  const r = await tryDirectAction(id, "A", cfg, "h", async () => ({ code: 1, err: "head SHA mismatch: expected aaaa" }));
  expect(r.handled).toBe(false);
  expect(r.error).toContain("head SHA mismatch: expected aaaa");
  const queued = readDoc(P("tasks", "inbox", "T-8605.md"));
  expect(queued.meta.gate_override).toBe(id);
  expect(queued.body).toContain("head SHA mismatch: expected aaaa");
  expect(existsSync(P("tasks", "done", "T-8605.md"))).toBe(false);
});

test("an invalid head SHA is ignored safely", async () => {
  writeDoc(P("tasks", "blocked", "T-8606.md"), { id: "T-8606", title: "merge PR", agent: "lead" }, "work");
  const id = openDecision({ id: "T-8606", agent: "lead" }, {
    status: "needs_decision", summary: "ctx", question: "Merge acme/repo #12?", recommendation: "A", options: ["A: merge", "B: wait"],
    action: { ...action, head: "not-a-sha" },
  } as any, "h");
  expect(readDoc(P("decisions", "open", `${id}.md`)).meta.action).toBeUndefined();
  closeDecision(id, "A", "owner(chat)");
  const calls: string[][] = [];
  const r = await tryDirectAction(id, "A", cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(false);
  expect(calls).toEqual([]);
  expect(parseDirectAction({ action: JSON.stringify({ ...action, head: "short" }) })).toBeNull();
});

test("verbatim option button text with words like and/comma still direct-merges", async () => {
  const opts = "A: squash merge, then close branch and notify | B: wait";
  writeDoc(P("tasks", "blocked", "T-8607.md"), { id: "T-8607", title: "merge PR", agent: "lead", source: "owner" }, "work");
  const id = openDecision({ id: "T-8607", agent: "lead", source: "owner" }, {
    status: "needs_decision", summary: "PR ready", question: "Merge acme/repo #12?", recommendation: "A", options: opts.split(" | "), action,
  } as any, "h");
  const answer = "A: squash merge, then close branch and notify";
  closeDecision(id, answer, "owner(chat)");
  const calls: string[][] = [];
  const r = await tryDirectAction(id, answer, cfg, "h", async (args) => { calls.push(args); return { code: 0 }; });
  expect(r.handled).toBe(true);
  expect(r.completed).toBe(true);
  expect(calls).toEqual([["pr", "merge", "12", "-R", "acme/repo", "--squash", "--match-head-commit", head]]);
  expect(existsSync(P("tasks", "done", "T-8607.md"))).toBe(true);
});

test("a hung gh pr merge times out and falls back to tasks/inbox with gate_override", async () => {
  const id = card("T-8608", action);
  const slowCfg = { github: { default_merge_method: "squash", merge_timeout_ms: 25 } } as any;
  const r = await tryDirectAction(id, "A", slowCfg, "h", () => new Promise(() => {}));
  expect(r.handled).toBe(false);
  expect(r.error).toBe("gh pr merge timed out");
  const queued = readDoc(P("tasks", "inbox", "T-8608.md"));
  expect(queued.meta.gate_override).toBe(id);
  expect(queued.body).toContain("gh pr merge timed out");
  expect(existsSync(P("tasks", "done", "T-8608.md"))).toBe(false);
});
