import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterPrs, isPrReadyToMerge, isStaleRc, prCounts, prExcerpt, sortPrs } from "../app/prs";
import { P, list, readDoc, writeDoc } from "../src/core";
import {
  buildPrGraphqlQueries,
  detectBodyRisks,
  dispatchPrAction,
  getPrSnapshot,
  ledgerPath,
  normalizePrNode,
  ownerMergePr,
  ownerOverridePr,
  parseProjectRepos,
  parseReviewLedger,
  refreshPrSnapshot,
  resetPrCacheForTest,
  resolveReviewStatus,
  setPrRunners,
} from "../src/prs";

let tmp = "";
let savedReviews = new Map<string, string>();

beforeEach(() => {
  resetPrCacheForTest();
  tmp = mkdtempSync(join(tmpdir(), "noop-prs-test-"));
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  mkdirSync(P("tasks", "active"), { recursive: true });
  mkdirSync(P("tasks", "waiting"), { recursive: true });
  mkdirSync(P("tasks", "blocked"), { recursive: true });
  mkdirSync(P("decisions", "open"), { recursive: true });
  mkdirSync(P("decisions", "closed"), { recursive: true });
  mkdirSync(P("reviews"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
});

afterEach(() => {
  setPrRunners({});
  resetPrCacheForTest();
  savedReviews.clear();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("repo discovery & GraphQL builder", () => {
  test("extracts repos from projects.md table and links", () => {
    const md = `## Core
| repo | local | notes |
|---|---|---|
| longbridge/nsh | ~/work/nsh | main |
| longbridge/gpui-kit | ~/work/gpui-kit | |
See also https://github.com/huacnlee/nex and https://github.com/longbridge/gpui-fast.git
`;
    expect(parseProjectRepos(md)).toEqual([
      "longbridge/nsh",
      "longbridge/gpui-kit",
      "huacnlee/nex",
      "longbridge/gpui-fast",
    ]);
  });

  test("batches repos into single GraphQL query with personal aliases", () => {
    const qs = buildPrGraphqlQueries(["longbridge/nsh", "longbridge/gpui-kit"]);
    expect(qs.length).toBe(1);
    expect(qs[0]).toContain("mine: search");
    expect(qs[0]).toContain("reviewRequested: search");
    expect(qs[0]).toContain('r0: repository(owner: "longbridge", name: "nsh")');
    expect(qs[0]).toContain('r1: repository(owner: "longbridge", name: "gpui-kit")');
  });
});

describe("ledger parsing & authoritative review status", () => {
  test("parses multi-round NSH ledger with perf regression replacing earlier approve", () => {
    const ledger = `# longbridge/nsh#8559
## 2026-12-28 · T-17530 · head 95b78b76c9 · ✅ Approve · round 2
- Tight lines keep their height. No API.
## 2026-12-28 · T-17560 · head 95b78b76c9 · ❌ Request Changes · round 3 (owner: zero regression; replaces the ✅ of round 2)
- Important: every text pays for the check: measure +10 instructions, prepare +2.8–5% with views.
- security: S1 (text_view test path) · nothing found
`;
    const parsed = parseReviewLedger(ledger, "95b78b76c9abcdef0123456789");
    expect(parsed.entry?.verdict).toBe("changes_requested");
    expect(parsed.entry?.round).toBe(3);
    expect(parsed.entry?.matchesHead).toBe(true);
    expect(parsed.risks.perfRegression).toBe(true);
    expect(parsed.risks.security).toContain("S1");
  });

  test("a later ordinary review does not discard an owner override on the same head", () => {
    const ledger = `# o/r#1
## 2026-12-28 · T-1 · head abcdef1234 · ✅ Approve · round 2 (owner override)
- Owner accepts.
## 2026-12-28 · T-2 · head abcdef1234 · ❌ Request Changes · round 3
- Important: something.
`;
    const parsed = parseReviewLedger(ledger, "abcdef1234567890");
    expect(parsed.entry?.ownerOverride).toBe(true);
    expect(parsed.entry?.verdict).toBe("approve");
  });

  test("detects Public API changes from ledger or PR body unless explicitly cleared", () => {
    const ledger = `# longbridge/gpui-kit#5259
## 2026-12-28 · T-17566 · head e2aaa17d6b · 💡 comment · round 1
- Public API: CarouselContent::spring. Recommend not adding.
`;
    const parsed = parseReviewLedger(ledger, "e2aaa17d6b123456");
    expect(parsed.entry?.verdict).toBe("decision");
    expect(parsed.risks.apiChange).toBe(true);
    expect(parsed.risks.apiSummary).toContain("CarouselContent::spring");

    const fromBody = detectBodyRisks("## Summary\nFix\n\n## Public API\nAdds `Tree::onItemPress`.\n", { apiChange: false, perfRegression: false });
    expect(fromBody.apiChange).toBe(true);

    const clearedByLedger = detectBodyRisks("## Public API\nNone\n", { apiChange: false, perfRegression: false }, "No API change");
    expect(clearedByLedger.apiChange).toBe(false);
  });

  test("a review that says the public API stays as it is raises no API flag", () => {
    const flags = (line: string) => parseReviewLedger(`# longbridge/nsh#1\n## 2026-12-29 · T-17794 · head 4b18817829 · ✅ Approve · round 1\n- ${line}\n`, "4b18817829").risks;
    for (const line of [
      "无公开 API 变化；CI 的 check、clippy 失败在本 PR 没改的文件。", "没有公开 API，每次开菜单只跑一次。", "无新增/变更公开 API", "无新公开 API，Design record 合规。", "公开 API 不变，21 个测试通过。",
      "No new public API.", "New public API: no", "Public API added: none (pub(crate) only)", "Bug fix, no source/API change.", "Fixed; no new pub name.",
    ]) expect({ line, apiChange: flags(line).apiChange }).toEqual({ line, apiChange: false });
    for (const line of [
      "新增公开 API `Tree::onItemPress`。", "New public API: DiffState::set_files_collapsed", "No Important. Adds public API `replace_ranges`.",
      "**Public API**: one `nsh.json` key. No Rust/TS API.", "没有必要新增公开 API `foo`，建议不收。",
      "Public API: no objection to `foo`.",
    ]) expect({ line, apiChange: flags(line).apiChange }).toEqual({ line, apiChange: true });
  });

  test("a regression test is no performance regression", () => {
    const flags = (line: string) => parseReviewLedger(`# longbridge/nsh#1\n## 2026-12-29 · head 4b18817829 · ✅ Approve\n- ${line}\n`, "4b18817829").risks;
    for (const line of ["The new regression test fails on main.", "作者表无变慢。", "No case slower with a client; peak memory equal."])
      expect({ line, perf: flags(line).perfRegression }).toEqual({ line, perf: false });
    for (const line of ["Performance regression: 108.3 ms, 58.9 ms on main.", "Regression test passes, but scrolling is slower.", "Important (perf): +14% commit; regression test added.", "Important: start and load +0.05%; peak memory at or below main.", "长文本变慢 6%。"])
      expect({ line, perf: flags(line).perfRegression }).toEqual({ line, perf: true });
  });

  test("a risk shows what the review wrote, never the heading of its entry", () => {
    const { risks } = parseReviewLedger("# r\n## 2026-12-29 · T-17676 · head f81817444 · 💡 API card sent\n- Waits for the owner.\n", "f81817444");
    expect(risks.apiChange).toBe(true);
    expect(risks.apiSummary).toBeUndefined();
  });

  test("an older round that found no API change does not clear a later head", () => {
    const { latestText, risks } = parseReviewLedger("# r\n## 2026-12-28 · head aaaaaaa1 · ✅ Approve · round 1\n- No new public API.\n## 2026-12-29 · head bbbbbbb2 · ✅ Approve · round 2\n- Conflict fixed.\n", "bbbbbbb2");
    expect(detectBodyRisks("## Public API\nAdds `X::y`.\n", risks, latestText).apiChange).toBe(true);
  });

  test("a Public API section that lists nothing raises no flag", () => {
    const flag = (sec: string) => detectBodyRisks(`## Public API\n${sec}\n\n## Testing\nok\n`, { apiChange: false, perfRegression: false }).apiChange;
    for (const sec of ["None.", "None: a bug fix inside the backend.", "- No new names.", "No public API change.", "No.", "无"]) expect({ sec, flag: flag(sec) }).toEqual({ sec, flag: false });
    for (const sec of ["Adds `Tree::onItemPress`.", "None of the names change, `press` takes one more field.", "No change to `a`; adds `b`."]) expect({ sec, flag: flag(sec) }).toEqual({ sec, flag: true });
  });

  test("a Public API section is read past the blank line under its heading", () => {
    const risks = (sec: string) => detectBodyRisks(`## Public API\n\n${sec}\n\n## Testing\n\nok\n`, { apiChange: false, perfRegression: false });
    for (const sec of ["None.", "No new public names.", "`None`", "Not applicable.", "_None_", "<!-- every new name -->\nNone", "<!-- every new name -->", "-"])
      expect({ sec, flag: risks(sec).apiChange }).toEqual({ sec, flag: false });
    for (const [sec, shown] of [
      ["- `nsh-core`: `Role::Splitter`", "`nsh-core`: `Role::Splitter`"],
      ["<!-- every new name -->\n\nAdds `x`.", "Adds `x`."],
      ["-\nsh-dev: `SceneQuery::ScrollSnaps`", "sh-dev: `SceneQuery::ScrollSnaps`"], // an empty bullet first
      ["| | |\n|---|---|\n| New names | `font-size` |", "| New names | `font-size` |"],
      ["```rust\nfn park()\n```", "fn park()"],
      ["None for apps. `head_deadline` is new and hidden from the docs.", "None for apps. `head_deadline` is new and hidden from the docs."],
    ]) expect({ sec, ...risks(sec) }).toEqual({ sec, apiChange: true, perfRegression: false, apiSummary: shown });
  });

  test("NEVER trusts spoofable GitHub Approved label without real review or trusted ledger", () => {
    const r = resolveReviewStatus({
      author: "contributor",
      reviewDecision: null,
      opinionatedReviews: [],
      labels: ["Approved"],
      headSha: "abcdef1234567",
    });
    expect(r.status).toBe("pending");
    expect(r.source).toBe("none");
    expect(r.labelUnverified).toBe(true);
  });

  test("authoritative precedence: owner override > real GitHub review > trusted local ledger for own PR", () => {
    // 1. Own PR approved via trusted local ledger matching head SHA (GitHub forbids self-approve)
    const own = resolveReviewStatus({
      author: "huacnlee",
      reviewDecision: null,
      opinionatedReviews: [],
      ledger: { date: "2026-12-28", headSha: "1111111", verdict: "approve", summary: "ok", matchesHead: true },
      headSha: "1111111aaaa",
    });
    expect(own.status).toBe("approved");
    expect(own.source).toBe("ledger");

    // 2. Real GitHub APPROVED review on contributor PR
    const gh = resolveReviewStatus({
      author: "alice",
      reviewDecision: "APPROVED",
      opinionatedReviews: [{ state: "APPROVED", author: { login: "huacnlee" }, submittedAt: "2026-12-28T01:00:00Z" }],
      headSha: "2222222aaaa",
    });
    expect(gh.status).toBe("approved");
    expect(gh.source).toBe("github");

    // 3. Owner override on current head beats GitHub APPROVED
    const overridden = resolveReviewStatus({
      author: "alice",
      reviewDecision: "APPROVED",
      opinionatedReviews: [{ state: "APPROVED", author: { login: "bot" }, submittedAt: "2026-12-28T01:00:00Z" }],
      ledger: { date: "2026-12-28", headSha: "2222222", verdict: "changes_requested", summary: "perf", ownerOverride: true, matchesHead: true },
      headSha: "2222222aaaa",
    });
    expect(overridden.status).toBe("changes_requested");
    expect(overridden.source).toBe("owner");
  });
});

describe("sorting, filtering & excerpt", () => {
  test("ranks clean green Approved first, surfaces conflicts & stale RC (>7d)", () => {
    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const mk = (overrides: any) =>
      normalizePrNode(
        {
          number: 1,
          url: "https://github.com/longbridge/nsh/pull/1",
          title: "PR",
          body: "<!-- comment -->\n## Summary\nFixes edge case cleanly.\n",
          isDraft: false,
          createdAt: "2026-12-20T00:00:00Z",
          updatedAt: "2026-12-28T10:00:00Z",
          baseRefName: "main",
          headRefName: "fix/a",
          headRefOid: "aaaaaaa1111111",
          mergeable: "MERGEABLE",
          reviewDecision: null,
          author: { login: "alice" },
          repository: { nameWithOwner: "longbridge/nsh", squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false },
          labels: { nodes: [] },
          reviewThreads: { nodes: [] },
          latestOpinionatedReviews: { nodes: [] },
          reviews: { nodes: [] },
          comments: { nodes: [] },
          commits: { nodes: [{ commit: { committedDate: "2026-12-28T09:00:00Z", statusCheckRollup: { state: "PENDING", contexts: { nodes: [] } } } }] },
          ...overrides,
        },
        { ownerGithub: "huacnlee", involvesMe: false, links: { tasks: new Map(), decisions: new Map() }, readLedger: () => null, nowMs },
      )!;

    const approvedClean = mk({ number: 10, reviewDecision: "APPROVED" });
    const conflicting = mk({ number: 11, mergeable: "CONFLICTING", reviewDecision: "APPROVED" });
    const staleRc = mk({
      number: 12,
      reviewDecision: "CHANGES_REQUESTED",
      commits: { nodes: [{ commit: { committedDate: "2026-12-15T00:00:00Z", statusCheckRollup: null } }] },
    });
    const draft = mk({ number: 13, isDraft: true });

    expect(isPrReadyToMerge(approvedClean)).toBe(true); // CI pending does NOT block ready-to-merge!
    expect(isPrReadyToMerge(conflicting)).toBe(false);
    expect(isStaleRc(staleRc)).toBe(true);
    expect(staleRc.staleRcDays).toBeGreaterThanOrEqual(13);
    expect(prExcerpt(approvedClean.body)).toBe("Fixes edge case cleanly.");

    const ordered = sortPrs([draft, staleRc, conflicting, approvedClean]);
    expect(ordered.map((x) => x.number)).toEqual([10, 11, 12, 13]);

    expect(filterPrs(ordered, { filter: "ready" }).map((x) => x.number)).toEqual([10]);
    expect(filterPrs(ordered, { filter: "conflicts" }).map((x) => x.number)).toEqual([11]);
    expect(filterPrs(ordered, { filter: "stale_rc" }).map((x) => x.number)).toEqual([12]);
    expect(prCounts(ordered)).toMatchObject({ total: 4, ready: 1, conflicts: 1, staleRc: 1 });
  });
});

describe("ownerMergePr, ownerOverridePr & dispatchPrAction", () => {
  test("merges pinned to headRefOid without waiting for CI, and withdraws pure-merge decision card", async () => {
    const cardPath = P("decisions", "open", "D-9901.md");
    writeDoc(cardPath, {
      id: "D-9901",
      task: "T-9901",
      question: "Merge https://github.com/longbridge/nsh/pull/8631?",
      options: "A: Merge | B: Wait",
    }, "Merge PR #8631");

    const calls: string[][] = [];
    setPrRunners({
      gh: async (args) => {
        calls.push(args);
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            out: JSON.stringify({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "deadbeef1234567890", title: "Fix attach" }),
            err: "",
          };
        }
        if (args[0] === "pr" && args[1] === "merge") {
          return { code: 0, out: "Merged", err: "" };
        }
        return { code: 0, out: "{}", err: "" };
      },
    });

    const notices: string[] = [];
    const res = await ownerMergePr(
      { github: { default_merge_method: "squash" } },
      { repo: "longbridge/nsh", number: 8631, headSha: "deadbeef1234567890", method: "squash" },
      { onNotice: (t) => notices.push(t) },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.withdrawnCards).toEqual(["D-9901"]);
    expect(calls.some((c) => c.includes("--match-head-commit") && c.includes("deadbeef1234567890"))).toBe(true);
    expect(existsSync(cardPath)).toBe(false);
    expect(existsSync(P("decisions", "closed", "D-9901.md"))).toBe(true);
    expect(notices.length).toBe(1);
    try { rmSync(P("decisions", "closed", "D-9901.md"), { force: true }); } catch {}
  });

  test("refuses merge when head SHA moved or PR has conflicts", async () => {
    setPrRunners({
      gh: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return { code: 0, out: JSON.stringify({ state: "OPEN", isDraft: false, mergeable: "CONFLICTING", headRefOid: "abcdef1234567" }), err: "" };
        }
        return { code: 0, out: "", err: "" };
      },
    });
    const r1 = await ownerMergePr({}, { repo: "longbridge/nsh", number: 100, headSha: "abcdef1234567" });
    expect(r1.ok).toBe(false);

    setPrRunners({
      gh: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return { code: 0, out: JSON.stringify({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "9999999999999" }), err: "" };
        }
        return { code: 0, out: "", err: "" };
      },
    });
    const r2 = await ownerMergePr({}, { repo: "longbridge/nsh", number: 100, headSha: "abcdef1234567" });
    expect(r2.ok).toBe(false);
  });

  test("ownerOverridePr submits real GitHub review and writes authoritative owner override into ledger", async () => {
    const calls: string[][] = [];
    setPrRunners({
      gh: async (args) => {
        calls.push(args);
        if (args[0] === "pr" && args[1] === "view") {
          return { code: 0, out: JSON.stringify({ headRefOid: "cafebabe123456", author: { login: "contrib" }, title: "Perf" }), err: "" };
        }
        return { code: 0, out: "", err: "" };
      },
    });

    const r = await ownerOverridePr(
      { owner: { github: "huacnlee" } },
      { repo: "longbridge/nsh", number: 99999, status: "changes_requested", reason: "Slower hot path by 4%" },
    );
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c[0] === "pr" && c[1] === "review" && c.includes("--request-changes"))).toBe(true);
    const fp = ledgerPath("longbridge/nsh", 99999);
    expect(existsSync(fp)).toBe(true);
    const content = readFileSync(fp, "utf8");
    expect(content).toContain("owner override");
    expect(content).toContain("Slower hot path by 4%");
    try { rmSync(fp, { force: true }); } catch {}
  });

  test("dispatchPrAction deduplicates open tasks for same PR & action (saves tokens)", async () => {
    setPrRunners({
      gh: async () => ({ code: 0, out: "{}", err: "" }),
      git: async () => ({ code: 1, out: "tree\nsrc/conflict.rs\n", err: "" }),
    });
    const r1 = await dispatchPrAction({}, { repo: "longbridge/nsh", number: 88888, action: "resolve_conflict" });
    expect(r1.ok).toBe(true);
    const r2 = await dispatchPrAction({}, { repo: "longbridge/nsh", number: 88888, action: "resolve_conflict" });
    expect(r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect(r2.reused).toBe(true);
      expect(r2.taskId).toBe(r1.taskId);
      const taskFile = P("tasks", "inbox", `${r1.taskId}.md`);
      expect(existsSync(taskFile)).toBe(true);
      const body = readFileSync(taskFile, "utf8");
      expect(body).toContain("NEVER rebase or force-push");
      expect(body).toContain("wait_kind");
      try { rmSync(taskFile, { force: true }); } catch {}
    }
  });

  test("dispatchPrAction: exact PR identity, distinct conflict action, concurrency, opId replay", async () => {
    setPrRunners({ gh: async () => ({ code: 0, out: "{}", err: "" }), git: async () => ({ code: 1, out: "tree\nsrc/x.rs\n", err: "" }) });
    const files: string[] = [];
    const track = (r: any) => { if (r.ok) files.push(P("tasks", "inbox", `${r.taskId}.md`)); return r; };
    try {
      const a = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77771, action: "review" }));
      const b = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 7777, action: "review" }));
      expect(b.reused).toBeUndefined();
      expect(b.taskId).not.toBe(a.taskId);
      const c = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77772, action: "resolve_conflict" }));
      const d = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77772, action: "resolve_conflict_and_merge" }));
      expect(d.reused).toBeUndefined();
      expect(d.taskId).not.toBe(c.taskId);
      const [e, f] = (await Promise.all([
        dispatchPrAction({}, { repo: "longbridge/nsh", number: 77773, action: "review" }),
        dispatchPrAction({}, { repo: "longbridge/nsh", number: 77773, action: "review" }),
      ])).map(track);
      expect(e.taskId).toBe(f.taskId);
      const g = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77774, action: "custom", note: "x", opId: "op-replay-1" }));
      const h = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77774, action: "custom", note: "x", opId: "op-replay-1" }));
      expect(h.taskId).toBe(g.taskId);
    } finally {
      for (const f of files) try { rmSync(f, { force: true }); } catch {}
    }
  });

  test("API risk detection: blank line after heading, and history cannot clear current head", () => {
    const flags = { apiChange: false, perfRegression: false };
    expect(detectBodyRisks("## Public API\n\nAdds Tree::onItemPress.\n", flags).apiChange).toBe(true);
    const ledger = "# x\n\n## 2026-12-01 · head aaaaaaaaaa · ✅ Approve\n- No API change.\n";
    expect(parseReviewLedger(ledger, "bbbbbbbbbbbb").currentHeadText).toBeUndefined();
    expect(parseReviewLedger(ledger, "aaaaaaaaaa123").currentHeadText).toContain("No API change");
  });

  test("refreshPrSnapshot fetches GraphQL once and populates snapshot", async () => {
    setPrRunners({
      gh: async (args) => {
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            code: 0,
            out: JSON.stringify({
              data: {
                mine: { nodes: [] },
                reviewRequested: {
                  nodes: [
                    {
                      number: 42,
                      url: "https://github.com/longbridge/nsh/pull/42",
                      title: "engine: Clean text cache",
                      body: "Short description of text cache fix.",
                      isDraft: false,
                      createdAt: "2026-12-27T00:00:00Z",
                      updatedAt: "2026-12-28T05:00:00Z",
                      baseRefName: "main",
                      headRefName: "fix/cache",
                      headRefOid: "1234567890abcdef",
                      mergeable: "MERGEABLE",
                      reviewDecision: "APPROVED",
                      author: { login: "alice" },
                      repository: { nameWithOwner: "longbridge/nsh", squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true },
                      labels: { nodes: [] },
                      reviewThreads: { nodes: [] },
                      latestOpinionatedReviews: { nodes: [{ state: "APPROVED", submittedAt: "2026-12-28T04:00:00Z", author: { login: "huacnlee" }, body: "✅ LGTM" }] },
                      reviews: { nodes: [] },
                      comments: { nodes: [] },
                      commits: { nodes: [{ commit: { committedDate: "2026-12-28T03:00:00Z", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
                    },
                  ],
                },
              },
            }),
            err: "",
          };
        }
        return { code: 0, out: "{}", err: "" };
      },
    });
    const snap = await refreshPrSnapshot({ github: { repos: ["longbridge/nsh"] } }, { force: true });
    expect(snap.items.length).toBe(1);
    expect(snap.items[0].id).toBe("longbridge/nsh#42");
    expect(snap.items[0].reviewStatus).toBe("approved");
    expect(getPrSnapshot().items.length).toBe(1);
  });

  test("a reason reaches the task whole; without one the task says so and names the card the commit was accepted on", async () => {
    const head = "cafebabe12345678", repo = "longbridge/nsh", number = 88883, pr = `${repo}#${number}`, cfg = { github: { repos: [repo] } };
    const card = P("decisions", "closed", "D-J9983.md"), other = P("decisions", "closed", "D-J9984.md");
    const commit = { committedDate: "2026-12-31T08:00:00Z" };
    const node = { number, state: "OPEN", commits: { nodes: [{ commit }] }, title: "Give back pictures", headRefOid: head, author: { login: "contrib" }, repository: { nameWithOwner: repo } };
    const openTasks = (ref: string) => list(P("tasks", "inbox"), /^T-.*\.md$/).map((p) => ({ p, ...readDoc(p) })).filter((t) => t.meta.pr === ref);
    setPrRunners({ gh: async (args) => ({ code: 0, err: "", out: args[1] === "graphql" ? JSON.stringify({ data: { r0: { pullRequests: { nodes: [node] } } } })
      : args[1] === "view" ? JSON.stringify({ headRefOid: head, author: { login: "contrib" } }) : "" }) });
    const answered = (p: string, id: string, by: string, about: string) => writeDoc(p, { id, question: "Take it?", answer: "A", answered_by: by, answered: "2026-12-31T09:57:07Z" }, `https://github.com/${about}`);
    const approve = (sha: string) => writeFileSync(ledgerPath(repo, number), `# ${pr}\n\n## 2026-12-31 · T-0001 (reviewer) · head ${sha} · ✅ Approve · round 1\n- D-J9983 A, D-J9984 A\n- check: pass\n`);
    const seen = async () => { await refreshPrSnapshot(cfg, { force: true }); return getPrSnapshot().items.find((x) => x.id === pr)?.ownerAccepted?.id; };
    const press = (reason: string) => ownerOverridePr(cfg, { repo, number, status: "changes_requested", reason, dispatchFix: true });
    try {
      mkdirSync(P("reviews"), { recursive: true });
      answered(other, "D-J9984", "owner(chat)", `${repo}/pull/${number}1`); // another PR's card
      approve(head);
      answered(card, "D-J9983", "judge", `${repo}/pull/${number}`);
      expect(await seen()).toBeUndefined(); // the owner did not answer this one
      answered(card, "D-J9983", "owner(chat)", `${repo}/pull/${number}`);
      approve("0123456789");
      expect(await seen()).toBeUndefined(); // that was another commit
      approve(head);
      commit.committedDate = "2026-12-31T10:00:00Z";
      expect(await seen()).toBeUndefined(); // pushed after the answer, maybe because of it
      commit.committedDate = "2026-12-31T08:00:00Z";
      expect(await seen()).toBe("D-J9983");

      await press("");
      expect(getPrSnapshot().items.find((x) => x.id === pr)?.ownerAccepted).toBeUndefined();
      let [task] = openTasks(pr);
      expect(task.body).toContain("**No reason was written.**");
      expect(task.body).toContain("accepted this same commit on D-J9983");
      rmSync(task.p);

      const why = `关窗后重开太慢，"88 ms" 不能接受。${"很长的说明，".repeat(300)}先别合并`;
      await press(why);
      [task] = openTasks(pr);
      expect(task.body).toContain(why);
      expect(task.body).not.toContain("No reason was written");
      expect(readFileSync(ledgerPath(repo, number), "utf8")).toContain(why);
    } finally {
      for (const t of openTasks(pr)) rmSync(t.p, { force: true });
      for (const p of [card, other, ledgerPath(repo, number)]) rmSync(p, { force: true });
    }
  });
});
