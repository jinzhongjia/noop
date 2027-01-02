import { expect, open, test } from "nsh/test";

const url = "http://hub.test:8787";
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const done = { id: "T-0005", title: "Fix the login page", agent: "lead", state: "done", created: at(90), updated: at(10), prs: ["acme/web#12"] };
const empty = { tasks: { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 1 }, active: [], decisions: [], recent: [done], hosts: [], stars: [] as unknown[] };
const pr = {
  id: "acme/web#7", repo: "acme/web", number: 7, url: "https://github.com/acme/web/pull/7", title: "Fix login", body: "", excerpt: "", author: "me", isDraft: false,
  createdAt: at(80), updatedAt: at(20), baseRef: "main", headRef: "agent/T-0005-login", headSha: "aaaa", additions: 1, deletions: 1, changedFiles: 1, mergeable: "MERGEABLE",
  allowedMethods: ["squash"], reviewStatus: "approved", reviewSource: "github", reviewStale: false, staleRcDays: 0, risks: { apiChange: false, perfRegression: false },
  unresolvedThreads: 0, ci: { state: "none", total: 0, passed: 0, failed: 0, pending: 0, checks: [] }, involvesMe: true, detailFetchedAt: at(1),
  linkedTasks: [{ id: "T-0005", title: done.title, state: "done", agent: "lead" }],
};
const start = (o: { pr?: unknown; status?: unknown; star?: (r: { body?: string | null }) => { status?: number; body: unknown } }) => open("./App.tsx", {
  storage: { "hub.url": url, "hub.token": "tok", "hub.lang": "en" },
  width: 1200,
  height: 800,
  platform: "macos",
  network: {
    [`GET ${url}/api/feed`]: { body: { events: [] } },
    [`GET ${url}/api/status`]: { body: o.status ?? empty },
    [`GET ${url}/api/channels`]: { body: { channels: [] } },
    [`GET ${url}/api/prs`]: { body: { items: [o.pr ?? pr], repos: ["acme/web"], updatedAt: at(1), ops: [] } },
    [`GET ${url}/api/tasks/get?*`]: {
      body: {
        ...done,
        request: "Please fix the login page",
        runs: [{ ts: at(10), host: "mini", cli: "claude", status: "done", summary: "The login page works again." }],
        decisions: [],
        events: [
          { id: "e1", ts: at(30), from: "lead@mini", kind: "notice", ref: "T-0005", thread: true, text: "Found the cause.", attachments: ["/media/1731000000000-report.md"] },
        ],
      },
    },
    [`GET ${url}/api/term/hosts`]: { body: { hosts: [] } },
    [`POST ${url}/api/tasks/star`]: (o.star ?? (() => ({ body: { ok: true } }))) as never,
  },
});

test("a task starred on its page is listed in the sidebar at once, and leaves it when the star is taken back", async () => {
  const sent: unknown[] = [];
  const app = await start({ star: (r) => { sent.push(JSON.parse(r.body!)); return { body: { ok: true } }; } });
  await app.press("id:side-recent");
  await app.press("text:Fix the login page");
  await app.waitFor("id:star-task");
  await app.press("id:star-task");
  await app.waitFor("id:star-T-0005");
  expect(sent).toEqual([{ id: "T-0005", on: true }]);
  await app.press("id:star-task");
  await app.waitFor("id:star-T-0005", { state: "gone" });
  expect(sent.length).toBe(2);
});

test("a star the hub did not take is taken back", async () => {
  const app = await start({ star: () => ({ status: 500, body: { error: "no" } }) });
  const said: string[] = [];
  app.onDialog((d) => { said.push(d.title ?? ""); return "OK"; });
  await app.press("id:side-recent");
  await app.press("text:Fix the login page");
  await app.waitFor("id:star-task");
  await app.press("id:star-task");
  await app.waitUntil(() => said.length > 0);
  await app.waitFor("id:star-T-0005", { state: "gone" });
});

test("an older hub, which keeps no stars, offers none", async () => {
  const { stars: _, ...old } = empty;
  const app = await start({ status: old });
  await app.press("id:side-recent");
  await app.press("text:Fix the login page");
  await app.waitFor("id:task-title");
  expect(app.shows("id:star-task")).toBe(false);
});

test("a task's page lists its pull requests: the open one that names it, and the merged one it reported", async () => {
  const app = await start({});
  await app.press("id:side-recent");
  await app.press("text:Fix the login page");
  await app.waitFor("id:task-prs");
  await app.waitFor("id:task-pr-open-web#7");
  await app.waitFor("id:task-pr-acme/web#12");
  await app.press("id:task-pr-open-web#7");
  await app.waitFor("id:pr-detail-title");
});

test("a pull request shows the whole conversation of its task: the request, what was said, its files and the result", async () => {
  const app = await start({});
  await app.press("id:sidebar-prs");
  await app.waitFor("text:Fix login");
  await app.press("text:Fix login");
  await app.press("id:pr-tab-chat");
  await app.waitFor("id:pr-chat-task-title");
  await app.waitFor("text:Please fix the login page");
  await app.waitFor("text:Found the cause.");
  await app.waitFor("id:pr-chat-doc-report.md");
  await app.waitFor("text:The login page works again.");
});

test("a pull request's star is its task's: the press stars the task, and the list of stars shows that task", async () => {
  const sent: unknown[] = [];
  // a later review of the PR comes first, and still the task whose branch it is takes the star
  const app = await start({
    pr: { ...pr, linkedTasks: [{ id: "T-0009", title: "Review web#7", state: "active", agent: "reviewer" }, ...pr.linkedTasks] },
    star: (r) => { sent.push(JSON.parse(r.body!)); return { body: { ok: true } }; },
  });
  await app.press("id:sidebar-prs");
  await app.press("text:Fix login");
  await app.waitFor("id:pr-star");
  expect(app.shows("id:pr-row-star-7")).toBe(false);
  await app.press("id:pr-star");
  await app.waitFor("id:star-T-0005");
  await app.waitFor("id:pr-row-star-7");
  expect(sent).toEqual([{ id: "T-0005", on: true }]);
  await app.press("id:pr-star");
  await app.waitFor("id:star-T-0005", { state: "gone" });
  expect(sent).toEqual([{ id: "T-0005", on: true }, { id: "T-0005", on: false }]);
});

test("a pull request shows the star its task already has, and takes back that one", async () => {
  const sent: unknown[] = [];
  const review = { id: "T-0009", title: "Review web#7", state: "done", agent: "reviewer" };
  const app = await start({
    pr: { ...pr, linkedTasks: [...pr.linkedTasks, review] },
    status: { ...empty, stars: [{ ...review, starred_at: at(3) }] },
    star: (r) => { sent.push(JSON.parse(r.body!)); return { body: { ok: true } }; },
  });
  await app.press("id:sidebar-prs");
  await app.waitFor("id:pr-row-star-7");
  await app.press("text:Fix login");
  await app.press("id:pr-star");
  await app.waitFor("id:pr-row-star-7", { state: "gone" });
  expect(sent).toEqual([{ id: "T-0009", on: false }]);
});

test("a pull request without a task takes no star", async () => {
  const sent: unknown[] = [];
  const app = await start({ pr: { ...pr, linkedTasks: [] }, star: (r) => { sent.push(r); return { body: { ok: true } }; } });
  await app.press("id:sidebar-prs");
  await app.press("text:Fix login");
  await app.waitFor("id:pr-star");
  await app.press("id:pr-star").catch(() => {});
  expect(sent).toEqual([]);
});
