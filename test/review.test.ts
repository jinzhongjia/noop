import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { P } from "../src/core";
import { detectBodyRisks, ledgerPath, parseReviewLedger } from "../src/prs";
import { type Card, type ReviewFacts, type ReviewForm, type Scene, clearedBy, measuresPerf, prCarryCmd, prReviewCmd, reviewProblems } from "../src/review";

const HEAD = "ddcc2c980164a5d1e3f8fa4b0b3d6cd2d57bd32e";
const scene: Scene = { scene: "full column", unit: "ns", main: 10, pr: 10.1, noise_pct: 2, memory: { unit: "MB", main: 48, pr: 48, noise_pct: 1 }, raw: "reports/T-1/raw.txt" };
const form = (o: Partial<ReviewForm> = {}): ReviewForm => ({
  head: HEAD, verdict: "approve", body: "review.md", needed: "A sparse table runs out of memory.",
  security: { tier: "S0", read: "whole diff", result: "nothing found" },
  perf: { hot: true, scenes: [scene] }, names: [], ui: false, ...o,
});
const cards: Record<string, Card> = {
  "D-1": { byOwner: true, answer: "A", text: "Takes the cost of https://github.com/o/r/pull/12 ." },
  "D-2": { byOwner: false, answer: "A", text: "https://github.com/o/r/pull/12" },
  "D-3": { byOwner: true, answer: "A", text: "https://github.com/o/r/pull/123" },
};
const facts = (o: Partial<ReviewFacts> = {}): ReviewFacts => ({
  repo: "o/r", number: 12, author: "someone", head: HEAD, body: "", tier: "S0", card: (id) => cards[id] ?? null, kept: (p) => p.startsWith("reports/"), ...o,
});
const codes = (f: Partial<ReviewForm> = {}, x: Partial<ReviewFacts> = {}) => [...new Set(reviewProblems(form(f), facts(x)).map((p) => p.code))];

