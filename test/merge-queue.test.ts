import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterPrs, prCounts } from "../app/prs";
import { P, list, readDoc, writeDoc } from "../src/core";
import { classifyRefusal, headChange, mergeEntries, mergeEntry } from "../src/merge-queue";
import { dispatchPrAction, getPrSnapshot, ownerMergePr, ownerOverridePr, refreshPrSnapshot, resetPrCacheForTest, runBounded, runMergeQueue, setPrRunners } from "../src/prs";

const work = mkdtempSync(join(tmpdir(), "noop-mq-")); // a checkout of the repo, for its place only: git is faked below
Bun.spawnSync(["git", "init", "-q", join(work, "nsh")]);
Bun.spawnSync(["git", "-C", join(work, "nsh"), "remote", "add", "origin", "https://github.com/longbridge/nsh.git"]);
afterAll(() => rmSync(work, { recursive: true, force: true }));
const cfg = { resources: { work_dirs: [work] } };
const HEAD = "a".repeat(40), NEXT = "b".repeat(40), REPO = "longbridge/nsh";
const LATER = () => Date.now() + 86_400_000;
type Live = { state: string; mergeable: string; headRefOid: string; isDraft?: boolean; title?: string; baseRefName?: string; reviews?: { state: string; submittedAt: string; author: { login: string } }[] };
let live: Live;
let refusals: string[]; // answers of the next `gh pr merge` calls; empty = it works
let merges: string[][];
let pushed: "base-only" | "resolved" | "new-work" | "unknown"; // what git finds between the approved commit and the head

const input = (number = 1, over = {}) => ({ repo: REPO, number, headSha: HEAD, method: "squash" as const, subject: `Fix it (#${number})`, body: "Why", ...over });
const openTasks = () => list(P("tasks", "inbox"), /^T-.*\.md$/).filter((p) => readDoc(p).meta.pr_action === "resolve_conflict_and_merge");

// Every test here runs against this fake, never real git: `work/nsh` names a real remote only for its shape, and a
// real `git fetch` there pulls the whole longbridge/nsh repo. `setPrRunners` replaces BOTH runners, so a test that
// overrides just `gh` must pass this one back too, or git falls through to the real thing and the fetch hangs.
const fakeGit = async (_: string, args: string[]) => {
  if (pushed === "unknown") return { code: 1, out: "", err: "" };
  const [own, base, tree] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
  const out = args[0] === "rev-list" ? `${live.headRefOid} ${own}${pushed === "new-work" ? "" : ` ${base}`}\n`
    : args[0] === "rev-parse" ? tree : args[0] === "merge-tree" ? (pushed === "base-only" ? tree : base) : "";
  return { code: 0, out, err: "" };
};

