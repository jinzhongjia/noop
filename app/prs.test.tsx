import { describe, expect, open, test } from "nsh/test";
import { createDemoHub } from "./demo";
import { descriptionBody } from "./prs/PrCommon";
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

    // Merging a conflicting PR keeps the request while an agent resolves the conflicts
    const conflictMerge = await hub.handle("POST", "/api/prs/merge", {
      repo: "longbridge/nsh",
      number: 8631,
      headSha: "1122334455667788",
      method: "squash",
    });
    expect(conflictMerge.status).toBe(200);
    const requested = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(requested.items.find((p) => p.id === "longbridge/nsh#8631")?.merge?.state).toBe("resolving");
    await hub.handle("POST", "/api/prs/action", { repo: "longbridge/nsh", number: 8631, action: "cancel_merge" });
    const canceled = (await hub.handle("GET", "/api/prs")).data as PrSnapshot;
    expect(canceled.items.find((p) => p.id === "longbridge/nsh#8631")?.merge).toBe(undefined);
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

test("only the title a description opens with is left out, whatever comments surround it", () => {
  expect(descriptionBody("## Description\n\nText")).toBe("Text");
  expect(descriptionBody("<!-- a -->\n<!-- b -->\n## Description\nText\n## Description")).toBe("Text\n## Description");
  const kept = "<!-- a -->\nReal intro\n\n<!-- b -->\n## Description\ntext";
  expect(descriptionBody(kept)).toBe(kept);
  expect(descriptionBody("## Description of the bug\nText")).toBe("## Description of the bug\nText");
  const many = "<!-- x -->\n".repeat(400) + "Text";
  expect(descriptionBody(many)).toBe(many);
});