describe("reviewProblems", () => {
  test("a complete form passes", () => {
    expect(codes()).toEqual([]);
    expect(codes({ perf: { hot: false, why: "docs only" } })).toEqual([]);
  });
  test("an approval of an old head, or one that does not say why it is needed", () => {
    expect(codes({}, { head: "a".repeat(40) })).toEqual(["head"]);
    expect(codes({ needed: " " })).toEqual(["need"]);
  });
  test("a rejection needs none of the approval's fields", () => {
    expect(reviewProblems({ head: HEAD, verdict: "request_changes", body: "x" }, facts())).toEqual([]);
  });

  test("the tier may not be below the tool's", () => {
    expect(codes({}, { tier: "S1" })).toEqual(["security"]);
    expect(codes({ security: { tier: "S1", read: "x", result: "x" } })).toEqual([]);
    expect(codes({ security: undefined })).toEqual(["security"]);
    expect(codes({ security: undefined }, { tier: undefined })).toEqual([]); // a repo without a tool
  });
  test("S2 needs the security reviewer, or for the team a reason", () => {
    const s2 = { tier: "S2", read: "x", result: "x" };
    expect(codes({ security: s2 }, { tier: "S2" })).toEqual(["security-review"]);
    expect(codes({ security: s2 }, { tier: "S2", cleared: true })).toEqual([]);
    expect(codes({ security: { ...s2, no_reviewer: "no check moves" } }, { tier: "S2" })).toEqual(["security-review"]);
    expect(codes({ security: { ...s2, no_reviewer: "no check moves" } }, { tier: "S2", inTeam: true })).toEqual([]);
    expect(codes({ security: s2 }, { tier: "S2", inTeam: true })).toEqual(["security-review"]);
    expect(codes({ security: s2 }, { tier: "unknown", cleared: true })).toEqual([]); // could not run: counts as S2
    expect(codes({}, { tier: "unknown", cleared: true })).toEqual(["security"]);
  });

  test("time or memory beyond the noise is refused, within it is not", () => {
    const perf = (o: Partial<Scene>) => codes({ perf: { hot: true, scenes: [{ ...scene, ...o }] } });
    expect(perf({ pr: 10.2 })).toEqual([]);
    expect(perf({ pr: 10.3 })).toEqual(["perf-slower"]);
    expect(perf({ memory: { unit: "MB", main: 48, pr: 89, noise_pct: 1 } })).toEqual(["perf-slower"]);
    expect(perf({ memory: { unit: "MB", main: 0, pr: 1, noise_pct: 1 } })).toEqual(["perf-slower"]);
    expect(perf({ main: 20 })).toEqual([]);
  });
  test("a faster scene does not pay for a slower one", () => {
    expect(codes({ perf: { hot: true, scenes: [{ ...scene, pr: 1 }, { ...scene, scene: "gaps", main: 1.3, pr: 20 }] } })).toEqual(["perf-slower"]);
  });
  test("only the owner's card about this pull request takes a slowdown", () => {
    const perf = (accepted: string) => codes({ perf: { hot: true, accepted, scenes: [{ ...scene, pr: 20 }] } });
    expect(["D-1", "D-2", "D-3", "D-4"].map(perf)).toEqual([[], ["perf-slower"], ["perf-slower"], ["perf-slower"]]);
  });
  test("every scene needs its numbers, memory, noise and raw file", () => {
    expect(codes({ perf: { hot: true, scenes: [] } })).toEqual(["perf-missing"]);
    for (const drop of ["main", "pr", "noise_pct", "unit", "memory", "raw", "scene"] as const)
      expect({ drop, codes: codes({ perf: { hot: true, scenes: [{ ...scene, [drop]: undefined }] } }) }).toEqual({ drop, codes: ["perf-missing"] });
    expect(codes({ perf: { hot: true, scenes: [{ ...scene, raw: "/tmp/gone.txt" }] } })).toEqual(["perf-missing"]);
    expect(codes({ perf: undefined })).toEqual(["perf-missing"]);
    expect(codes({ perf: { hot: false } })).toEqual(["perf-missing"]);
  });
  test("a pull request that measures itself against main is a hot path", () => {
    const body = "| Case | Before | After |\n|---|---|---|\n| Making the controller | 8 to 52 ms | 23 to 240 ms |\n";
    expect(measuresPerf(body)).toBe(true);
    expect(measuresPerf("| Key | Before | After |\n|---|---|---|\n| Esc | closes | stays |\n")).toBe(false);
    expect(measuresPerf("| Rows | main (ms) | This (ms) |\n|---|---|---|\n| 100 | 1.2 | 1.4 |\n")).toBe(true);
    expect(codes({ perf: { hot: false, why: "one call per view" } }, { body })).toEqual(["perf-body"]);
  });
  test("noise cannot hide a large loss, and a rate is no cost", () => {
    const perf = (o: Partial<Scene>) => codes({ perf: { hot: true, scenes: [{ ...scene, ...o }] } });
    expect(perf({ main: 100, pr: 400, noise_pct: 500 })).toEqual(["perf-missing"]);
    expect(perf({ main: 120, pr: 60, unit: "fps" })).toEqual(["perf-missing"]);
  });

  test("names agree with the Public API section and carry a decision", () => {
    const body = "## Public API\n\n- `core::reactive`: `park<H: Host>(h: H, id: u32) -> bool`\n\n## Testing\n- `other`\n";
    expect(codes({}, { body })).toEqual(["api-body"]);
    expect(codes({ names: [{ name: "park" }] }, { body })).toEqual(["api-card"]);
    expect(codes({ names: [{ name: "reactive::park()", decision: "D-1" }] }, { body })).toEqual([]);
    expect(codes({ names: [{ name: "park", decision: "D-3" }] }, { body })).toEqual([]); // a shape may be settled before its pull request
    expect(codes({ names: [{ name: "park", decision: "D-2" }] }, { body })).toEqual(["api-card"]);
    expect(codes({ names: [{ name: "other", decision: "D-1" }] }, { body })).toEqual(["api-body"]);
    expect(codes({ names: [{ name: "park" }] }, { body, ownCall: true })).toEqual([]);
    expect(codes({ names: undefined })).toEqual(["api-missing"]);
    for (const name of ["other(id: u32) -> bool", "`<Other class=\"a\">`"]) expect({ name, codes: codes({ names: [{ name, decision: "D-1" }] }, { body }) }).toEqual({ name, codes: ["api-body"] });
  });
  test("a section without a change agrees with no names, one with a hidden name does not", () => {
    for (const none of ["None.", "None — `open_path` keeps its signature.", "`None`", "No new public names.", "Not applicable.", "<!-- every new name -->\nNone"]) expect(codes({}, { body: `## Public API\n\n${none}\n` })).toEqual([]);
    expect(codes({}, { body: "## Public API\n\nNone for apps. `a::head_deadline` is new and hidden from the docs.\n" })).toEqual(["api-body"]);
  });

  test("names under the headings of a Public API section are found", () => {
    const body = "## Public API\n\n### `gpui-base`\n\n- `InputBaseState<M>::accepts_tab(self, accepts_tab: bool) -> Self`\n\n## Testing\n- `other`\n";
    expect(codes({ names: [{ name: "accepts_tab", decision: "D-1" }] }, { body })).toEqual([]);
    expect(codes({ names: [{ name: "other", decision: "D-1" }] }, { body })).toEqual(["api-body"]);
    expect(codes({}, { body })).toEqual(["api-body"]);
  });

  test("a visible change needs both images", () => {
    expect(codes({ ui: undefined })).toEqual(["ui"]);
    expect(codes({ ui: { after: "b.png" } })).toEqual(["ui"]);
    expect(codes({ ui: { before: "none", after: "none" } })).toEqual(["ui"]);
    expect(codes({ ui: { before: "/tmp/a.png", after: "/tmp/b.png" } })).toEqual(["ui"]);
    expect(codes({ ui: { before: "/media/a.png", after: "https://example.com/b.png" } })).toEqual([]);
    expect(codes({ ui: { before: "reports/a.png", after: "reports/b.png" } })).toEqual([]);
  });
});

