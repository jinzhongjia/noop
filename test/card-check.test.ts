// A card that asks to accept a slowdown, or about a visible change, carries its evidence before anyone reads it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { P, readDoc, writeDoc } from "../src/core";
import { cardLacks, openCardIds, openDecision, returnIncomplete } from "../src/decisions";

const clean = () => { for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox"]) rmSync(P(d), { recursive: true, force: true }); };
beforeAll(() => {
  if (!P().startsWith(tmpdir())) throw new Error(`${P()} is not a temp dir`);
  clean();
  for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox"]) mkdirSync(P(d), { recursive: true });
});
afterAll(clean);

const card = (o: object) => ({ status: "needs_decision", question: "nsh #1 sharper edges: take it?", summary: "", options: ["A: take it", "B: leave it"], ...o }) as any;

test("a slowdown needs the noise and the peak memory", () => {
  const slow = { question: "NSH #1 剩余的变慢收不收？" };
  expect(cardLacks(card({ ...slow, summary: "首次挂载慢 16% 到 27%。" }))).toHaveLength(2);
  expect(cardLacks(card({ ...slow, summary: "慢 1%，main 自身波动 0.3%。" }))).toEqual([expect.stringContaining("peak memory")]);
  expect(cardLacks(card({ ...slow, summary: "慢 1%，A/A 噪声 0.3%，峰值内存 48 MB，与 main 相同。" }))).toEqual([]);
  // the question does not say it: the agent does
  expect(cardLacks(card({ about: ["slower"], summary: "每个请求的指令数多约 1%。" }))).toHaveLength(2);
});

test("a functional regression is not a slowdown", () =>
  expect(cardLacks(card({ question: "Fix login regression?", summary: "Restores sign-in." }))).toEqual([]));

// Words from cards that were given back although the figure was there (D-J0534, D-J0597, D-J0609, D-J0646, D-2063)
for (const noise of ["main 自比最多差 0.3%", "峰值 main 两次是 295 到 297 MB", "main 两次测都是 42.1 MB", "从 134、126 ms（main 测两遍）变成 158.5 ms", "误差约 100 条指令", "两次 main 相差约 0.1%", "main 再跑 119.7 毫秒"])
  test(`the noise is there: ${noise}`, () => expect(cardLacks(card({ about: ["slower"], summary: `多 1%，${noise}，峰值内存持平。` }))).toEqual([]));
for (const other of ["比 main 两次滚动都慢", "两个场景各自比 main 慢 2%", "合并 main 再跑 CI", "可能只是误差", "像素误差为 0"])
  test(`no noise in: ${other}`, () => expect(cardLacks(card({ about: ["slower"], summary: `多 1%，${other}，峰值内存持平。` }))).toHaveLength(1));

test("a slowdown named in passing is not what the card asks", () =>
  expect(cardLacks(card({ summary: "其余各项没有测出变慢。", options: ["A: take it, nothing gets slower", "B: leave it"] }))).toEqual([]));

test("a visible change needs two pictures", () => {
  const lacks = (...attachments: string[]) => cardLacks(card({ about: ["visible"], attachments })).length;
  expect(lacks()).toBe(1);
  expect(lacks("/r/after.png", "/r/report.md")).toBe(1);
  expect(lacks("/r/before.png", "/r/after.PNG")).toBe(0);
  expect(lacks("/r/after.png", "/r/after.png")).toBe(1);
});

test("text in place of the list does not break the check", () => expect(cardLacks(card({ about: "visible" }))).toEqual([]));

/** What cli.ts does with a needs_decision result. */
const ask = (task: Record<string, string>, res: any) => {
  const before = openCardIds(), id = openDecision(task, res, "h");
  writeDoc(P("tasks", "blocked", `${task.id}.md`), { ...task, decision: id }, "body");
  return { id, lacks: returnIncomplete(id, task, res, before.has(id)) };
};
const at = (state: string, id: string) => P("tasks", state, `${id}.md`);

test("a new card is given back once; the second one goes through", () => {
  const bad = card({ about: ["visible"] });
  const first = ask({ id: "T-1", agent: "reviewer" }, bad);
  expect(first.lacks).toHaveLength(1);
  expect(existsSync(P("decisions", "open", `${first.id}.md`))).toBe(false);
  expect(readDoc(P("decisions", "closed", `${first.id}.md`)).meta).toMatchObject({ answered_by: "system", about: "visible" });
  const { meta, body } = readDoc(at("inbox", "T-1"));
  expect(body).toContain("two pictures of the same scene");
  expect(meta.gate_override).toBeFalsy(); // not an owner's answer: it opens no gate
  rmSync(at("inbox", "T-1"));
  const second = ask(meta, bad);
  expect(second.lacks).toEqual([]);
  expect(existsSync(P("decisions", "open", `${second.id}.md`))).toBe(true);
  expect(existsSync(at("blocked", "T-1"))).toBe(true);
});

test("a refreshed card stays where the owner can read it", () => {
  const { id } = ask({ id: "T-2", agent: "reviewer" }, card({}));
  const again = ask({ id: "T-2", agent: "reviewer" }, card({ about: ["visible"] }));
  expect(again).toEqual({ id, lacks: [] });
  expect(existsSync(P("decisions", "open", `${id}.md`))).toBe(true);
});

test("a reply to someone outside is about their words, not about a slowdown of ours", () =>
  expect(ask({ id: "T-3", agent: "dispatcher", source: "routine:slack-watch" }, card({ question: "Reply about the 1.2 regression?" })).lacks).toEqual([]));
