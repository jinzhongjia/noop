import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { newVapidKeys } from "../cloud/src/push";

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
// The Worker has its own runtime types; Bun supplies the bindings above.
const workerModule = "../cloud/src/index";
const { Hub } = await import(workerModule);

function sqliteSql(db: Database) {
  const cursor = (rows: unknown[]) => Object.assign(rows, {
    toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0,
  });
  return {
    exec: (q: string, ...args: unknown[]) => {
      if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); }
      return cursor(db.query(q).all(...(args as never[])));
    },
    get databaseSize() { return 0; },
  };
}

function makeHub(env: Record<string, unknown> = {}, db = new Database(":memory:")) {
  const sql = sqliteSql(db);
  const ctx = {
    storage: { sql },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    acceptWebSocket: () => {},
    waitUntil: (p: unknown) => { void p; },
  };
  return { hub: new Hub(ctx as never, { HUB_TOKEN: "tok", ...env } as never), db };
}

test("VAPID keys are generated once, stored in the Durable Object and reused without secrets", async () => {
  const { hub, db } = makeHub({ HUB_OWNER_EMAIL: "Owner@Example.com" });
  const first = await hub.vapid();
  expect(first?.publicKey).toBeString();
  expect(first?.subject).toBe("mailto:Owner@Example.com");
  const row = db.query("SELECT v FROM kv WHERE k = 'vapid'").get() as { v: string } | null;
  expect(row).not.toBeNull();
  expect(JSON.parse(row!.v).publicKey).toBe(first!.publicKey);

  const again = await hub.vapid();
  expect(again?.publicKey).toBe(first!.publicKey);
  expect(again?.privateJwk).toEqual(first!.privateJwk);

  // A new object instance (new isolate / eviction) with the same SQLite storage reuses the stored pair.
  const { hub: afterWake } = makeHub({ HUB_OWNER_EMAIL: "Owner@Example.com" }, db);
  expect((await afterWake.vapid())?.publicKey).toBe(first!.publicKey);
});

test("configured VAPID secrets win and no generated key is stored", async () => {
  const fixed = await newVapidKeys();
  const { hub, db } = makeHub({
    HUB_OWNER_EMAIL: "owner@example.com",
    HUB_VAPID_PUBLIC: fixed.publicKey,
    HUB_VAPID_PRIVATE: JSON.stringify(fixed.privateJwk),
  });
  const v = await hub.vapid();
  expect(v).toEqual({ publicKey: fixed.publicKey, privateJwk: fixed.privateJwk, subject: "mailto:owner@example.com" });
  expect(db.query("SELECT COUNT(*) AS n FROM kv WHERE k = 'vapid'").get()).toEqual({ n: 0 });
});

test("GET /api/push/vapid generates lazily and returns the same key afterwards", async () => {
  const { hub, db } = makeHub();
  expect(db.query("SELECT COUNT(*) AS n FROM kv WHERE k = 'vapid'").get()).toEqual({ n: 0 });
  const req = () => new Request("https://hub.test/api/push/vapid", { headers: { authorization: "Bearer tok" } });
  const first = await (await hub.handle(req())).json() as { publicKey: string };
  expect(first.publicKey).toBeString();
  const second = await (await hub.handle(req())).json() as { publicKey: string };
  expect(second.publicKey).toBe(first.publicKey);
});

test("the IP allow-list is read-only: GET reports HUB_ALLOW_IPS, PUT returns 409", async () => {
  const { hub } = makeHub({ HUB_ALLOW_IPS: "203.0.113.7, 198.51.100.0/24" });
  const headers = { authorization: "Bearer tok", "cf-connecting-ip": "203.0.113.7" };
  const view = await (await hub.handle(new Request("https://hub.test/api/allow-ips", { headers }))).json() as { entries: { value: string; mine: boolean }[]; on: boolean; allowed: boolean };
  expect(view.entries.map((e) => e.value)).toEqual(["203.0.113.7", "198.51.100.0/24"]);
  expect(view.on).toBe(true);
  expect(view.allowed).toBe(true);

  const put = await hub.handle(new Request("https://hub.test/api/allow-ips", {
    method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ entries: ["203.0.113.7"] }),
  }));
  expect(put.status).toBe(409);
  const body = await put.json() as { error?: string };
  expect(body.error).toContain("wrangler secret put HUB_ALLOW_IPS");
  expect(body.error).toMatch(/redeploy/i);
});

test("removed fleet endpoints are gone and NOOP_BUILD may be unset", async () => {
  const { hub } = makeHub();
  const headers = { authorization: "Bearer tok", "content-type": "application/json" };
  expect((await hub.handle(new Request("https://hub.test/api/fleet/update", { method: "POST", headers, body: "{}" }))).status).toBe(404);
  expect((await hub.handle(new Request("https://hub.test/api/host/allow-ips", { method: "POST", headers, body: "{}" }))).status).toBe(404);
  expect((hub as unknown as { report: { io: { build: () => string } } }).report.io.build()).toBe("unknown");
});

test("/api/status reports the release and commit the Worker was deployed from, and omits them when unset", async () => {
  const headers = { authorization: "Bearer tok" };
  const { hub } = makeHub({ NOOP_VERSION: "v1.4.6-3-gabc1234", NOOP_REV: "abc1234def5678" });
  const res = await hub.handle(new Request("https://hub.test/api/status", { headers }));
  expect(res.status).toBe(200);
  expect((await res.json() as { worker: unknown }).worker).toEqual({ version: "v1.4.6-3-gabc1234", rev: "abc1234def5678" });

  const { hub: bare } = makeHub();
  const plain = await (await bare.handle(new Request("https://hub.test/api/status", { headers }))).json() as { worker: Record<string, unknown> };
  expect(plain.worker.version).toBeUndefined();
  expect(plain.worker.rev).toBeUndefined();
});