describe("Pull Requests workspace in the app", () => {
  test("opens Pull Requests from sidebar, shows internal review & private reports, filters conflicts/stale RC, and merges", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");

    // Sidebar has Pull Requests; the fork keeps its Channels section
    expect(app.shows("id:side-channels")).toBe(true);
    await app.press("id:sidebar-prs");
    await app.waitFor("id:prs-page");
    await app.waitFor("id:pr-detail-title");
    // GitHub-style default Overview tab: internal review on top, then the ~1-page Markdown PR description with its Show more toggle, and discussions below
    await app.waitFor("id:pr-description-pane");
    await app.waitFor("id:pr-desc-text");
    await app.waitFor("id:pr-desc-toggle");
    await app.waitFor("id:pr-ledger-summary");
    expect(app.layout("id:pr-ledger-summary")!.y).toBeLessThan(app.layout("id:pr-description-pane")!.y);
    await app.waitFor("id:pr-discussions");
    await app.waitFor("id:pr-discussion-d-8625-1");
    await app.waitFor("id:prs-repo-menu");
    expect(app.shows("id:prs-filter-all")).toBe(false);
    expect(app.shows("id:pr-edit-title-btn")).toBe(false);
    await app.waitFor("id:pr-row-longbridge-nsh-8625");

    // Expand full PR description inline and collapse back to ~1-page cap
    await app.press("id:pr-desc-toggle");
    await app.waitFor("text:Show less");
    await app.press("id:pr-desc-toggle");
    await app.waitFor("text:Show more");

    // Zoom right detail pane hides PR list for wider reading while keeping zoom button at the exact same screen coordinates
    await app.waitFor("id:pr-detail-zoom");
    expect(app.shows("id:prs-list-column")).toBe(true);
    const zoomBefore = app.layout("id:pr-detail-zoom")!;
    await app.press("id:pr-detail-zoom");
    await app.waitUntil(() => !app.shows("id:prs-list-column"));
    // reading full width, the cards line up with the composer
    expect(app.layout("id:pr-description-pane")!.x).toBe(app.layout("id:pr-composer")!.x);
    expect(app.layout("id:pr-description-pane")!.width).toBe(app.layout("id:pr-composer")!.width);
    const zoomAfter = app.layout("id:pr-detail-zoom")!;
    expect(zoomAfter.x).toBe(zoomBefore.x);
    expect(zoomAfter.y).toBe(zoomBefore.y);
    await app.press("id:pr-detail-zoom");
    await app.waitFor("id:prs-list-column");
    if (process.env.NOOP_SHOT) {
      await app.screenshot(`${process.env.NOOP_SHOT}/prs-dark.png`);
      await app.keyboard.press("mod+shift+l");
      await app.wait(250);
      await app.screenshot(`${process.env.NOOP_SHOT}/prs-light.png`);
      await app.keyboard.press("mod+shift+l");
      await app.wait(200);
    }

    // Persistent PR chat composer dispatches/continues Task conversation directly in the embedded Chat tab
    await app.waitFor("id:pr-composer-input");
    await app.type("id:pr-composer-input", "Double check Android 16 edge-to-edge padding");
    await app.press("id:pr-composer-send");
    await app.waitFor("id:pr-chat-pane");
    await app.waitFor("text:/Double check Android 16 edge-to-edge padding/");

    // Details tab holds linked Noop tasks, private reports, and CI; open linked task directly
    await app.press("id:pr-tab-details");
    await app.waitFor("id:pr-linked-task-T-0116");
    await app.press("id:pr-linked-task-T-0116");
    await app.waitFor("text:/T-0116/");
    await app.press("label:Back to Pull Requests");
    await app.waitFor("id:prs-page");

    // Filter to conflicts within default first repo (nsh) → shows #8631 and Resolve conflicts primary action
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    // Leaving Pull Requests and returning remembers the last selected filter tab (Conflicts)
    await app.press("text:Channel");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-resolve-conflict-btn");
    await app.press("id:pr-resolve-conflict-btn");

    // Switch project via Dropdown Menu (no "All repos" option) → gpui-kit → Stale RC shows #5259 with API risk banner
    await app.press("id:prs-repo-menu");
    await app.waitFor("id:prs-repo-longbridge-gpui-kit");
    expect(app.shows("id:prs-repo-all")).toBe(false);
    await app.press("id:prs-repo-longbridge-gpui-kit");
    await app.press("id:prs-filter-changes");
    await app.waitFor("id:pr-row-longbridge-gpui-kit-5259");
    await app.press("id:pr-row-longbridge-gpui-kit-5259");
    await app.waitFor("id:pr-risk-banner");
    // The banner says what the review wrote, with no label of its own in front that could contradict it
    expect(app.shows("text:/Public API change —|涉及 Public API 变更/")).toBe(false);
    await app.waitFor("id:pr-followup-stale-btn");

    // Switch back to nsh → non-Approved PR (#8559) lives under Changes tab with the author's new commits marked, hides green Merge button and requires explicit bypass via ··· menu
    await app.press("id:prs-repo-menu");
    await app.waitFor("id:prs-repo-longbridge-nsh");
    await app.press("id:prs-repo-longbridge-nsh");
    await app.press("id:prs-filter-changes");
    await app.waitFor("id:pr-row-longbridge-nsh-8559");
    await app.waitFor("id:pr-row-pushed-8559");
    if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/prs-changes.png`);
    await app.press("id:pr-row-longbridge-nsh-8559");
    await app.waitFor("id:pr-ask-review-btn");
    expect(app.shows("id:pr-merge-btn")).toBe(false);
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-bypass-merge-item");
    await app.press("id:pr-bypass-merge-item");
    await app.waitFor("id:pr-merge-bypass-warn");
    await app.keyboard.press("Escape");

    // Ready (Approved) → green Merge button opens confirmation dialog and merges without waiting for CI
    await app.press("id:prs-filter-ready");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-merge-btn");
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-close");
    const close = app.layout("id:pr-merge-close")!;
    expect([close.width, close.height]).toEqual([28, 28]);
    await app.press("id:pr-merge-close");
    await app.waitUntil(() => !app.shows("id:pr-merge-confirm"));
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    await app.press("id:pr-merge-confirm-btn");
    await app.waitUntil(() => !app.shows("id:pr-row-longbridge-nsh-8625"));
  });

  test("a PR whose merge was requested leaves the lists that ask for a press, says what is going on, and can be canceled", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:prs-page");
    expect(app.shows("id:prs-filter-merging")).toBe(false);
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-conflict-more");
    await app.press("id:pr-conflict-more");
    await app.waitFor("id:pr-resolve-and-merge-btn");
    await app.press("id:pr-resolve-and-merge-btn");
    await app.waitFor("id:prs-filter-merging");
    expect(app.shows("id:pr-row-longbridge-nsh-8631")).toBe(false);
    await app.press("id:prs-filter-merging");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-merge-note");
    expect(app.shows("id:pr-resolve-conflict-btn")).toBe(false);
    expect(app.shows("Merging on GitHub…")).toBe(false);
    if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/pr-merging.png`);
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-cancel-merge-item");
    await app.press("id:pr-cancel-merge-item");
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
  });

  test("an action an agent is on says so and takes no second press; a conflict being resolved can still be merged after", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:prs-page");
    const taskId = () => app.texts("id:pr-active-task-id")[0];
    const shot = async (name: string) => { if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/${name}.png`); };

    // a review already under way, started elsewhere
    await app.press("id:prs-filter-pending");
    await app.waitFor("id:pr-row-longbridge-nsh-8640");
    await app.press("id:pr-row-longbridge-nsh-8640");
    await app.waitFor("text:Reviewing…");
    const review = taskId();
    await expect(app.press("id:pr-ask-review-btn")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.keyboard.press("alt+1");
    await app.wait(50);
    expect(taskId()).toBe(review);
    await shot("review-on");

    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("text:Resolve conflicts");
    await shot("conflict-before");
    await app.press("id:pr-resolve-conflict-btn");
    await app.waitFor("text:Resolving conflicts…");
    await app.waitFor("id:pr-active-task-id");
    const first = taskId();
    await expect(app.press("id:pr-resolve-conflict-btn")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.keyboard.press("alt+1");
    await app.wait(50);
    expect(taskId()).toBe(first);
    await shot("conflict-after-dark");
    if (process.env.NOOP_SHOT) {
      await app.keyboard.press("mod+shift+l");
      await app.wait(250);
      await shot("conflict-after-light");
    }
    await app.press("id:pr-conflict-more");
    await app.waitFor("text:Merge once resolved");
    await shot("conflict-menu");
    await app.press("id:pr-resolve-and-merge-btn");
    await app.waitFor("id:prs-filter-merging");
    // canceled, it can be asked for again while the agent is still on the conflicts
    await app.press("id:prs-filter-merging");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-cancel-merge-item");
    await app.press("id:pr-cancel-merge-item");
    await app.press("id:prs-filter-conflicts");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("text:Resolving conflicts…");
    await app.press("id:pr-conflict-more");
    await app.waitFor("id:pr-resolve-and-merge-btn");
    await app.press("id:pr-resolve-and-merge-btn");
    await app.waitFor("id:prs-filter-merging");
  });

  test("Request Changes with a fix locks the PR's button until its agent is through, and leaves another review possible", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 1280, height: 820, platform: "macos" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    const shot = async (name: string) => { if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/${name}.png`); };
    const requestChanges = async (why: string) => {
      await app.press("id:pr-more-btn");
      await app.waitFor("id:pr-override-btn");
      await app.press("id:pr-override-btn");
      await app.waitFor("id:pr-override-confirm");
      await app.type("id:pr-override-reason", why);
      await app.press("id:pr-override-confirm");
      await app.waitUntil(() => !app.shows("id:pr-override-confirm"));
    };
    await requestChanges("Slower on Android 16");
    await app.press("id:prs-filter-changes");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("text:Making the changes…");
    const agent = app.texts("id:pr-active-task-id")[0];
    await expect(app.press("id:pr-ask-review-btn")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.keyboard.press("alt+1");
    await app.wait(50);
    expect(app.texts("id:pr-active-task-id")[0]).toBe(agent);
    await shot("fixing-dark");
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-review-btn");
    await shot("fixing-menu");
    await app.press("id:pr-review-btn");
    await app.waitFor("text:Reviewing…");
    // in the conversation its row says so as well
    await app.press("text:Channel");
    await app.waitFor("id:msg-pr-nsh#8625");
    expect(app.shows("id:msg-pr-merge-nsh#8625")).toBe(false);
  });

  test("iOS PR detail stays strictly within 390pt viewport without horizontal page overflow", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 390, height: 844, platform: "ios" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("label:Menu");
    await app.press("label:Menu");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-desc-text");

    const scrollBox = app.layout("id:pr-detail-scroll")!;
    const paneBox = app.layout("id:pr-description-pane")!;
    const descBox = app.layout("id:pr-desc-text")!;
    const headerBox = app.layout("id:pr-sticky-header")!;
    expect(scrollBox.width).toBeLessThanOrEqual(390);
    expect(headerBox.width).toBeLessThanOrEqual(390);
    expect(paneBox.width).toBeLessThanOrEqual(358);
    expect(descBox.width).toBeLessThanOrEqual(358);

    await app.drag("id:pr-desc-text", { x: -120, y: 0 });
    expect(app.layout("id:pr-desc-text")!.x).toBe(descBox.x);
  });

  for (const platform of ["ios", "android"] as const) {
    test(`${platform}: a PR is a page over the list, so back returns to the list, then to the chat`, async () => {
      const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 390, height: 844, platform });
      await app.waitFor("id:try-demo");
      await app.press("id:try-demo");
      await app.waitFor("label:Menu");
      await app.press("label:Menu");
      await app.waitFor("id:sidebar-prs");
      await app.press("id:sidebar-prs");
      await app.waitFor("id:prs-filter-conflicts");
      await app.press("id:prs-filter-conflicts");
      await app.waitFor("id:pr-row-longbridge-nsh-8631");
      await app.press("id:pr-row-longbridge-nsh-8631");
      await app.waitFor("id:pr-detail-title");
      expect(app.shows("id:pr-open-github")).toBe(platform === "android"); // iOS has it in the bar's menu
      await app.back();
      await app.waitFor("id:pr-row-longbridge-nsh-8631");
      expect(app.shows("id:pr-detail-title")).toBe(false);

      // a merged PR closes its page
      await app.press("id:prs-filter-ready");
      await app.waitFor("id:pr-row-longbridge-nsh-8625");
      await app.press("id:pr-row-longbridge-nsh-8625");
      await app.waitFor("id:pr-merge-btn");
      await app.press("id:pr-merge-btn");
      await app.waitFor("id:pr-merge-confirm-btn");
      await app.press("id:pr-merge-confirm-btn");
      await app.waitFor("id:prs-list-column");
      expect(app.shows("id:pr-row-longbridge-nsh-8625")).toBe(false);

      await app.back();
      await app.waitFor("id:composer");
      expect(app.shows("id:prs-list-column")).toBe(false);
    });
  }

  for (const platform of ["ios", "android", "macos", "windows"] as const) {
    test(`${platform}: the PR composer is one line high at rest, its text level with the send button`, async () => {
      const phone = platform === "ios" || platform === "android";
      const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: phone ? 390 : 1280, height: 844, platform });
      await app.waitFor("id:try-demo");
      await app.press("id:try-demo");
      if (phone) {
        await app.waitFor("label:Menu");
        await app.press("label:Menu");
      }
      await app.waitFor("id:sidebar-prs");
      await app.press("id:sidebar-prs");
      await app.waitFor("id:pr-row-longbridge-nsh-8625");
      await app.press("id:pr-row-longbridge-nsh-8625");
      await app.waitFor("id:pr-composer-input");
      const middle = (id: string) => { const b = app.layout(id)!; return b.y + b.height / 2; };
      expect(middle("id:pr-composer-input")).toBe(middle("id:pr-composer-send"));
      expect(middle("id:pr-composer-input")).toBe(middle("id:pr-composer"));
      const rest = app.layout("id:pr-composer")!.height;
      await app.type("id:pr-composer-input", "One\nTwo\nThree");
      expect(app.layout("id:pr-composer")!.height).toBeGreaterThan(rest);
      const end = (id: string) => { const b = app.layout(id)!; return b.y + b.height; };
      // the button is the circle alone: the room around it (6 on touch, 4 with a pointer) lines up with the field
      expect(end("id:pr-composer-input")).toBe(end("id:pr-composer-send") + (phone ? 6 : 4));
    });
  }

  test("iOS keeps a PR page's actions in the navigation bar: the repository, search and refresh over the list, the menu over a PR", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 390, height: 844, platform: "ios" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("label:Menu");
    await app.press("label:Menu");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    const above = (a: string, b: string) => { const x = app.layout(a)!; return x.y + x.height <= app.layout(b)!.y; };
    for (const id of ["id:prs-repo-menu", "id:prs-search-toggle", "id:prs-refresh"]) expect(above(id, "id:prs-filter-ready")).toBe(true);
    await app.press("id:prs-search-toggle");
    await app.waitFor("id:prs-search");
    await app.type("id:prs-search", "nothing like this");
    await app.waitUntil(() => !app.shows("id:pr-row-longbridge-nsh-8625"));
    await app.clear("id:prs-search");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-merge-btn");
    expect(above("id:pr-more-btn", "id:pr-sticky-header")).toBe(true);
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-open-github");
    await app.press("id:pr-override-btn");
    await app.waitFor("id:pr-override-cancel");
    await app.press("id:pr-override-cancel");
    await app.back();

    // conflicts: the split button stays on the page
    await app.waitFor("id:prs-filter-conflicts");
    await app.press("id:prs-filter-conflicts");
    await app.waitFor("id:pr-row-longbridge-nsh-8631");
    await app.press("id:pr-row-longbridge-nsh-8631");
    await app.waitFor("id:pr-resolve-conflict-btn");
    await app.press("id:pr-conflict-more");
    await app.waitFor("id:pr-resolve-and-merge-btn");
  });

  test("iOS confirms a merge in the system sheet: close, title and Merge in its bar, the whole commit message under it", async () => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 390, height: 844, platform: "ios" });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("label:Menu");
    await app.press("label:Menu");
    await app.waitFor("id:sidebar-prs");
    await app.press("id:sidebar-prs");
    await app.waitFor("id:pr-row-longbridge-nsh-8625");
    await app.press("id:pr-row-longbridge-nsh-8625");
    await app.waitFor("id:pr-merge-btn");
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    expect(app.shows("text:Squash and merge")).toBe(true);
    expect(app.shows("text:Merge")).toBe(true);
    // the desktop card's row of buttons is not there
    expect(app.shows("text:Cancel")).toBe(false);
    expect(app.shows("text:Confirm squash and merge")).toBe(false);
    // closing keeps the PR; what was typed is gone the next time
    await app.type("id:pr-merge-body-input", "Not this");
    await app.press("id:pr-merge-cancel");
    await app.waitUntil(() => !app.shows("id:pr-merge-confirm-btn"));
    expect(app.shows("id:pr-merge-btn")).toBe(true);
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    expect(app.shows("text:/Not this/")).toBe(false);

    await app.clear("id:pr-merge-subject-input");
    expect(app.accessibility("id:pr-merge-confirm-btn")?.disabled).toBe(true); // nothing merges without a title
    await app.type("id:pr-merge-subject-input", "android: Skip the preview (#8625)");
    await app.press("id:pr-merge-confirm-btn");
    await app.waitFor("id:prs-list-column");
    expect(app.shows("id:pr-row-longbridge-nsh-8625")).toBe(false);
  });

  test("a long description opens and closes in its card; a short one shows in full with nothing to press", async () => {
    const app = await open("./fixtures/pr-moves-on.tsx", { width: 1280, height: 1100, platform: "macos" });
    await app.waitFor("id:pr-desc-toggle");
    // the preview fades out right above the button, in the card
    const card = app.layout("id:pr-description-pane")!;
    const fade = app.layout("id:pr-desc-fade")!;
    const toggle = app.layout("id:pr-desc-toggle")!;
    expect(Math.round(fade.y + fade.height)).toBe(Math.round(toggle.y));
    expect(toggle.y + toggle.height <= card.y + card.height + 0.5).toBe(true);
    await app.press("id:pr-desc-toggle");
    await app.waitUntil(() => app.layout("id:pr-description-pane")!.height > card.height);
    expect(app.shows("id:pr-desc-fade")).toBe(false);
    await app.press("id:pr-desc-toggle");
    await app.waitUntil(() => app.layout("id:pr-description-pane")!.height === card.height);
    // #8625 gets conflicts and leaves the list: the page moves on to #8559, whose description is one line
    await app.keyboard.press("f9");
    await app.waitFor("text:Ensures headless text lines do not expand beyond explicit tight lineHeight values.");
    await app.waitUntil(() => !app.shows("id:pr-desc-toggle"));
  });

  test("a description closed from its end goes back to its card, not to the review above it", async () => {
    const app = await open("./fixtures/pr-moves-on.tsx", { width: 1280, height: 620, platform: "macos" });
    await app.waitFor("id:pr-desc-toggle");
    const closed = app.layout("id:pr-description-pane")!.height;
    await app.press("id:pr-desc-toggle");
    await app.waitFor("text:Show less");
    const pane = app.layout("id:pr-detail-scroll")!;
    await app.scroll("id:pr-detail-scroll", 5000);
    expect(app.layout("id:pr-description-pane")!.y).toBeLessThan(pane.y);
    await app.press("id:pr-desc-toggle");
    await app.waitUntil(() => app.layout("id:pr-description-pane")!.height === closed);
    await app.waitUntil(() => Math.abs(app.layout("id:pr-description-pane")!.y - pane.y) < 1);
  });

  test("a merged PR's page keeps its content until the page is gone, not empty behind the closing sheet", async () => {
    const app = await open("./fixtures/pr-page.tsx", { width: 390, height: 844, platform: "ios" });
    await app.waitFor("id:pr-merge-btn");
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    await app.press("id:pr-merge-confirm-btn");
    await app.waitFor("text:page asked to go");
    expect(app.shows("id:pr-detail-title")).toBe(true);
  });

  test("with the keyboard up, a PR's page ends above it: the title, the tabs and the first message stay in reach", async () => {
    const app = await open("./fixtures/pr-page.tsx", { width: 390, height: 844, platform: "ios" });
    await app.press("id:pr-tab-chat");
    await app.type("id:pr-composer-input", "one more thing");
    const box = (id: string) => app.layout(id)!;
    const title = box("id:pr-detail-title").y;
    await app.setKeyboardHeight(336);
    await app.waitUntil(() => box("id:pr-composer").y + box("id:pr-composer").height <= 844 - 336);
    const list = box("id:pr-detail-scroll");
    expect(list.y + list.height).toBeLessThanOrEqual(844 - 336);
    expect(list.height).toBeGreaterThan(200);
    expect(box("id:pr-detail-title").y).toBe(title);
    await app.setKeyboardHeight(0);
    await app.waitUntil(() => box("id:pr-detail-scroll").y + box("id:pr-detail-scroll").height === 844);
  });

  test("a PR's chat read at its end stays at its end when the keyboard comes up, and one scrolled up stays there", async () => {
    const app = await open("./fixtures/pr-page.tsx", { width: 390, height: 844, platform: "ios" });
    await app.press("id:pr-tab-chat");
    await app.type("id:pr-composer-input", `First line\n${"another line\n".repeat(50)}last line`);
    await app.press("id:pr-composer-send");
    await app.waitUntil(() => app.value("id:pr-composer-input") === "");
    const last = () => app.layout("text:/^First line/")!;
    const above = () => { const b = last(); return b.y + b.height <= app.layout("id:pr-composer")!.y; };
    // what is sent is shown
    await app.waitUntil(above);
    // the suggestion bar comes in while the chat still scrolls
    await app.setKeyboardHeight(290);
    await app.wait(80);
    await app.setKeyboardHeight(336);
    await app.waitUntil(() => app.layout("id:pr-composer")!.y < 844 - 336 && above());
    await app.setKeyboardHeight(0);
    await app.waitUntil(() => app.layout("id:pr-composer")!.y > 844 - 336 && above());
    await app.wait(600);
    await app.scroll("id:pr-detail-scroll", -600);
    const y = last().y;
    await app.setKeyboardHeight(336);
    await app.waitUntil(() => app.layout("id:pr-composer")!.y < 844 - 336);
    await app.wait(200);
    expect(last().y).toBe(y);
  });

  test("the confirmation keeps the PR it was opened for when the page moves on to another", async () => {
    const app = await open("./fixtures/pr-moves-on.tsx", { width: 1200, height: 820, platform: "macos" });
    await app.waitFor("id:pr-merge-btn");
    await app.press("id:pr-merge-btn");
    await app.waitFor("id:pr-merge-confirm-btn");
    await app.keyboard.press("f9");
    await app.waitUntil(() => !app.shows("id:pr-row-longbridge-nsh-8625"));
    await app.press("id:pr-merge-confirm-btn");
    await app.waitFor("text:asked to merge #8625");
  });

  test("iOS edits a PR's title and overrides its review in sheets too; Android keeps the centered card", async () => {
    for (const platform of ["ios", "android"] as const) {
      const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, width: 390, height: 844, platform });
      await app.waitFor("id:try-demo");
      await app.press("id:try-demo");
      await app.waitFor("label:Menu");
      await app.press("label:Menu");
      await app.waitFor("id:sidebar-prs");
      await app.press("id:sidebar-prs");
      await app.waitFor("id:pr-row-longbridge-nsh-8625");
      await app.press("id:pr-row-longbridge-nsh-8625");
      await app.waitFor("id:pr-more-btn");
      await app.press("id:pr-more-btn");
      await app.waitFor("id:pr-override-btn");
      await app.press("id:pr-override-btn");
      await app.waitFor("id:pr-override-confirm");
      expect(app.shows("text:Cancel")).toBe(platform === "android");
      await app.type("id:pr-override-reason", "Slower on Android 16");
      await app.press("id:pr-override-confirm");
      await app.waitUntil(() => !app.shows("id:pr-override-confirm"));
    }
  });
});

