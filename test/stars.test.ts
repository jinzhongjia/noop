import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { P, writeDoc } from "../src/core";
import { starredTasks, starTask } from "../src/stars";
import { status } from "../src/server";

mock.module("cloudflare:workers", () => ({ DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } } }));
mock.module("cloudflare:email", () => ({ EmailMessage: class {} }));
mock.module("cloudflare:sockets", () => ({ connect: () => { throw new Error("No network in this test"); } }));
(globalThis as any).WebSocketRequestResponsePair ??= class { constructor(_a: string, _b: string) {} };
const workerModule = "../cloud/src/index";
const { Hub } = await import(workerModule);

function sqliteSql(db: Database) {
  const cursor = (rows: unknown[]) => Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 });
  return { exec: (q: string, ...args: unknown[]) => { if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); } return cursor(db.query(q).all(...(args as never[]))); }, get databaseSize() { return 0; } };
}

const reset = () => { rmSync(P("stars.json"), { force: true }); rmSync(P("tasks"), { recursive: true, force: true }); };
beforeEach(reset);
afterAll(reset);
const task = (folder: string, id: string, title: string) => writeDoc(P("tasks", folder, `${id}.md`), { id, title, agent: "lead", created: "2026-12-01T00:00:00Z" }, "x");

test("a star stays with its task through every state, and until it is taken back", () => {
  task("active", "T-9001", "ship it");
  expect(starTask("T-9001", true, "2026-12-02T00:00:00Z")).toBe(true);
  expect(starTask("T-9001", true)).toBe(false); // already
  expect(starredTasks()).toMatchObject([{ id: "T-9001", title: "ship it", state: "active" }]);
  rmSync(P("tasks", "active", "T-9001.md"));
  task("done", "T-9001", "ship it");
  expect(starredTasks()[0].state).toBe("done");
  rmSync(P("tasks", "done", "T-9001.md")); // its file is gone: still listed, by the title it had
  expect(starredTasks()).toMatchObject([{ id: "T-9001", title: "ship it", state: undefined }]);
  expect(starTask("T-9001", false)).toBe(true);
  expect(starredTasks()).toEqual([]);
});

test("the newest star comes first, and only real tasks take one", () => {
  task("done", "T-9001", "a");
  task("waiting", "T-J9002", "b");
  starTask("T-9001", true, "2026-12-02T00:00:00Z");
  starTask("T-J9002", true, "2026-12-03T00:00:00Z");
  expect(starredTasks().map((t) => t.id)).toEqual(["T-J9002", "T-9001"]);
  for (const id of ["T-9999", "../tasks/T-9001", "__proto__", "D-0001"]) expect(starTask(id, true)).toBe(false);
});

test("the dashboard lists a starred task that is too old for its own lists", () => {
  for (let i = 0; i < 20; i++) writeDoc(P("tasks", "done", `T-91${String(i).padStart(2, "0")}.md`), { id: `T-91${String(i).padStart(2, "0")}`, title: `t${i}`, finished: `2026-12-02T00:00:${String(i).padStart(2, "0")}Z` }, "x");
  starTask("T-9100", true);
  const s = status();
  expect(s.recent.some((t) => t.id === "T-9100")).toBe(false);
  expect(s.stars.map((t) => t.id)).toEqual(["T-9100"]);
});

test("an unreadable list is never written over", () => {
  task("done", "T-9001", "a");
  writeFileSync(P("stars.json"), "{ broken");
  expect(() => starTask("T-9001", true)).toThrow();
  expect(readFileSync(P("stars.json"), "utf8")).toBe("{ broken");
  expect(starredTasks()).toEqual([]);
  expect(existsSync(P("stars.json"))).toBe(true);
});

test("worker /api/tasks/star is owner-only, validates input and queues an inbox item", async () => {
  const db = new Database(":memory:");
  const ctx = { storage: { sql: sqliteSql(db) }, setWebSocketAutoResponse: () => {}, getWebSockets: () => [], getTags: () => [], acceptWebSocket: () => {}, waitUntil: () => {} };
  const hub = new Hub(ctx as never, { HUB_TOKEN: "machine-key", HUB_OWNER_EMAIL: "owner@example.com" } as never);
  const session = await hub.newSession("owner@example.com", "test");
  const post = (token: string, body: unknown) => hub.handle(new Request("https://hub.test/api/tasks/star", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }));
  expect((await post("machine-key", { id: "T-9001", on: true })).status).toBe(403);
  expect((await post(session, { id: "D-0001", on: true })).status).toBe(400);
  expect((await post(session, { id: "T-9001", on: "yes" })).status).toBe(400);
  expect((await post(session, { id: "T-9001", on: true })).status).toBe(200);
  const inbox = await (await hub.handle(new Request("https://hub.test/api/host/inbox?after=0", { headers: { authorization: "Bearer machine-key" } }))).json() as any;
  expect(inbox.items).toMatchObject([{ type: "star", id: "T-9001", on: true }]);
});