beforeEach(() => {
  resetPrCacheForTest();
  for (const d of ["inbox", "active", "waiting", "blocked", "done", "failed"]) {
    mkdirSync(P("tasks", d), { recursive: true });
    for (const p of list(P("tasks", d), /^T-.*\.md$/)) rmSync(p, { force: true });
  }
  for (const d of ["open", "closed"]) mkdirSync(P("decisions", d), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  live = { state: "OPEN", mergeable: "MERGEABLE", headRefOid: HEAD };
  refusals = []; merges = []; pushed = "resolved";
  setPrRunners({
    gh: async (args) => {
      if (args[1] === "view") return { code: 0, out: JSON.stringify({ isDraft: false, title: "Fix it", baseRefName: "main", ...live }), err: "" };
      if (args[0] === "pr" && args[1] === "merge") {
        merges.push(args);
        const err = refusals.shift();
        return err ? { code: 1, out: "", err } : { code: 0, out: "", err: "" };
      }
      return { code: 0, out: "{}", err: "" };
    },
    git: fakeGit,
  });
});
afterEach(() => {
  setPrRunners({});
  resetPrCacheForTest();
  for (const d of ["inbox", "active", "done", "failed"]) for (const p of list(P("tasks", d), /^T-.*\.md$/)) rmSync(p, { force: true });
});

/** The agent's run ends: what the runner writes. */
function finish(taskId: string, summary: string, folder = "done") {
  const from = P("tasks", "inbox", `${taskId}.md`), { meta, body } = readDoc(from);
  writeDoc(from, meta, `${body}\n\n## Run 2026-12-29T05:00:00Z · box · claude\n**${folder}** — ${summary}\n`);
  renameSync(from, P("tasks", folder, `${taskId}.md`));
}

describe("a merge the owner asked for", () => {
  test("Resolve & merge while an agent is on the conflicts waits for that agent, and starts no second one", async () => {
    live.mergeable = "CONFLICTING";
    const first = await dispatchPrAction(cfg, { repo: REPO, number: 1, action: "resolve_conflict", headSha: HEAD });
    const second = await dispatchPrAction(cfg, { repo: REPO, number: 1, action: "resolve_conflict_and_merge", headSha: HEAD });
    if (!first.ok || !second.ok) throw new Error("not dispatched");
    expect(second).toMatchObject({ reused: true, taskId: first.taskId });
    await runMergeQueue(cfg, {}, LATER());
    expect(list(P("tasks", "inbox"), /^T-.*\.md$/).length).toBe(1);
    expect(mergeEntry(`${REPO}#1`)).toMatchObject({ state: "resolving", rounds: 0 });
    // pushed, with conflicts resolved by hand: an agent checks that, and what it hands over goes in
    live = { ...live, mergeable: "MERGEABLE", headRefOid: NEXT };
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.length).toBe(0);
    const check = mergeEntry(`${REPO}#1`)!.taskId!;
    expect(check).not.toBe(first.taskId);
    finish(check, `Checked. merge-head: ${NEXT}`);
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.length).toBe(1);
  });

  test("is tried again by itself after the base branch moved", async () => {
    refusals = ["GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)"];
    const r = await ownerMergePr(cfg, input());
    expect(r).toMatchObject({ ok: true, waiting: true });
    expect(getPrSnapshot().ops?.[0]).toMatchObject({ kind: "merge", state: "done" });
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.length).toBe(2);
    expect(merges[1]).toEqual(merges[0]); // with the owner's own commit message
    expect(mergeEntries()).toEqual([]);
  });

  test("waits its turn instead of hammering, and goes on for as long as GitHub is not ready", async () => {
    refusals = Array(20).fill("X Pull request #1 is not mergeable: the base branch policy prohibits the merge.");
    await ownerMergePr(cfg, input());
    await runMergeQueue(cfg, {});
    expect(merges.length).toBe(1); // not due yet
    for (let i = 0; i < 20; i++) await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntries()).toEqual([]);
  });

  test("presses in one repository are merged one after another", async () => {
    let now = 0, most = 0;
    setPrRunners({ gh: async (args) => {
      if (args[1] === "view") return { code: 0, out: JSON.stringify({ title: "Fix it", ...live }), err: "" };
      if (args[1] === "merge") { most = Math.max(most, ++now); await Bun.sleep(5); now--; }
      return { code: 0, out: "", err: "" };
    }, git: fakeGit });
    const all = await Promise.all([1, 2, 3].map((n) => ownerMergePr(cfg, input(n))));
    expect(all.every((r) => r.ok && !r.waiting)).toBe(true);
    expect(most).toBe(1);
  });

  test("conflicts go to an agent, and the commit it hands over is merged, also when it conflicts again", async () => {
    live.mergeable = "CONFLICTING";
    const r = await ownerMergePr(cfg, input());
    expect(r).toMatchObject({ ok: true, waiting: true });
    const first = mergeEntry(`${REPO}#1`)!;
    expect(first).toMatchObject({ state: "resolving", rounds: 1 });
    const task = readDoc(P("tasks", "inbox", `${first.taskId}.md`));
    expect(task.meta.gate_override).toBeUndefined(); // reads outside code: it may not merge
    expect(task.body).toContain("merge-head:");

    await runMergeQueue(cfg, {}, LATER()); // still working
    expect(openTasks().length).toBe(1);
    live = { state: "OPEN", mergeable: "CONFLICTING", headRefOid: NEXT }; // main moved on while it worked
    finish(first.taskId!, `Resolved. merge-head: ${NEXT}`);
    await runMergeQueue(cfg, {}, LATER());
    const second = mergeEntry(`${REPO}#1`)!;
    expect(second).toMatchObject({ rounds: 2, headSha: NEXT });
    expect(second.taskId).not.toBe(first.taskId);

    const last = "c".repeat(40);
    live = { state: "OPEN", mergeable: "MERGEABLE", headRefOid: last };
    finish(second.taskId!, `Resolved. merge-head: ${last}`);
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.length).toBe(1);
    expect(merges[0].join(" ")).toContain(`--match-head-commit ${last} --subject Fix it (#1) --body Why`);
    expect(mergeEntries()).toEqual([]);
  });

  test("an agent that hands over no commit stops the merge and the owner is told", async () => {
    live.mergeable = "CONFLICTING";
    await ownerMergePr(cfg, input());
    const id = mergeEntry(`${REPO}#1`)!.taskId!;
    live.mergeable = "MERGEABLE";
    finish(id, "The merge hides a new network call, do not merge.");
    const notices: string[] = [];
    await runMergeQueue(cfg, { onNotice: (t) => notices.push(t) }, LATER());
    expect(merges).toEqual([]);
    expect(mergeEntry(`${REPO}#1`)).toMatchObject({ state: "held" });
    expect(notices.length).toBe(1);
    await runMergeQueue(cfg, { onNotice: (t) => notices.push(t) }, LATER());
    expect(notices.length).toBe(1);
  });

  test("its refusal survives a failed look at GitHub", async () => {
    live.mergeable = "CONFLICTING";
    await ownerMergePr(cfg, input());
    finish(mergeEntry(`${REPO}#1`)!.taskId!, "Do not merge.");
    const down = { gh: async () => ({ code: 1, out: "", err: "HTTP 502" }), git: fakeGit };
    live.mergeable = "MERGEABLE";
    setPrRunners(down);
    await runMergeQueue(cfg, {}, LATER());
    setPrRunners({ gh: async (args) => { if (args[1] === "merge") merges.push(args); return { code: 0, out: JSON.stringify({ title: "Fix it", ...live }), err: "" }; }, git: fakeGit });
    await runMergeQueue(cfg, {}, LATER());
    expect(merges).toEqual([]);
    expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
  });

  test("a head that git cannot vouch for is never merged; pressing again approves it", async () => {
    live.headRefOid = NEXT; pushed = "unknown";
    await ownerMergePr(cfg, input());
    for (let i = 0; i < 6; i++) await runMergeQueue(cfg, {}, LATER());
    expect(merges).toEqual([]);
    expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
    expect(await ownerMergePr(cfg, input(1, { headSha: NEXT }))).toMatchObject({ ok: true });
    expect(merges.length).toBe(1);
  });

  test("the base branch merged in by anyone is still what the owner approved", async () => {
    live.headRefOid = NEXT; pushed = "base-only";
    expect(await ownerMergePr(cfg, input())).toMatchObject({ ok: true });
    expect(merges[0]).toContain(NEXT);
  });

  test("a commit slipped in while the agent worked is not merged with its hand-over", async () => {
    live.mergeable = "CONFLICTING";
    await ownerMergePr(cfg, input());
    live = { state: "OPEN", mergeable: "MERGEABLE", headRefOid: NEXT }; pushed = "new-work";
    finish(mergeEntry(`${REPO}#1`)!.taskId!, `Resolved. merge-head: ${NEXT}`);
    await runMergeQueue(cfg, {}, LATER());
    expect(merges).toEqual([]);
    expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
  });

  test("a hand-resolved merge nobody vouches for is read by an agent first", async () => {
    live.headRefOid = NEXT;
    await ownerMergePr(cfg, input());
    expect(merges).toEqual([]);
    const { taskId } = mergeEntry(`${REPO}#1`)!;
    expect(readDoc(P("tasks", "inbox", `${taskId}.md`)).body).toContain("--remerge-diff");
    finish(taskId!, `Only the conflict. merge-head: ${NEXT}`);
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.length).toBe(1);
  });

  test("canceling while GitHub is being asked wins", async () => {
    setPrRunners({ gh: async (args) => {
      if (args[1] === "merge") merges.push(args);
      if (args[1] === "view") await dispatchPrAction(cfg, { repo: REPO, number: 1, action: "cancel_merge" });
      return { code: 0, out: JSON.stringify({ title: "Fix it", ...live }), err: "" };
    }, git: fakeGit });
    await ownerMergePr(cfg, input());
    expect(merges).toEqual([]);
    expect(mergeEntries()).toEqual([]);
  });

  test("a failed task may still be retried; a task the owner canceled is not started again", async () => {
    live.mergeable = "CONFLICTING";
    await ownerMergePr(cfg, input());
    const id = mergeEntry(`${REPO}#1`)!.taskId!;
    finish(id, "Broke", "failed");
    await runMergeQueue(cfg, {}, LATER());
    expect(openTasks()).toEqual([]);
    mkdirSync(P("tasks", "rejected"), { recursive: true });
    renameSync(P("tasks", "failed", `${id}.md`), P("tasks", "rejected", `${id}.md`));
    await runMergeQueue(cfg, {}, LATER());
    rmSync(P("tasks", "rejected", `${id}.md`));
    expect(openTasks()).toEqual([]);
    expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
  });

  test("changes requested after the press stop it; a review the owner merged over does not", async () => {
    const no = (submittedAt: string, login = "bob") => ({ state: "CHANGES_REQUESTED", submittedAt, author: { login } });
    live.reviews = [no("2020-01-01T00:00:00Z")];
    refusals = ["HTTP 502"];
    await ownerMergePr(cfg, input(2));
    await runMergeQueue(cfg, {}, LATER());
    expect(merges.at(-1)).toContain("2");
    expect(mergeEntry(`${REPO}#2`)).toBeUndefined();
    // a second reviewer, after the press
    refusals = ["HTTP 502"];
    await ownerMergePr(cfg, input());
    live.reviews = [no("2020-01-01T00:00:00Z"), no("2099-01-01T00:00:00Z", "carol")];
    await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
    expect(merges.length).toBe(3);
    // carol approved in the end: nothing is left to look at
    live.reviews.push({ state: "APPROVED", submittedAt: "2099-01-02T00:00:00Z", author: { login: "carol" } });
    await ownerMergePr(cfg, input(3));
    expect(mergeEntry(`${REPO}#3`)).toBeUndefined();
  });

  test("a review that came in before GitHub could be asked for the first time still counts as after the press", async () => {
    live.reviews = [{ state: "CHANGES_REQUESTED", submittedAt: new Date(Date.now() - 30_000).toISOString(), author: { login: "bob" } }];
    const r = await ownerMergePr(cfg, { ...input(), opId: `merge:${REPO}#1:${Date.now() - 60_000}` }); // reached this machine a minute late
    expect(r.ok).toBe(false);
    expect(merges).toEqual([]);
  });

  test("a Request Changes in the review ledger after the press stops it: the owner's own PRs have it nowhere else", async () => {
    const file = P("reviews", "longbridge__nsh#1.md");
    mkdirSync(P("reviews"), { recursive: true });
    const round = (n: number, verdict: string) => `## 2026-12-29 · T-0001 · round ${n} · head ${HEAD.slice(0, 9)} · ${verdict}\n- Important: it leaks\n\n`;
    try {
      writeFileSync(file, round(1, "❌ Request Changes"));
      refusals = ["HTTP 502"];
      await ownerMergePr(cfg, input()); // over round 1
      await runMergeQueue(cfg, {}, LATER());
      expect(merges.length).toBe(2);
      refusals = ["HTTP 502"];
      await ownerMergePr(cfg, input());
      writeFileSync(file, round(1, "❌ Request Changes") + round(2, "❌ Request Changes"));
      await runMergeQueue(cfg, {}, LATER());
      expect(mergeEntry(`${REPO}#1`)?.state).toBe("held");
      expect(merges.length).toBe(3);
    } finally { rmSync(file, { force: true }); }
  });

  test("a press that reaches this machine late is judged by what the app showed then", async () => {
    const file = P("reviews", "longbridge__nsh#1.md");
    mkdirSync(P("reviews"), { recursive: true });
    try {
      writeFileSync(file, `## 2026-12-29 · T-0001 · round 1 · head ${HEAD.slice(0, 9)} · ❌ Request Changes\n- Important: it leaks\n`);
      expect(await ownerMergePr(cfg, { ...input(), ledgerSeen: "" })).toMatchObject({ ok: false });
      expect(await ownerMergePr(cfg, { ...input(), baseRef: "release", ledgerSeen: `2026-12-29|${HEAD.slice(0, 9)}|1|T-0001` })).toMatchObject({ ok: false });
      expect(merges).toEqual([]);
      expect(await ownerMergePr(cfg, { ...input(), baseRef: "main", ledgerSeen: `2026-12-29|${HEAD.slice(0, 9)}|1|T-0001` })).toMatchObject({ ok: true });
      expect(merges.length).toBe(1);
    } finally { rmSync(file, { force: true }); }
  });

  test("a title edited while an agent works on the conflicts stays", async () => {
    const patched: string[] = [];
    live = { ...live, mergeable: "CONFLICTING", title: "Old" };
    setPrRunners({ gh: async (args) => {
      if (args[1] === "view") return { code: 0, out: JSON.stringify({ isDraft: false, baseRefName: "main", ...live }), err: "" };
      if (args.includes("PATCH")) patched.push(args.at(-1)!);
      return { code: 0, out: "{}", err: "" };
    }, git: fakeGit });
    await ownerMergePr(cfg, input(1, { subject: "Old (#1)" }));
    live = { ...live, mergeable: "MERGEABLE", title: "Better" };
    finish(mergeEntry(`${REPO}#1`)!.taskId!, `Resolved. merge-head: ${HEAD}`);
    await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntries()).toEqual([]);
    expect(patched).toEqual([]);
  });

  test("another base branch is another PR: it stops, also when the head only took in that branch", async () => {
    live.baseRefName = "release"; refusals = ["HTTP 502"];
    await ownerMergePr(cfg, input());
    live = { ...live, baseRefName: "someones-branch", headRefOid: NEXT }; pushed = "base-only";
    await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntry(`${REPO}#1`)).toMatchObject({ state: "held", headSha: HEAD });
    expect(merges.length).toBe(1);
  });

  test("a title edited while it waits stays", async () => {
    const patched: string[] = [];
    let ready = false;
    setPrRunners({ gh: async (args) => {
      if (args[1] === "view") return { code: 0, out: JSON.stringify({ isDraft: false, title: "Old", baseRefName: "main", ...live }), err: "" };
      if (args.includes("PATCH")) patched.push(args.at(-1)!);
      if (args[1] === "merge" && !ready) return { code: 1, out: "", err: "HTTP 502" };
      return { code: 0, out: "{}", err: "" };
    }, git: fakeGit });
    await ownerMergePr(cfg, input());
    ready = true; live.title = "Edited meanwhile";
    await runMergeQueue(cfg, {}, LATER());
    expect(patched).toEqual(["title=Fix it"]);
    expect(mergeEntries()).toEqual([]);
  });

  test("a repository without a checkout on this machine is cloned once to compare commits", async () => {
    const clones: string[][] = [], cwds = new Set<string>();
    setPrRunners({
      gh: async (args) => {
        if (args[0] === "repo") { clones.push(args); mkdirSync(join(args[3], ".git"), { recursive: true }); return { code: 0, out: "", err: "" }; }
        return { code: 0, out: args[1] === "view" ? JSON.stringify({ isDraft: false, title: "Fix it", baseRefName: "main", ...live, headRefOid: NEXT }) : "{}", err: "" };
      },
      git: async (cwd, args) => {
        cwds.add(cwd);
        const [own, base, tree] = ["1", "2", "3"].map((c) => c.repeat(40));
        return { code: 0, out: args[0] === "rev-list" ? `${NEXT} ${own} ${base}\n` : args[0] === "rev-parse" || args[0] === "merge-tree" ? tree : "", err: "" };
      },
    });
    const there = { resources: { work_dirs: [work], workspace_dir: join(work, "ws") } };
    for (const n of [1, 2]) expect(await ownerMergePr(there, input(n, { repo: "raisl/rails" }))).toMatchObject({ ok: true });
    expect(mergeEntries()).toEqual([]);
    expect(clones.length).toBe(1);
    expect([...cwds]).toEqual([join(work, "ws", "pr-compare", "raisl-_rails")]);
  });

  test("a stuck repository does not keep another one waiting", async () => {
    let release = () => {};
    const stuck = new Promise<void>((r) => { release = r; });
    const merged: string[] = [];
    let first = true;
    setPrRunners({ gh: async (args) => {
      const repo = args[args.indexOf("-R") + 1];
      if (args[1] === "view") {
        if (repo === "a/stuck") await stuck;
        return { code: 0, out: JSON.stringify({ isDraft: false, title: "Fix it", baseRefName: "main", ...live }), err: "" };
      }
      if (args[1] === "merge") { if (first) { first = false; return { code: 1, out: "", err: "HTTP 502" }; } merged.push(repo); }
      return { code: 0, out: "", err: "" };
    }, git: fakeGit });
    await ownerMergePr(cfg, input(1, { repo: "b/fine" }));
    const hanging = ownerMergePr(cfg, input(1, { repo: "a/stuck" }));
    await runMergeQueue(cfg, {}, LATER());
    expect(merged).toEqual(["b/fine"]);
    release();
    await hanging;
    expect(merged).toEqual(["b/fine", "a/stuck"]);
  });

  test("an unknown refusal is held after three tries, a PR merged by hand is settled", async () => {
    refusals = Array(3).fill("Resource not accessible by personal access token");
    await ownerMergePr(cfg, input());
    await runMergeQueue(cfg, {}, LATER());
    await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntry(`${REPO}#1`)).toMatchObject({ state: "held" });
    expect(mergeEntry(`${REPO}#1`)!.note).toContain("Resource not accessible");
    live.state = "MERGED";
    expect(await ownerMergePr(cfg, input())).toMatchObject({ ok: true });
    expect(mergeEntries()).toEqual([]);
  });

  test("canceling or requesting changes ends it", async () => {
    refusals = ["HTTP 502", "HTTP 502"];
    await ownerMergePr(cfg, input());
    expect(await dispatchPrAction(cfg, { repo: REPO, number: 1, action: "cancel_merge" })).toMatchObject({ ok: true });
    await ownerMergePr(cfg, input(2));
    await ownerOverridePr(cfg, { repo: REPO, number: 2, status: "changes_requested", reason: "No" });
    rmSync(P("reviews", "longbridge__nsh#2.md"), { force: true });
    await runMergeQueue(cfg, {}, LATER());
    expect(mergeEntries()).toEqual([]);
    expect(merges.length).toBe(2);
  });

  test("leaves the lists that ask the owner for a press until it is held", async () => {
    const node = { number: 1, url: `https://github.com/${REPO}/pull/1`, title: "Fix it", createdAt: "2026-12-29T00:00:00Z", updatedAt: "2026-12-29T00:00:00Z", headRefOid: HEAD, mergeable: "MERGEABLE", reviewDecision: "APPROVED",
      repository: { nameWithOwner: REPO }, author: { login: "alice" }, latestOpinionatedReviews: { nodes: [{ state: "APPROVED", submittedAt: "2026-12-29T00:00:00Z", author: { login: "huacnlee" } }] } };
    setPrRunners({ gh: async (args) => args[1] === "graphql"
      ? { code: 0, out: JSON.stringify({ data: { r0: { pullRequests: { nodes: [node] } } } }), err: "" }
      : args[1] === "view" ? { code: 0, out: JSON.stringify({ title: "Fix it", ...live }), err: "" } : { code: 1, out: "", err: "HTTP 502" }, git: fakeGit });
    await refreshPrSnapshot({ github: { repos: [REPO] } }, { force: true });
    expect(filterPrs(getPrSnapshot().items, { filter: "ready" }).length).toBe(1);
    await ownerMergePr(cfg, input());
    const items = getPrSnapshot().items;
    expect(filterPrs(items, { filter: "ready" })).toEqual([]);
    expect(filterPrs(items, { filter: "merging" }).length).toBe(1);
    expect(prCounts(items)).toMatchObject({ ready: 0, merging: 1 });
    live.isDraft = true;
    await runMergeQueue(cfg, {}, LATER());
    expect(filterPrs(getPrSnapshot().items, { filter: "ready" }).length).toBe(1);
  });
});

