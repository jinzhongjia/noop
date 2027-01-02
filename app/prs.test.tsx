import { describe, expect, open, test } from "nsh/test";
import { createDemoHub } from "./demo";
import type { PrSnapshot } from "./prs";

describe("PRs demo API", () => {
  test("lists seeded PRs, merges without waiting for CI, dispatches conflict fix, and overrides review status", async () => {
    const hub = createDemoHub({ pace: 0 });
    const snap = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(snap.items.length).toBe(10);
    // Clean green Approved PR (#8625, even with CI pending) ranks first
    expect(snap.items[0].id).toBe("longbridge/nsh#8625");
    expect(snap.items[0].reviewStatus).toBe("approved");
    expect(snap.items[0].ci.state).toBe("pending");
    expect(snap.items[0].privateReports?.length).toBeGreaterThan(0);
    expect(snap.items[0].linkedTasks?.length).toBeGreaterThan(0);

    // Edit PR title updates immediately in snapshot
    const edited = await hub.handle("POST", "/api/prs/title", {
      repo: "longbridge/nsh",
      number: 8625,
      title: "android: Skip predictive-back preview for side & top modal panels",
    });
    expect(edited.status).toBe(200);
    const afterTitle = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(afterTitle.items[0].title).toBe("android: Skip predictive-back preview for side & top modal panels");

    // Direct merge works even while CI is pending
    const merged = await hub.handle("POST", "/api/prs/merge", {
      repo: "longbridge/nsh",
      number: 8625,
      headSha: snap.items[0].headSha,
      method: "squash",
    });
    expect(merged.status).toBe(200);
    const afterMerge = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(afterMerge.items.some((p) => p.id === "longbridge/nsh#8625")).toBe(false);

    // Conflicting PR cannot be merged directly, dispatches agent task instead
    const conflictMerge = await hub.handle("POST", "/api/prs/merge", {
      repo: "longbridge/nsh",
      number: 8631,
      headSha: "1122334455667788",
      method: "squash",
    });
    expect(conflictMerge.status).toBe(400);
    const conflictFix = await hub.handle("POST", "/api/prs/action", {
      repo: "longbridge/nsh",
      number: 8631,
      action: "resolve_conflict",
    });
    expect(conflictFix.status).toBe(200);
    expect(String((conflictFix.data as { taskId?: string }).taskId)).toMatch(/^T-/);

    // Owner override flips status immediately
    const ov = await hub.handle("POST", "/api/prs/override", {
      repo: "longbridge/nsh",
      number: 8559,
      status: "approved",
      reason: "Perf fix verified",
    });
    expect(ov.status).toBe(200);
    const afterOv = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(afterOv.items.find((p) => p.id === "longbridge/nsh#8559")?.reviewStatus).toBe("approved");
  });
});

describe("Pull Requests workspace in the app", () => {
  test("opens Pull Requests from sidebar, shows internal review & private reports, filters conflicts/stale RC, and merges", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");

    // Sidebar has a Pull Requests entry; the fork keeps its Channels section
    await app.press("id:sidebar-prs");
    await app.waitFor("id:prs-page");
    await app.waitFor("id:pr-detail-title");
    await app.waitFor("id:pr-ledger-summary");
    if (process.env.NOOP_SHOT) {
      await app.screenshot(`${process.env.NOOP_SHOT}/prs-dark.png`);
      await app.keyboard.press("mod+shift+l");
      await app.wait(250);
      await app.screenshot(`${process.env.NOOP_SHOT}/prs-light.png`);
      await app.keyboard.press("mod+shift+l");
      await app.wait(200);
    }

    // Open private internal review ledger directly from the PR Evidence card
    await app.waitFor("id:pr-linked-task-T-0116");
    await app.press("id:pr-linked-task-T-0116");
    await app.waitFor("text:/T-0116/");
    await app.press("label:Back to Pull Requests");
    await app.waitFor("id:prs-page");

    // Filter to conflicts → shows #8631 and Resolve conflicts primary action
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-resolve-conflict-btn");
    await app.press("id:pr-resolve-conflict-btn");

    // Filter to Stale RC (>7d) → shows gpui-kit#5259 with Follow up action and API risk banner
    await app.press("id:prs-filter-stale");
    await app.waitFor("id:pr-row-longbridge-gpui-kit-5259");
    await app.press("id:pr-row-longbridge-gpui-kit-5259");
    await app.waitFor("id:pr-risk-banner");
    await app.waitFor("id:pr-followup-stale-btn");

    // Back to Ready (Approved) → open Merge confirmation dialog and confirm merge without waiting for CI
    await app.press("id:prs-filter-ready");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-merge-btn");
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    await app.press("id:pr-merge-confirm-btn");
    await app.waitUntil(() => !app.shows("id:pr-row-longbridge-nsh-8625"));
  });

  test("Alt+2 resolve-and-merge on a conflicting PR is ignored while the search field has focus", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:prs-page");
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-resolve-conflict-btn");

    // typing in the search field: Alt+2 must not dispatch anything
    await app.press("id:prs-search-toggle");
    await app.waitFor("id:prs-search");
    await app.type("id:prs-search", "");
    await app.keyboard.press("alt+2");
    await app.wait(600);
    expect(app.shows("text:/Assigned to|Dispatched/")).toBe(false);
    expect(app.shows("text:/Merging|Dispatching/")).toBe(false);
  });
});

describe("Request Changes without a reason", () => {
  test("asks for one once, names the card the commit was accepted on, guards double-click, and allows submitting with or without a reason", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-more-btn");
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-override-btn");
    await app.press("id:pr-override-btn");
    await app.waitFor("id:pr-override-accepted");
    expect(app.shows("id:pr-override-no-reason")).toBe(false);

    // first press asks for a reason; immediate second press (double click) keeps the dialog open
    await app.press("id:pr-override-confirm");
    await app.waitFor("id:pr-override-no-reason");
    await app.press("id:pr-override-confirm");
    expect(app.shows("id:pr-override-confirm")).toBe(true);
    expect(app.shows("id:pr-override-no-reason")).toBe(true);

    // blanks still count as no reason; real text clears the warning and submits
    await app.type("id:pr-override-reason", "  ");
    expect(app.shows("id:pr-override-no-reason")).toBe(true);
    await app.type("id:pr-override-reason", "Slower on Android 16");
    await app.waitUntil(() => !app.shows("id:pr-override-no-reason"));
    await app.press("id:pr-override-confirm");
    await app.waitUntil(() => !app.shows("id:pr-override-confirm"));
  });

  test("a second press after the double-click guard goes on without a reason", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-more-btn");
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-override-btn");
    await app.press("id:pr-override-btn");
    await app.waitFor("id:pr-override-confirm");
    await app.press("id:pr-override-confirm");
    await app.waitFor("id:pr-override-no-reason");
    await app.wait(700);
    await app.press("id:pr-override-confirm");
    await app.waitUntil(() => !app.shows("id:pr-override-confirm"));
  });
});