describe("Request Changes without a reason", () => {
  for (const platform of ["macos", "ios"] as const) {
    test(`asks for one once, and names the card the commit was accepted on (${platform})`, async () => {
      const phone = platform === "ios";
      const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, platform, ...(phone ? { width: 390, height: 844 } : { width: 1280, height: 820 }) });
      const shot = async (name: string) => { if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/${name}-${platform}.png`); };
      await app.waitFor("id:try-demo");
      await app.press("id:try-demo");
      if (phone) { await app.waitFor("label:Menu"); await app.press("label:Menu"); }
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
      await shot("override-open");
      await app.press("id:pr-override-confirm");
      await app.waitFor("id:pr-override-no-reason");
      expect(app.shows("id:pr-override-confirm")).toBe(true);
      await shot("override-asks");
      // a reason takes the question away; blanks are none
      await app.type("id:pr-override-reason", "  ");
      expect(app.shows("id:pr-override-no-reason")).toBe(true);
      await app.type("id:pr-override-reason", "Slower on Android 16");
      await app.waitUntil(() => !app.shows("id:pr-override-no-reason"));
      await app.press("id:pr-override-confirm");
      await app.waitUntil(() => !app.shows("id:pr-override-confirm"));
    });
  }
});

describe("Pull requests under a message", () => {
  const demo = async (options: Parameters<typeof open>[1]) => {
    const app = await open("./App.tsx", { storage: { "hub.lang": "en" }, network: {}, ...options });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:msg-prs");
    return app;
  };

  test("a reply shows each PR it names with its state, and merges one after the usual confirmation", async () => {
    const app = await demo({ width: 1280, height: 820, platform: "macos" });
    // one action each: merge what is approved, resolve what conflicts, and none for a PR with changes requested
    await app.waitFor("id:msg-pr-merge-nsh#8625");
    expect(app.shows("id:msg-pr-resolve-nsh#8631")).toBe(true);
    expect(app.shows("id:msg-pr-merge-nsh#8631")).toBe(false);
    expect(app.shows("id:msg-pr-open-nsh#8559")).toBe(true);
    expect(app.shows("id:msg-pr-merge-nsh#8559")).toBe(false);
    // compact: one line a PR
    expect(app.layout("id:msg-pr-nsh#8625")!.height).toBeLessThanOrEqual(36);

    await app.press("id:msg-pr-merge-nsh#8625");
    await app.waitFor("id:pr-merge-confirm-btn");
    expect(app.shows("id:pr-merge-bypass-warn")).toBe(false);
    await app.press("id:pr-merge-confirm-btn");
    // still in the conversation, and the row says it is merged
    await app.waitUntil(() => !app.shows("id:msg-pr-merge-nsh#8625"));
    await app.waitFor("text:Merged");
    expect(app.shows("id:msg-pr-nsh#8625")).toBe(true);
    expect(app.shows("id:prs-page")).toBe(false);
  });

  test("conflicts go to an agent once, and the row opens the PR over the conversation", async () => {
    const app = await demo({ width: 1280, height: 820, platform: "macos" });
    await app.press("id:msg-pr-resolve-nsh#8631");
    await app.waitUntil(() => !app.shows("id:msg-pr-resolve-nsh#8631"));
    await app.waitFor("text:Agent on the conflicts");
    // a PR the list's own filter would leave out opens too
    await app.press("id:msg-pr-open-nsh#8559");
    await app.waitFor("id:pr-detail-title");
    expect(app.shows("id:prs-list-column")).toBe(false);
    await app.press("Back to Channel");
    await app.waitFor("id:msg-prs");
  });

  test("a PR whose requested changes an agent is making says so in its row", async () => {
    const app = await demo({ width: 1280, height: 820, platform: "macos" });
    await app.press("id:msg-pr-open-nsh#8625");
    await app.waitFor("id:pr-more-btn");
    await app.press("id:pr-more-btn");
    await app.waitFor("id:pr-override-btn");
    await app.press("id:pr-override-btn");
    await app.waitFor("id:pr-override-confirm");
    // no reason yet: the first press asks for one and changes nothing, the second goes on without
    await app.press("id:pr-override-confirm");
    await app.waitFor("id:pr-override-no-reason");
    await app.press("id:pr-override-confirm"); // a double click's second half
    expect(app.shows("id:pr-override-no-reason")).toBe(true);
    await new Promise((done) => setTimeout(done, 700));
    await app.press("id:pr-override-confirm");
    await app.waitFor("text:Making the changes…");
    await app.press("Back to Channel");
    await app.waitFor("text:Agent on the changes");
    if (process.env.NOOP_SHOT) await app.screenshot(`${process.env.NOOP_SHOT}/fixing-row.png`);
  });

  test("a merge that asks for no approval says so; keys do not answer a card from under the confirmation", async () => {
    const app = await demo({ width: 1280, height: 820, platform: "macos" });
    await app.press("id:msg-pr-menu-nsh#8559");
    await app.waitFor("id:msg-pr-bypass-merge");
    await app.press("id:msg-pr-bypass-merge");
    await app.waitFor("id:pr-merge-bypass-warn");
    await app.keyboard.press("alt+1");
    await app.press("id:pr-merge-close");
    await app.waitUntil(() => !app.shows("id:pr-merge-confirm"));
    // the same key answers the card once the confirmation is gone
    expect(app.shows("id:recall-send")).toBe(false);
    await app.keyboard.press("alt+1");
    await app.waitFor("id:recall-send");
  });

  test("on a phone the rows fit, and Merge opens the system sheet", async () => {
    const app = await demo({ width: 390, height: 844, platform: "ios" });
    const row = app.layout("id:msg-pr-nsh#8625")!;
    expect(row.x + row.width).toBeLessThanOrEqual(390);
    expect(row.height).toBeLessThanOrEqual(48);
    await app.press("id:msg-pr-merge-nsh#8625");
    await app.waitFor("id:pr-merge-subject-input");
    await app.press("id:pr-merge-confirm-btn");
    await app.waitUntil(() => !app.shows("id:msg-pr-merge-nsh#8625"));
  });
});

describe("Fork PR safeguards", () => {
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

  test("a second override press after the double-click guard goes on without a reason", async () => {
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