test("a command that hangs still answers, as something to try again", async () => {
  // bun, not sh: the Windows service has only Git's `cmd` folder on its PATH, without sh. The helper keeps the pipes open.
  const helper = `Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"] }); setTimeout(() => {}, 20000)`;
  const r = await runBounded([process.execPath, "-e", helper], 1_000);
  expect(r.code).toBe(124);
  expect(classifyRefusal(r.err)).toBe("temporary");
  expect(await runBounded([process.execPath, "-e", `console.log("hi"); process.exit(3)`], 30_000)).toMatchObject({ code: 3, out: "hi\n" });
});

test("refusals from GitHub", () => {
  expect(classifyRefusal("GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)")).toBe("temporary");
  expect(classifyRefusal("X Pull request a/b#1 is not mergeable: the merge commit cannot be cleanly created.")).toBe("temporary");
  expect(classifyRefusal("X Pull request a/b#1 is not mergeable: the base branch policy prohibits the merge.")).toBe("blocked");
  expect(classifyRefusal("GraphQL: Squash merges are not allowed on this repository. (mergePullRequest)")).toBe("unknown");
});

describe("what changed since the owner looked, with real git", () => {
  let dir = "", work = "";
  const run = async (args: string[], cwd = work) => {
    const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const commit = async (file: string, text: string) => { writeFileSync(join(work, file), text); await run(["add", "."]); await run(["commit", "-qm", file]); return sha(); };
  const sha = async () => (await run(["rev-parse", "HEAD"])).out.trim();
  const check = async (approved: string) => { const head = await sha(); await run(["push", "-qf", "origin", "main", `HEAD:refs/pull/1/head`]); return headChange((a) => run(a), 1, "main", approved, head); };
  let approved = "";
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noop-head-")); work = join(dir, "work"); mkdirSync(work);
    await run(["init", "-q", "--bare", join(dir, "origin.git")], dir);
    await run(["init", "-q", "-b", "main"]); await run(["remote", "add", "origin", join(dir, "origin.git")]);
    await commit("a", "1\n"); await run(["checkout", "-qb", "pr"]); approved = await commit("b", "pr\n");
    await run(["checkout", "-q", "main"]); await commit("c", "main\n"); await run(["checkout", "-q", "pr"]);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a plain merge of the base branch", async () => {
    await run(["merge", "-q", "--no-edit", "main"]);
    expect(await check(approved)).toBe("base-only");
  });
  test("a merge of the base branch that carries something else", async () => {
    await run(["merge", "-q", "--no-commit", "main"]); await commit("evil", "x\n");
    expect(await check(approved)).toBe("resolved");
  });
  test("a commit of its own, a merge of another branch, rewritten history", async () => {
    await run(["merge", "-q", "--no-edit", "main"]); await commit("d", "new\n");
    expect(await check(approved)).toBe("new-work");
    await run(["checkout", "-q", "-b", "side", approved]); await commit("e", "side\n");
    await run(["checkout", "-q", "-B", "pr", approved]); await run(["merge", "-q", "--no-ff", "--no-edit", "side"]);
    expect(await check(approved)).toBe("new-work");
    await run(["checkout", "-q", "-B", "pr", "main"]); await commit("b", "pr\n");
    expect(await check(approved)).toBe("new-work");
  });
  test("a git that fails half way is no answer", async () => {
    for (const cmd of ["--is-ancestor", "--write-tree"]) {
      const flaky = async (args: string[]) => args.includes(cmd) ? { code: 124, out: "", err: "timed out" }
        : { code: 0, out: args[0] === "rev-list" ? `${NEXT} ${"1".repeat(40)} ${"2".repeat(40)}` : "", err: "" };
      expect(await headChange(flaky, 1, "main", HEAD, NEXT)).toBe("unknown");
    }
  });
  test("a commit nobody has", async () => { expect(await check("d".repeat(40))).toBe("unknown"); });
});