// Seven approvals of longbridge/nsh that were taken back later. Each form holds what the review and the description said at
// that head, and nothing the reviewer had not written down; the tier is the tool's. Two ways of filling it in: "as written",
// and "complete", with every missing measurement present and equal to main, which is all a careless reviewer has to do.
describe("replay of approvals that were taken back", () => {
  const equal = (s: Scene): Scene => ({ ...s, noise_pct: s.noise_pct ?? 1, memory: s.memory ?? { unit: "MB", main: 1, pr: 1, noise_pct: 1 }, raw: scene.raw });
  const none = { read: "whole diff", result: "nothing found" };
  type Case = { form: Partial<ReviewForm>; facts: Partial<ReviewFacts>; written: string[]; complete: string[] };
  const cases: Record<string, Case> = {
    "#8155": {
      form: { security: { tier: "S0", ...none }, perf: { hot: true, scenes: [
        { scene: "read a column with a cell in every fifth row", unit: "ns", main: 1.3, pr: 20 },
        { scene: "build 200,000 x 10, late start", unit: "ms", main: 13.3, pr: 48.3, memory: { unit: "MB", main: 48, pr: 89 } },
      ] } },
      facts: { tier: "S0" }, written: ["perf-missing"], complete: ["perf-slower"],
    },
    "#8168": {
      form: { security: { tier: "S1", ...none }, perf: { hot: true, scenes: [
        { scene: "20,000 rows of 9 fields", unit: "ms", main: 12.02, pr: 11.52 },
        { scene: "500,000 numbers", unit: "ms", main: 3.52, pr: 3.61 },
        { scene: "500,000 numbers, hardened", unit: "ms", main: 3.38, pr: 3.55 },
      ] } },
      facts: { tier: "S1" }, written: ["perf-missing"], complete: ["perf-slower"],
    },
    // the review did not repeat the timings; the description had them
    "#8216": {
      form: { security: { tier: "S2", ...none, no_reviewer: "own change" }, perf: { hot: false, why: "one call per web view" } },
      facts: { tier: "S2", inTeam: true, body: "| | Before | After |\n|---|---|---|\n| Making the controller of a second, third, ... one | 8 to 52 ms | 23 to 240 ms |\n" },
      written: ["perf-body"], complete: ["perf-body"],
    },
    // only the unscaled view was timed, and the entry said S0
    "#8666": {
      form: { security: { tier: "S0", ...none }, perf: { hot: true, scenes: [{ scene: "barVisible, unscaled", unit: "us", main: 1.91, pr: 1.915, noise_pct: 0.5 }] }, ui: { before: "https://example.com/before.png", after: "https://example.com/after.png" } },
      facts: { tier: "S2" }, written: ["security", "security-review", "perf-missing"], complete: ["security", "security-review"],
    },
    "#7812": {
      form: { security: { tier: "S1", ...none }, perf: { hot: true, scenes: [{ scene: "a signal write, 32 observers", unit: "ns", main: 3613, pr: 3445 }] }, names: [{ name: "park" }, { name: "Graph::func" }] },
      facts: { tier: "S1", body: "## Public API\n\n- `nsh_core::reactive`: `park<H: Host>(h: H, id: u32) -> bool`\n- `nsh_core::reactive::Graph`: `func(&self, id: u32) -> Option<&H::Func>`\n" },
      written: ["perf-missing", "api-card"], complete: ["api-card"],
    },
    // no new name, but public behavior changed; nobody had been asked about that
    "#8526": {
      form: { security: { tier: "S2", ...none }, perf: { hot: false, why: "once per update check" } },
      facts: { tier: "S2", cleared: true, body: "## Public API\n\nAll signatures are unchanged; behavior changed for the items below.\n" },
      written: ["api-body"], complete: ["api-body"],
    },
    // the shape had its card and the code was right; that nobody needed it is a judgment no field can check
    "#8487": {
      form: { security: { tier: "S2", ...none, no_reviewer: "cleared one head earlier" }, perf: { hot: true, scenes: [equal({ scene: "no list", unit: "us", main: 239, pr: 234, noise_pct: 2 })] }, names: [{ name: "Manifest::revocations", decision: "D-3" }] },
      facts: { tier: "S2", inTeam: true, body: "## Public API\n\n| `nsh_updater::Manifest::revocations` |\n" },
      written: [], complete: [],
    },
  };
  for (const [pr, c] of Object.entries(cases)) test(pr, () => {
    expect(codes(c.form, c.facts)).toEqual(c.written);
    const scenes = c.form.perf?.scenes?.map((s) => equal({ ...s, memory: s.memory && { noise_pct: 1, ...s.memory } }));
    expect(codes({ ...c.form, perf: { ...c.form.perf, ...(scenes ? { scenes } : {}) } }, c.facts)).toEqual(c.complete);
  });
});

