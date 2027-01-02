import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterPrs, isPrReadyToMerge, isStaleRc, prCounts, prExcerpt, sortPrs } from "../app/prs";
import { P, list, newTask, readDoc, writeDoc } from "../src/core";
import {
  buildPrGraphqlQueries,
  configuredPrRepos,
  detectBodyRisks,
  dispatchPrAction,
  getPrSnapshot,
  hydratePrDetail,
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
  syncPrReposWithConfig,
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

    const res = await ownerMergePr(
      { github: { default_merge_method: "squash" } },
      { repo: "longbridge/nsh", number: 8631, headSha: "deadbeef1234567890", method: "squash" },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.withdrawnCards).toEqual(["D-9901"]);
    expect(calls.some((c) => c.includes("--match-head-commit") && c.includes("deadbeef1234567890"))).toBe(true);
    expect(existsSync(cardPath)).toBe(false);
    expect(existsSync(P("decisions", "closed", "D-9901.md"))).toBe(true);
    try { rmSync(P("decisions", "closed", "D-9901.md"), { force: true }); } catch {}
  });

  test("opening a pull request keeps what its review says about the API", async () => {
    const node = (body: string) => ({
      number: 77777, url: "https://github.com/longbridge/nsh/pull/77777", title: "Fix", state: "OPEN", body, isDraft: false,
      createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T06:00:00Z", baseRefName: "main", headRefName: "fix", headRefOid: "aaaaaaaa11111111",
      reviewDecision: null, author: { login: "alice" }, repository: { nameWithOwner: "longbridge/nsh" }, labels: { nodes: [] }, latestOpinionatedReviews: { nodes: [] },
    });
    let listed = "", opened = "";
    setPrRunners({
      gh: async (args) => ({
        code: 0, err: "",
        out: JSON.stringify({ data: args.some((a) => a.includes("pullRequest(number:")) ? { d0: { pullRequest: node(opened) } } : { r0: { pullRequests: { nodes: [node(listed)] } } } }),
      }),
    });
    const cfg = { github: { repos: ["longbridge/nsh"] } };
    const flags = async () => {
      const list = async () => (await refreshPrSnapshot(cfg, { force: true })).items[0].risks.apiChange;
      return [await list(), (await hydratePrDetail(cfg, "longbridge/nsh", 77777))!.risks.apiChange, await list()];
    };
    listed = opened = "## Public API\n\n`open_path` now works on iOS.\n";
    expect(await flags()).toEqual([true, true, true]);
    // a section far down in a long description
    listed = opened = `${"x".repeat(17_000)}\n\n${listed}`;
    expect(await flags()).toEqual([true, true, true]);
    // the author took the change back after the list was read
    opened = "## Public API\n\nNone.\n";
    expect((await flags()).slice(0, 2)).toEqual([true, false]);
    opened = listed;
    writeFileSync(ledgerPath("longbridge/nsh", 77777), "# longbridge/nsh#77777\n## 2026-12-28 · head aaaaaaaa · ✅ Approve\n- No public API change.\n");
    try {
      expect(await flags()).toEqual([false, false, false]);
      // and what only the review found stays
      listed = opened = "## Public API\n\nNone.\n";
      writeFileSync(ledgerPath("longbridge/nsh", 77777), "# longbridge/nsh#77777\n## 2026-12-28 · head aaaaaaaa · ❌ Request Changes\n- Public API: adds `x`.\n- Scrolling is slower.\n- security: S1 · read\n");
      expect(await flags()).toEqual([true, true, true]);
      expect((await hydratePrDetail(cfg, "longbridge/nsh", 77777))!.risks).toMatchObject({ perfRegression: true, security: "S1 · read" });
    } finally { rmSync(ledgerPath("longbridge/nsh", 77777), { force: true }); }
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
    if (r.ok && r.taskId) rmSync(P("tasks", "inbox", `${r.taskId}.md`), { force: true });
    try { rmSync(fp, { force: true }); } catch {}
  });

  test("a review of a PR about conflicts is no agent on its conflicts", async () => {
    setPrRunners({ gh: async () => ({ code: 0, out: "{}", err: "" }), git: async () => ({ code: 1, out: "tree\nsrc/a.rs\n", err: "" }) });
    const id = newTask("Review longbridge/nsh#88889 (git: Show conflict markers)", "", { agent: "reviewer", extra: { pr: "longbridge/nsh#88889", pr_action: "review" } });
    const r = await dispatchPrAction({}, { repo: "longbridge/nsh", number: 88889, action: "resolve_conflict" });
    if (!r.ok) throw new Error(r.error);
    expect(r.reused).toBeUndefined();
    for (const t of [id, r.taskId]) rmSync(P("tasks", "inbox", `${t}.md`), { force: true });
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

  test("dispatchPrAction: exact PR identity, distinct action, concurrency, opId replay", async () => {
    setPrRunners({ gh: async () => ({ code: 0, out: "{}", err: "" }), git: async () => ({ code: 1, out: "tree\nsrc/x.rs\n", err: "" }) });
    const files: string[] = [];
    const track = (r: any) => { if (r.ok) files.push(P("tasks", "inbox", `${r.taskId}.md`)); return r; };
    try {
      const a = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77771, action: "review" }));
      const b = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 7777, action: "review" }));
      expect(b.reused).toBeUndefined();
      expect(b.taskId).not.toBe(a.taskId);
      const c = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77772, action: "resolve_conflict" }));
      const d = track(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 77772, action: "review" }));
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

  const openTasksFor = (pr: string) => list(P("tasks", "inbox"), /^T-.*\.md$/).map((p) => ({ p, ...readDoc(p) })).filter((t) => t.meta.pr === pr);

  test("Request Changes with a fix, pressed twice, posts one review and asks one agent; more words go to that agent", async () => {
    const reviews: string[][] = [];
    setPrRunners({ gh: async (args) => {
      if (args[1] === "review") reviews.push(args);
      if (args[1] === "view") await Bun.sleep(20);
      return { code: 0, out: args[1] === "view" ? JSON.stringify({ headRefOid: "cafebabe123456", author: { login: "contrib" } }) : "", err: "" };
    } });
    const pr = "longbridge/nsh#88887", input = { repo: "longbridge/nsh", number: 88887, status: "changes_requested" as const, dispatchFix: true };
    try {
      const [a, b] = await Promise.all([
        ownerOverridePr({ owner: { github: "huacnlee" } }, { ...input, reason: "Slower by 4%", opId: "override:1" }),
        ownerOverridePr({ owner: { github: "huacnlee" } }, { ...input, reason: "Slower by 4%", opId: "override:2" }),
      ]);
      if (!a.ok || !b.ok) throw new Error("not changed");
      expect(reviews.length).toBe(1);
      // the owner's words stay in the team: GitHub gets the state, the agent words the rest for the author
      expect(reviews[0].at(-1)).toBe("Changes requested by owner. The details follow in a comment.");
      expect(b.taskId).toBe(a.taskId!);
      // each press hears how it ended
      for (const id of ["override:1", "override:2"]) expect(getPrSnapshot().ops!.find((o) => o.id === id)?.state).toBe("done");
      expect(openTasksFor(pr).map((t) => [t.meta.id, t.meta.pr_action])).toEqual([[a.taskId!, "fix_review"]]);

      const more = await ownerOverridePr({ owner: { github: "huacnlee" } }, { ...input, reason: "And the API is too wide" });
      expect(more).toMatchObject({ ok: true, taskId: a.taskId! });
      expect(reviews.length).toBe(2);
      // the other button that has the review met finds the same agent
      expect(await dispatchPrAction({}, { repo: "longbridge/nsh", number: 88887, action: "followup_stale" })).toMatchObject({ reused: true, taskId: a.taskId! });
      const [task, ...others] = openTasksFor(pr);
      expect(others).toEqual([]);
      expect(task.body).toContain("Slower by 4%");
      expect(task.body.split("## Owner follow-up")[1]).toContain("And the API is too wide");
    } finally {
      for (const t of openTasksFor(pr)) rmSync(t.p, { force: true });
      rmSync(ledgerPath("longbridge/nsh", 88887), { force: true });
    }
  });

  test("what the owner writes with a review never reaches GitHub; an agent words a request for the author", async () => {
    const calls: string[][] = [];
    let author = "contrib";
    setPrRunners({ gh: async (args) => {
      calls.push(args);
      return { code: 0, out: args[1] === "view" ? JSON.stringify({ headRefOid: "cafebabe123456", author: { login: author } }) : "", err: "" };
    } });
    const pr = "longbridge/nsh#88885", cfg = { owner: { github: "huacnlee" } };
    const press = (status: "approved" | "changes_requested", reason: string, dispatchFix = false) => ownerOverridePr(cfg, { repo: "longbridge/nsh", number: 88885, status, reason, dispatchFix });
    const posted = () => calls.filter((a) => a[1] === "review" || a[1] === "comment").map((a) => a.at(-1));
    try {
      const asked = await press("changes_requested", "这个性价比不行，打回");
      expect(openTasksFor(pr).map((t) => [t.meta.id, t.meta.pr_action])).toEqual([[(asked as { taskId: string }).taskId, "write_review"]]);
      expect(openTasksFor(pr)[0].body).toContain("这个性价比不行，打回");
      expect(openTasksFor(pr)[0].meta.title).not.toContain("性价比");
      author = "huacnlee"; // GitHub takes no review of one's own PR, so it is a comment
      expect(await press("changes_requested", "命名也不行")).toMatchObject({ taskId: (asked as { taskId: string }).taskId });
      await press("approved", "这次可以了");
      author = "contrib";
      await press("approved", "这次可以了");
      await press("changes_requested", "");
      expect(posted()).toEqual([
        "Changes requested by owner. The details follow in a comment.",
        "❌ Changes requested by owner. The details follow in a comment.",
        "✅ Approved by owner.",
        "Approved by owner.",
        "Changes requested by owner.",
      ]);
      expect(calls.flat().join(" ")).not.toMatch(/性价比|命名|可以了/);
      expect(openTasksFor(pr).length).toBe(1);
      expect(openTasksFor(pr)[0].body).toContain("命名也不行");
      // whoever makes the changes tells the author too: no second agent for the words alone
      const writer = openTasksFor(pr)[0], fix = await press("changes_requested", "Slower by 4%", true);
      expect(openTasksFor(pr).find((t) => t.meta.pr_action === "fix_review")!.body).toContain(`${writer.meta.id} is already writing to the author`);
      rmSync(writer.p);
      expect(await press("changes_requested", "And the API is too wide")).toMatchObject({ taskId: (fix as { taskId: string }).taskId });
      expect(openTasksFor(pr).map((t) => t.meta.pr_action)).toEqual(["fix_review"]);
      // approved after all: the one making the changes hears of it
      await press("approved", "");
      expect(openTasksFor(pr)[0].body).toMatch(/is approved now\. Stop here|已改为通过，到此为止/);
    } finally {
      for (const t of openTasksFor(pr)) rmSync(t.p, { force: true });
      rmSync(ledgerPath("longbridge/nsh", 88885), { force: true });
    }
  });

  test("a request for changes is not the answer to the card its PR's task waits on: another agent takes it", async () => {
    setPrRunners({ gh: async (args) => ({ code: 0, out: args[1] === "view" ? JSON.stringify({ headRefOid: "cafebabe123456", author: { login: "contrib" } }) : "", err: "" }) });
    const pr = "longbridge/nsh#88884", blocked = P("tasks", "blocked", "T-9988.md");
    mkdirSync(P("tasks", "blocked"), { recursive: true });
    writeDoc(blocked, { id: "T-9988", title: "Follow up", pr, pr_action: "followup_stale", decision: "D-9988" }, "body");
    try {
      const r = await ownerOverridePr({}, { repo: "longbridge/nsh", number: 88884, status: "changes_requested", reason: "Too slow", dispatchFix: true });
      expect((r as { taskId: string }).taskId).not.toBe("T-9988");
      expect(readDoc(blocked).body).not.toContain("Too slow");
      expect(openTasksFor(pr)[0].body).toContain("Too slow");
    } finally {
      for (const t of openTasksFor(pr)) rmSync(t.p, { force: true });
      rmSync(blocked, { force: true });
      rmSync(ledgerPath("longbridge/nsh", 88884), { force: true });
    }
  });

  test("presses that arrive together start one agent, and so do two messages to it", async () => {
    setPrRunners({ gh: async () => ({ code: 0, out: "{}", err: "" }), git: async () => { await Bun.sleep(10); return { code: 1, out: "tree\nsrc/a.rs\n", err: "" }; } });
    const pr = "longbridge/nsh#88886", ask = (action: "resolve_conflict" | "custom", note?: string) => dispatchPrAction({}, { repo: "longbridge/nsh", number: 88886, action, note });
    try {
      const [a, b] = await Promise.all([ask("resolve_conflict"), ask("resolve_conflict")]);
      expect(b).toMatchObject({ ok: true, reused: true, taskId: (a as { taskId: string }).taskId });
      const [c, d] = await Promise.all([ask("custom", "Check Android 16"), ask("custom", "And Android 15")]);
      expect(d).toMatchObject({ ok: true, reused: true, taskId: (c as { taskId: string }).taskId });
      expect(openTasksFor(pr).length).toBe(2);
      expect(openTasksFor(pr).find((t) => t.meta.pr_action === "custom")!.body).toContain("And Android 15");
    } finally {
      for (const t of openTasksFor(pr)) rmSync(t.p, { force: true });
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

  test("2-tier incremental sync reuses unchanged PR details, sorts discussions newest-first, and supports per-repo refresh", async () => {
    let gqlCalls: string[] = [];
    const indexNode = (repo: string, num: number, updatedAt: string, sha: string) => ({
      number: num,
      url: `https://github.com/${repo}/pull/${num}`,
      title: `PR #${num}`,
      isDraft: false,
      createdAt: "2026-12-27T00:00:00Z",
      updatedAt,
      baseRefName: "main",
      headRefName: `feat/${num}`,
      headRefOid: sha,
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      author: { login: "alice" },
      repository: { nameWithOwner: repo, squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false },
      labels: { nodes: [] },
      latestOpinionatedReviews: { nodes: [{ state: "APPROVED", submittedAt: "2026-12-28T04:00:00Z", author: { login: "huacnlee" }, body: "LGTM" }] },
    });
    const detailNode = {
      body: "Full body for #10",
      commits: { nodes: [{ commit: { committedDate: "2026-12-28T03:00:00Z", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] } } } }] },
      reviews: { nodes: [{ id: "rev-1", state: "APPROVED", submittedAt: "2026-12-28T04:00:00Z", author: { login: "huacnlee" }, body: "LGTM!" }] },
      comments: { nodes: [{ id: "cmt-1", createdAt: "2026-12-28T06:00:00Z", author: { login: "alice" }, body: "Thanks, addressed!" }] },
      reviewThreads: {
        nodes: [{
          isResolved: false,
          path: "src/app.ts",
          comments: { nodes: [{ id: "inl-1", createdAt: "2026-12-28T05:00:00Z", author: { login: "bob" }, body: "Nit: rename helper" }] },
        }],
      },
    };
    setPrRunners({
      gh: async (args) => {
        if (args[0] === "api" && args[1] === "graphql") {
          const qArg = args.find((a) => a.startsWith("query=")) ?? "";
          gqlCalls.push(qArg);
          if (qArg.includes("pullRequest(number:")) {
            return { code: 0, out: JSON.stringify({ data: { rateLimit: { remaining: 4990, cost: 1 }, d0: { pullRequest: detailNode }, d1: { pullRequest: detailNode } } }), err: "" };
          }
          if (qArg.includes('name: "gpui-kit"') && !qArg.includes('name: "nsh"')) {
            return {
              code: 0,
              out: JSON.stringify({
                data: {
                  rateLimit: { remaining: 4989, cost: 1 },
                  r0: { pullRequests: { nodes: [indexNode("longbridge/gpui-kit", 20, "2026-12-28T07:00:00Z", "bbbbbbbb11111111")] } },
                },
              }),
              err: "",
            };
          }
          return {
            code: 0,
            out: JSON.stringify({
              data: {
                rateLimit: { remaining: 4995, cost: 1 },
                mine: { nodes: [] },
                reviewRequested: { nodes: [] },
                r0: { pullRequests: { nodes: [indexNode("longbridge/nsh", 10, "2026-12-28T06:00:00Z", "aaaaaaaa11111111")] } },
                r1: { pullRequests: { nodes: [indexNode("longbridge/gpui-kit", 20, "2026-12-28T05:00:00Z", "bbbbbbbb00000000")] } },
              },
            }),
            err: "",
          };
        }
        return { code: 0, out: "{}", err: "" };
      },
    });

    const cfg = { github: { repos: ["longbridge/nsh", "longbridge/gpui-kit"] } };
    const s1 = await refreshPrSnapshot(cfg, { force: true });
    expect(s1.items.length).toBe(2);
    expect(gqlCalls.filter((q) => q.includes("pullRequest(number:")).length).toBe(0);
    expect(s1.rateLimit?.remaining).toBeGreaterThan(4900);

    const hydrated = await hydratePrDetail(cfg, "longbridge/nsh", 10);
    expect(hydrated?.id).toBe("longbridge/nsh#10");
    expect(hydrated?.detailFetchedAt).toBeTruthy();
    expect(hydrated?.discussions?.map((d) => `${d.kind}:${d.author}`)).toEqual(["comment:alice", "inline:bob", "review:huacnlee"]);

    gqlCalls = [];
    const s2 = await refreshPrSnapshot(cfg, { force: true });
    expect(gqlCalls.filter((q) => q.includes("pullRequest(number:")).length).toBe(0);
    expect(s2.items.find((x) => x.id === "longbridge/nsh#10")!.discussions?.length).toBe(3);

    gqlCalls = [];
    const s3 = await refreshPrSnapshot(cfg, { force: true, repo: "longbridge/gpui-kit" });
    expect(s3.items.map((x) => x.id).sort()).toEqual(["longbridge/gpui-kit#20", "longbridge/nsh#10"]);
    expect(s3.items.find((x) => x.id === "longbridge/gpui-kit#20")!.headSha).toBe("bbbbbbbb11111111");

    expect(
      normalizePrNode(
        { ...indexNode("longbridge/nsh", 99, "2026-12-28T06:00:00Z", "cccccccc11111111"), state: "MERGED" },
        { ownerGithub: "huacnlee", involvesMe: false, links: { tasks: new Map(), decisions: new Map() }, readLedger: () => null },
      ),
    ).toBeNull();
    setPrRunners({
      gh: async () => ({
        code: 0,
        out: JSON.stringify({ data: { rateLimit: { remaining: 4988 }, d0: { pullRequest: { ...detailNode, state: "MERGED" } } } }),
        err: "",
      }),
    });
    expect(await hydratePrDetail(cfg, "longbridge/nsh", 10)).toBeNull();
    expect(getPrSnapshot().items.some((x) => x.id === "longbridge/nsh#10")).toBe(false);

    expect(configuredPrRepos({ github: { repos: ["longbridge/nsh"] } })).toEqual(["longbridge/nsh"]);
    const afterPrune = syncPrReposWithConfig({ github: { repos: ["longbridge/nsh"] } });
    expect(afterPrune.repos).toEqual(["longbridge/nsh"]);
    expect(afterPrune.items.some((x) => x.repo === "longbridge/gpui-kit")).toBe(false);
  });
});
