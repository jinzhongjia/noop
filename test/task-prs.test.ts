import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { P, writeDoc } from "../src/core";
import { refreshPrSnapshot, resetPrCacheForTest, setPrRunners } from "../src/prs";
import { addTaskPrs, prLinks, taskPrs } from "../cloud/src/tools";

test("the PRs of a task: what its runs reported, else its title's and last result's links", () => {
  const url = "https://github.com/Longbridge/nsh/pull/9585";
  expect(prLinks(`${url} and ${url}#issuecomment-1, https://github.com/longbridge/nsh/issues/9565`)).toEqual(["longbridge/nsh#9585"]);
  expect(taskPrs({ title: "NSH #9565" }, `opened ${url}`)).toEqual(["longbridge/nsh#9585"]);
  expect(taskPrs({ pr: "a/b#1", prs: "a/b#1,c/d#2", title: url }, url)).toEqual(["a/b#1", "c/d#2"]);
  expect(addTaskPrs(undefined, [url, "a/b#3", 7, "nonsense"], "https://github.com/x/y/pull/1")).toBe("longbridge/nsh#9585,a/b#3");
  expect(addTaskPrs("a/b#3", undefined, url)).toBe("a/b#3,longbridge/nsh#9585"); // kept over runs
  // it said there is none: the links in its text are other tasks' work
  expect(addTaskPrs(undefined, [], url)).toBe("none");
  expect(taskPrs({ title: url, prs: "none" }, url)).toEqual([]);
  expect(addTaskPrs("none", [url], "")).toBe("longbridge/nsh#9585");
  expect(addTaskPrs("a/b#3", [], url)).toBe("a/b#3");
  // nobody said, and the text links many: a digest
  const many = [1, 2, 3, 4].map((n) => `https://github.com/a/b/pull/${n}`).join(" ");
  expect(addTaskPrs(undefined, undefined, many)).toBeUndefined();
  expect(taskPrs({ title: "Daily digest" }, many)).toEqual([]);
});

const clean = () => { for (const d of ["tasks", "reviews"]) rmSync(P(d), { recursive: true, force: true }); resetPrCacheForTest(); };
beforeEach(clean);
afterAll(() => { clean(); setPrRunners({}); });

const node = (number: number, author: string, headRefName: string) => ({
  number, url: `https://github.com/longbridge/nsh/pull/${number}`, title: `pr ${number}`, body: "", isDraft: false, state: "OPEN",
  createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-28T05:00:00Z", baseRefName: "main", headRefName, headRefOid: "aaaaaaaa11111111",
  mergeable: "MERGEABLE", author: { login: author }, repository: { nameWithOwner: "longbridge/nsh" }, labels: { nodes: [] },
});
const load = async (...nodes: unknown[]) => {
  setPrRunners({ gh: async () => ({ code: 0, err: "", out: JSON.stringify({ data: { rateLimit: { remaining: 4990, cost: 1 }, r0: { pullRequests: { nodes } } } }) }) });
  const s = await refreshPrSnapshot({ owner: { github: "huacnlee" }, github: { repos: ["longbridge/nsh"] } }, { force: true });
  return (n: number) => (s.items.find((x) => x.number === n)?.linkedTasks ?? []).map((t) => t.id);
};

test("a finished task stays on its PR however many tasks finished, whatever their ids", async () => {
  writeDoc(P("tasks", "done", "T-8001.md"), { id: "T-8001", title: "fix it", prs: "longbridge/nsh#10" }, "x");
  for (let i = 0; i < 150; i++) writeDoc(P("tasks", "done", `T-J8${String(i).padStart(3, "0")}.md`), { id: `T-J8${String(i).padStart(3, "0")}`, title: "other" }, "x");
  writeDoc(P("tasks", "active", "T-8004.md"), { id: "T-8004", title: "triage", prs: "none" }, "looks at https://github.com/longbridge/nsh/pull/10");
  const on = await load(node(10, "alice", "fix"));
  expect(on(10)).toEqual(["T-8001"]);
});

test("a PR finds the task whose branch it is, only on the owner's PRs, and the tasks that reviewed it", async () => {
  writeDoc(P("tasks", "active", "T-8002.md"), { id: "T-8002", title: "in progress, no result yet" }, "x");
  writeDoc(P("tasks", "done", "T-8003.md"), { id: "T-8003", title: "review round" }, "x");
  utimesSync(P("tasks", "done", "T-8003.md"), new Date("2026-01-01"), new Date("2026-01-01")); // past the search, named by the ledger
  mkdirSync(P("reviews"), { recursive: true });
  writeFileSync(P("reviews", "longbridge__nsh#11.md"), "# longbridge/nsh#11\n\n## 2026-12-28 T-8003 head `aaaaaaaa1` ✅ Approve\n\nfine\n");
  const on = await load(node(11, "huacnlee", "agent/T-8002-fix"), node(12, "mallory", "agent/T-8002-fix"), node(13, "huacnlee", "agent/T-80021-fix"));
  expect(on(11)).toEqual(["T-8002", "T-8003"]);
  expect(on(12)).toEqual([]);
  expect(on(13)).toEqual([]);
});