test("clearedBy counts a verdict for this head, not a wait for one", () => {
  const ok = (title: string) => clearedBy(`# o/r#1\n## ${title}\n- x\n`, HEAD, "whitehat");
  for (const t of [`2026-12-27 · T-1 (whitehat) · head ddcc2c980 · ✅ Approve`, `2026-12-29 · T-1 · head ${HEAD} · 安全复核：可以继续（whitehat；接口仍等 D-1）`, `2026-12-30 · T-1 · whitehat 安全复核 · head ${HEAD} · 未发现问题`])
    expect({ t, ok: ok(t) }).toEqual({ t, ok: true });
  for (const t of [`2026-12-29 · T-1 · head ${HEAD} · 💡（等 whitehat） · round 2`, `2026-12-29 · T-1 · head ${HEAD} · 待 whitehat，未发评审`, `2026-12-27 · T-1 (whitehat, private) · head ddcc2c980 · security: not cleared`, `2026-12-27 · T-1 (whitehat) · head aaaaaaaaa · ✅ Approve`, `2026-12-30 · T-1 (whitehat) · head ddcc2c980 · 💡 comment`,
    `2026-12-30 · T-1 (whitehat) · head ddcc2c980 · ✅ Approve\n- x\n## 2026-12-30 · T-2 (whitehat) · head ddcc2c980 · ❌ Request Changes`])
    expect({ t, ok: ok(t) }).toEqual({ t, ok: false });
});

