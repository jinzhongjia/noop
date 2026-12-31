// Worker route POST /api/fleet/login: owner-only validation and inbox enqueue (cloud/src/index.ts).
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; }
  },
}));
mock.module("cloudflare:email", () => ({ EmailMessage: class {} }));
mock.module("cloudflare:sockets", () => ({ connect: () => { throw new Error("No network in this test"); } }));
(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair ??= class { constructor(_a: string, _b: string) {} };
const workerModule = "../cloud/src/index";
const { Hub } = await import(workerModule);

function makeHub() {
  const db = new Database(":memory:");
  const cursor = (rows: unknown[]) => Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 });
  const sql = {
    exec: (q: string, ...args: unknown[]) => {
      if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); }
      return cursor(db.query(q).all(...(args as never[])));
    },
    get databaseSize() { return 0; },
  };
  const ctx = { storage: { sql }, setWebSocketAutoResponse: () => {}, getWebSockets: () => [], acceptWebSocket: () => {}, waitUntil: () => {} };
  const hub = new Hub(ctx as never, { HUB_TOKEN: "root-token", HUB_OWNER_EMAIL: "owner@example.com" } as never);
  const call = async (token: string, path: string, method = "GET", body?: unknown) => {
    const r = await hub.fetch(new Request(`https://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const login = () => hub.newSession("owner@example.com", "browser") as Promise<string>;
  const machine = async () => (await call(await login(), "/api/host/join", "POST", { host: "box" })).body.token as string;
  return { hub, db, call, login, machine };
}

test("POST /api/fleet/login is owner only and removed /api/fleet/auth is gone", async () => {
  const t = makeHub();
  const owner = await t.login(), machine = await t.machine();
  const body = { host: "box", cli: "claude", action: "start" };
  expect((await t.call(machine, "/api/fleet/login", "POST", body)).status).toBe(403);
  expect((await t.call(owner, "/api/fleet/auth", "POST", { host: "box", cli: "claude", mode: "auto" })).status).toBe(404);
  expect((await t.call(owner, "/api/fleet/login", "POST", body)).status).toBe(200);
});

test("POST /api/fleet/login rejects bad hosts, CLIs, actions, ids and codes", async () => {
  const t = makeHub();
  const owner = await t.login();
  const good = { host: "box", cli: "claude", action: "start" };
  const cases: [Record<string, unknown>, string][] = [
    [{ ...good, host: "bad host!" }, "host"],
    [{ ...good, host: "a".repeat(65) }, "host"],
    [{ ...good, cli: "gemini" }, "cli"],
    [{ ...good, action: "stop" }, "action"],
    [{ ...good, action: "code", id: "L-12", code: "abc" }, "id"],
    [{ ...good, action: "code", id: "L-0001", code: "x".repeat(513) }, "code"],
    [{ ...good, action: "code", id: "L-0001" }, "code"],
    [{ ...good, action: "cancel", id: "not-an-id" }, "id"],
  ];
  for (const [b, mention] of cases) {
    const r = await t.call(owner, "/api/fleet/login", "POST", b);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain(mention);
  }
});

test("POST /api/fleet/login enqueues start, code and cancel for the primary", async () => {
  const t = makeHub();
  const owner = await t.login();
  for (const b of [
    { host: "box", cli: "claude", action: "start" },
    { host: "box", cli: "claude", action: "code", id: "L-0042", code: "ABCD-1234" },
    { host: "box", cli: "claude", action: "cancel", id: "L-0042" },
    { host: "box", cli: "codex", action: "cancel" },
  ]) expect((await t.call(owner, "/api/fleet/login", "POST", b)).status).toBe(200);
  const items = t.db.query("SELECT json FROM inbox ORDER BY seq").all().map((r: any) => JSON.parse(r.json));
  expect(items).toEqual([
    { type: "login", host: "box", cli: "claude", action: "start" },
    { type: "login", host: "box", cli: "claude", action: "code", id: "L-0042", code: "ABCD-1234" },
    { type: "login", host: "box", cli: "claude", action: "cancel", id: "L-0042" },
    { type: "login", host: "box", cli: "codex", action: "cancel" },
  ]);
});