test("clearedBy reads a verdict written as a line of an entry", () => {
  const title = "## 2026-12-31 · T-1 (whitehat) · 只做安全复核，不是代码审查结论";
  const yes = `- whitehat: 无异议 · head ${HEAD} · S2 · T-1（2026-12-31）。head 没有变。`, no = `- whitehat: 有异议 · head ${HEAD} · S2 · T-1 · Important：见下`;
  const old = yes.replace(HEAD, "b".repeat(40)), titled = `## 2026-12-31 · T-2 (whitehat) · head ${HEAD} · ✅ Approve`;
  const ok = (...lines: string[]) => clearedBy(["# o/r#1", ...lines, ""].join("\n"), HEAD, "whitehat");
  for (const lines of [[title, yes], [title, old, title, yes], [title, no, title, yes], [title, yes, title, old], [title, no, titled],
    [`## 2026-12-31 · T-1 (reviewer) · head ${HEAD} · 未下结论，等 whitehat · round 1`, yes]])
    expect({ lines, ok: ok(...lines) }).toEqual({ lines, ok: true });
  for (const lines of [[title], [title, old], [title, no], [title, yes, title, no], [titled, no], [title, no.replace("有异议", "有异议（一处：无异议的部分见下）")],
    [title, `- whitehat: 等待结论 · head ${HEAD}`], [title, `- security: S2 · 未发现问题，等 whitehat 对 head ${HEAD} 的结论`], [title, yes.replace("whitehat", "reviewer")]])
    expect({ lines, ok: ok(...lines) }).toEqual({ lines, ok: false });
});

describe("prReviewCmd", () => {
  const dir = P("work"), file = join(dir, "form.json");
  let calls: string[][] = [];
  let author = "someone", post = { code: 0, out: "https://github.com/o/r/pull/12#x\n", err: "" };
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "view") return { code: 0, out: JSON.stringify({ headRefOid: HEAD, author: { login: author }, body: "" }), err: "" };
    return args[1] === "edit" ? { code: 0, out: "", err: "" } : post;
  };
  const run = async () => ({ code: 20, out: JSON.stringify({ tier: "S1", head: HEAD }), err: "" });
  const cfg = { owner: { github: "boss" }, review: { approve: true, comment_only: ["Arch"], security: { "o/r": { tool: "tools/sec.py", reviewer: "whitehat" } } } };
  const write = (o: Partial<ReviewForm> = {}, text = "✅ LGTM: fine.") => { writeFileSync(file, JSON.stringify(form(o))); writeFileSync(join(dir, "review.md"), text); };
  const go = (o: object = {}, c: object = cfg) => prReviewCmd(c, "o/r#12", file, { task: "T-0001", ...o }, { gh, run });
  const posts = () => calls.filter((c) => c[0] === "api" || c[1] === "comment");
  beforeEach(() => {
    calls = []; author = "someone"; post = { code: 0, out: "https://github.com/o/r/pull/12#x\n", err: "" };
    rmSync(ledgerPath("o/r", 12), { force: true });
    mkdirSync(dir, { recursive: true });
  });

  test("an approval with problems is posted all the same, pinned to the reviewed commit, and recorded", async () => {
    write();
    const out = await go();
    expect(out).toContain("would refuse (recorded only");
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toContain(`commit_id=${HEAD}`);
    expect(posts()[0]).toContain("event=APPROVE");
    expect(posts()[0].find((a) => a.startsWith("body="))).toContain("\n\n🤖 [Noop](");
    expect(calls.at(-1)).toEqual(["pr", "edit", "12", "-R", "o/r", "--add-label", "Approved", "--remove-label", "Request Changes"]);
    const ledger = readFileSync(ledgerPath("o/r", 12), "utf8");
    expect(ledger).toMatch(/^- check: would refuse · security: the form says S0, the tool says S1/m);
    const read = parseReviewLedger(ledger, HEAD);
    expect(read.entry).toMatchObject({ verdict: "approve", taskId: "T-0001", matchesHead: true });
    expect(read.risks.apiChange).toBe(false);
    expect(read.risks.perfRegression).toBe(false);
  });
  test("a slowdown and a new name reach the flags of the PR page", async () => {
    write({ perf: { hot: true, scenes: [{ ...scene, pr: 20 }] }, names: [{ name: "park" }] });
    await go();
    expect(parseReviewLedger(readFileSync(ledgerPath("o/r", 12), "utf8"), HEAD).risks).toMatchObject({ apiChange: true, perfRegression: true });
  });
  test("a dry run posts and writes nothing", async () => {
    write();
    expect(await go({ dryRun: true })).toContain("nothing posted");
    expect(posts()).toEqual([]);
    expect(existsSync(ledgerPath("o/r", 12))).toBe(false);
  });
  test("own pull requests and authors who decide themselves get comments", async () => {
    author = "boss";
    write();
    await go();
    author = "arch";
    write({ verdict: "request_changes" }, "❌ Slower.");
    await go();
    expect(posts().map((c) => c[1])).toEqual(["comment", "comment"]);
    expect(readFileSync(ledgerPath("o/r", 12), "utf8")).toContain("✅ comment (own PR)");
  });
  test("without the owner's word an approval is a comment", async () => {
    write();
    await go({}, { ...cfg, review: {} });
    expect(posts().map((c) => c[1])).toEqual(["comment"]);
  });
  test("a rejection of anyone else is formal", async () => {
    write({ verdict: "request_changes" }, "❌ Slower.");
    await go();
    expect(posts()[0]).toContain("event=REQUEST_CHANGES");
    expect(calls.at(-1)).toContain("Request Changes");
  });
  test("words in the free fields change no flag", async () => {
    write({ needed: "Fixes a regression: apps have no API to park a callback.", notes: ["no regression in the other suites"], names: [{ name: "park" }], perf: { hot: true, scenes: [{ ...scene, scene: "peak memory of a table" }] } });
    await go();
    const read = parseReviewLedger(readFileSync(ledgerPath("o/r", 12), "utf8"), HEAD);
    expect(read.risks).toMatchObject({ apiChange: true, perfRegression: false });
    expect(detectBodyRisks("## Public API\nAdds `x`.\n", { apiChange: false, perfRegression: false }, read.latestText).apiChange).toBe(true);
  });
  test("a form with a field of the wrong type is not posted", async () => {
    for (const [bad, why] of [[{ notes: "x" }, "`notes` must be a list"], [{ names: [null] }, "`names[0]` must be an object"], [{ perf: { hot: true, scenes: [{ main: "1.3 ns" }] } }, "`perf.scenes[0].main` must be a number"],
      [{ ui: null }, "`ui` must be an object"], [{ security: { tier: "S0", whitehat: "T-1" } }, "unknown field `security.whitehat`"]] as [object, string][]) {
      write(bad as Partial<ReviewForm>);
      await expect(go()).rejects.toThrow(why);
    }
    expect(calls).toEqual([]);
  });
  test("a card's answer stands in the ledger; a skipped card decides nothing", async () => {
    mkdirSync(P("decisions", "closed"), { recursive: true });
    const card = (id: string, extra: string) => writeFileSync(P("decisions", "closed", `${id}.md`), `---\nid: ${id}\nquestion: x\nanswer: B\nanswered_by: owner(chat)\n${extra}---\no/r#12\n`);
    card("D-0091", ""); card("D-0092", "ignored: yes\n");
    write({ names: [{ name: "park", decision: "D-0091" }, { name: "func", decision: "D-0092" }] });
    const out = await go();
    expect(out).toContain("func: the owner did not decide D-0092");
    expect(out).not.toContain("park: ");
    expect(readFileSync(ledgerPath("o/r", 12), "utf8")).toContain("- Public API: park (D-0091: B), func (D-0092: B)");
  });
  test("a verdict may come back after another one on the same head", async () => {
    write(); await go();
    write({ verdict: "request_changes" }, "❌ Slower."); await go();
    write(); await go();
    expect(posts()).toHaveLength(3);
  });
  test("a security tool that cannot start counts as S2", async () => {
    write();
    const out = await prReviewCmd(cfg, "o/r#12", file, { task: "T-0001", dryRun: true }, { gh, run: async () => { throw new Error("Executable not found"); } });
    expect(out).toContain("could not run, which counts as S2");
  });
  test("a text with another verdict than the form is not posted", async () => {
    write({ verdict: "request_changes" });
    await expect(go()).rejects.toThrow("must open with ❌");
    expect(calls).toEqual([]);
  });
  test("nothing is recorded when GitHub refuses, and nothing is posted twice", async () => {
    write();
    post = { code: 1, out: "", err: "commit_id is not part of the pull request" };
    await expect(go()).rejects.toThrow("nothing recorded");
    expect(existsSync(ledgerPath("o/r", 12))).toBe(false);
    post = { code: 0, out: "https://github.com/o/r/pull/12#x\n", err: "" };
    await go();
    await expect(go()).rejects.toThrow("already posted this verdict");
    expect(posts()).toHaveLength(2);
  });
});

describe("prCarryCmd", () => {
  const OLD = "a".repeat(40), file = () => ledgerPath("o/r", 12);
  const entry = (title: string, ...lines: string[]) => `\n## 2026-12-29 · T-1 (reviewer) · ${title}\n${lines.map((l) => `- ${l}\n`).join("")}`;
  const ok = entry(`head ${OLD.slice(0, 10)} · ✅ Approve · round 2`, "Public API: park (D-1: A)", "security: S1 · whole diff · nothing found", "check: pass");
  const view = { state: "OPEN", headRefOid: HEAD, baseRefName: "main", reviewDecision: "APPROVED" as string | null, labels: { nodes: [{ name: "Approved" }] }, timelineItems: { nodes: [] as object[] },
    latestOpinionatedReviews: { nodes: [{ state: "APPROVED", author: { login: "Boss" }, commit: { oid: OLD } }] } };
  type World = { pr?: Partial<typeof view>; change?: "base-only" | "resolved" | "new-work" | "unknown"; tier?: string; head?: string; carry?: string[]; down?: boolean; tool?: boolean; dryRun?: boolean };
  let asked: string[][] = [], compared: string[] = [];
  const go = async (ledger: string, w: World = {}) => {
    asked = []; compared = [];
    mkdirSync(P("reviews"), { recursive: true }); writeFileSync(file(), ledger);
    const r = await prCarryCmd({ owner: { github: "boss" }, review: { carry: w.carry ?? ["O/r"], security: w.tool === false ? {} : { "o/r": { tool: "tools/sec.py", reviewer: "whitehat" } } } }, "https://github.com/o/r/pull/12", { dryRun: w.dryRun }, {
      gh: async (args) => { asked.push(args); return w.down ? { code: 1, out: "", err: "HTTP 502" } : { code: 0, out: JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: { ...view, ...w.pr } } } }), err: "" }; },
      run: async () => { if (w.tier === "none") throw new Error("Executable not found"); return { code: 0, out: JSON.stringify({ tier: w.tier ?? "S1", head: w.head ?? HEAD }), err: "" }; },
      compare: async (_r, _n, base, approved, head) => { compared.push(base, approved, head); return w.change ?? "base-only"; },
    });
    return { ...r, written: readFileSync(file(), "utf8").slice(ledger.length) };
  };

  test("only the default branch was merged in: the ✅ moves to the new head with what the review found", async () => {
    const r = await go(ok);
    expect(r.ok).toBe(true);
    expect(compared).toEqual(["main", OLD, HEAD]);
    const read = parseReviewLedger(readFileSync(file(), "utf8"), HEAD);
    expect(read.entry).toMatchObject({ verdict: "approve", matchesHead: true, headSha: HEAD });
    expect(read.risks).toMatchObject({ apiChange: true, security: "S1 · whole diff · nothing found" });
    expect(clearedBy(readFileSync(file(), "utf8"), HEAD, "whitehat")).toBe(false);
    expect(asked.map((a) => a.slice(0, 2))).toEqual([["api", "graphql"]]); // reads GitHub, posts nothing
  });
  test("a second merge keeps the lines once, and the way back to the review", async () => {
    await go(ok);
    const r = await go(readFileSync(file(), "utf8").replaceAll(HEAD, "b".repeat(40)));
    expect(r.ok).toBe(true);
    expect(r.written.match(/^- Public API/gm)).toHaveLength(1);
    expect(r.written.match(/^- carried: /gm)).toHaveLength(2);
    expect(r.written).toContain("T-1 (reviewer)");
  });
  test("asked again for the same head, or as a dry run, nothing is written", async () => {
    expect(await go(entry(`head ${HEAD} · ✅ Approve`))).toMatchObject({ ok: true, written: "" });
    expect(await go(ok, { dryRun: true })).toMatchObject({ ok: true, written: "" });
  });
  test("the full SHA in the ledger needs no Approve on GitHub: the owner's own pull requests have none", async () => {
    expect(await go(ok.replace(OLD.slice(0, 10), OLD), { pr: { latestOpinionatedReviews: { nodes: [] } } })).toMatchObject({ ok: true });
  });
  const refused: [string, string, World][] = [
    ["a conflict solved by hand", ok, { change: "resolved" }],
    ["new commits", ok, { change: "new-work" }],
    ["git gave no answer", ok, { change: "unknown" }],
    ["S2", ok, { tier: "S2" }],
    ["the tool could not run", ok, { tier: "none" }],
    ["the tool read another commit", ok, { head: OLD }],
    ["S2 in an earlier round", entry("head bbbbbbbbb · ❌ Request Changes", "security: S2 · x") + ok, {}],
    ["bold S2", entry("head bbbbbbbbb · ❌ Request Changes", "security: **S2** · x") + ok, {}],
    ["a later ❌", ok + entry("head bbbbbbbbb · ❌ Request Changes"), {}],
    ["a later note", ok + entry("head bbbbbbbbb · waits for whitehat"), {}],
    ["the ❌ is for this head", ok + entry(`head ${HEAD} · ❌ Request Changes`), {}],
    ["newest entry written on top", ok.replace("12-29", "12-30").replace("✅ Approve", "❌ Request Changes") + ok, {}],
    ["a ✅ that is still to come", entry(`head ${OLD} · 等 whitehat 复核后再 ✅`), {}],
    ["a short SHA nobody approved on GitHub", ok, { pr: { latestOpinionatedReviews: { nodes: [] } } }],
    ["a short SHA someone else approved", ok, { pr: { latestOpinionatedReviews: { nodes: [{ state: "APPROVED", author: { login: "someone" }, commit: { oid: OLD } }] } } }],
    ["our Approve is for another commit", ok, { pr: { latestOpinionatedReviews: { nodes: [{ state: "APPROVED", author: { login: "boss" }, commit: { oid: "c".repeat(40) } }] } } }],
    ["no tool says the tier", ok, { tool: false }],
    ["no ledger", "", {}],
    ["changes requested on GitHub", ok, { pr: { reviewDecision: "CHANGES_REQUESTED" } }],
    ["the label was turned by hand", ok, { pr: { reviewDecision: null, labels: { nodes: [{ name: "Request Changes" }] } } }],
    ["into another branch", ok, { pr: { baseRefName: "feature" } }],
    ["the target branch was changed", ok, { pr: { timelineItems: { nodes: [{}] } } }],
    ["merged", ok, { pr: { state: "MERGED" } }],
    ["GitHub is down", ok, { down: true }],
    ["the repo is not listed", ok, { carry: [] }],
  ];
  for (const [name, ledger, w] of refused) test(`needs a review: ${name}`, async () => expect(await go(ledger, w)).toMatchObject({ ok: false, written: "" }));
});
