// The Worker answers a settings save at once and queues it for the primary, which works through its inbox in order: a
// chat message ahead of it can take minutes. Until then the primary's own snapshots still hold the old settings.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startCloudBridge } from "../src/cloud";
import { HOME_DIR, P } from "../src/core";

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

/** The Worker's request handler over an in-memory database, without Cloudflare's runtime. */
async function worker() {
  const db = new Database(":memory:");
  const ctx = {
    storage: { sql: sqliteSql(db) },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    getTags: () => [],
    acceptWebSocket: () => {},
    waitUntil: () => {},
  };
  const hub = new Hub(ctx as never, { HUB_TOKEN: "machine-key", HUB_OWNER_EMAIL: "owner@example.com" } as never);
  const session = await hub.newSession("owner@example.com", "test");
  const call = async (as: "machine" | "owner", method: string, path: string, body?: unknown) => {
    const token = as === "machine" ? "machine-key" : session;
    const r: Response = await hub.handle(new Request(`https://hub.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    return r.json() as Promise<any>;
  };
  return call;
}
const tags = (v: any) => v.current.fleet?.host_tags;

test("a snapshot from before a save does not undo it", async () => {
  const call = await worker();
  const old = { current: { fleet: { host_tags: { macbook: ["gpu", "ios"] } } }, effective: { github: { repos: ["a/b"] } } };
  await call("machine", "PUT", "/api/host/state", { settings: old, inbox: 0 });
  await call("owner", "PUT", "/api/settings", { fleet: { host_tags: { macbook: ["appstore"] } } });
  await call("owner", "PUT", "/api/settings", { github: { repos: ["a/b", "c/d"] } });
  await call("machine", "PUT", "/api/host/state", { settings: old, inbox: 0 }); // the primary has not read its inbox yet
  const v = await call("owner", "GET", "/api/settings");
  expect(tags(v)).toEqual({ macbook: ["appstore"] });
  expect(v.effective.github.repos).toEqual(["a/b", "c/d"]);
  // the next save answers with both, so the client does not fall back either
  expect(tags(await call("owner", "PUT", "/api/settings", { fleet: { host_tags: { mini: ["bench"] } } }))).toEqual({ macbook: ["appstore"], mini: ["bench"] });
});

test("once the primary has applied a save, its own snapshot wins", async () => {
  const call = await worker();
  await call("owner", "PUT", "/api/settings", { fleet: { host_tags: { mini: ["os:linux", "gpu"] } } });
  const { items } = await call("machine", "GET", "/api/host/inbox?after=0");
  // applied (without the tag it refuses) but not acknowledged yet
  await call("machine", "PUT", "/api/host/state", { settings: { current: { fleet: { host_tags: { mini: ["gpu"] } } } }, inbox: items[0].seq });
  expect(tags(await call("owner", "GET", "/api/settings"))).toEqual({ mini: ["gpu"] });
  await call("machine", "GET", `/api/host/inbox?after=${items[0].seq}`);
  await call("machine", "PUT", "/api/host/state", { settings: { current: {} }, inbox: items[0].seq });
  expect(tags(await call("owner", "GET", "/api/settings"))).toBeUndefined();
});

test("the primary says which saves its snapshot already has", async () => {
  mkdirSync(P("agents"), { recursive: true });
  const cursorFile = join(HOME_DIR, "cloud-inbox.json");
  const pushed: any[] = [];
  let read = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/host/state") { pushed.push(await req.json()); return Response.json({ ok: true, watchers: 0 }); }
      if (u.pathname === "/api/host/inbox") {
        const after = Number(u.searchParams.get("after"));
        return Response.json({ items: read++ || after >= 7 ? [] : [{ seq: 7, type: "settings", patch: { fleet: { host_tags: { mini: ["gpu"] } } } }] });
      }
      return Response.json({ ok: true });
    },
  });
  try {
    startCloudBridge({ cloud: { url: `http://127.0.0.1:${server.port}`, poll_seconds: 600 }, server: { token: "t" } } as any);
    const has = (s: any) => s.settings.current.fleet?.host_tags?.mini?.[0] === "gpu";
    for (const end = Date.now() + 60_000; !pushed.some((s) => s.inbox === 7) && Date.now() < end; ) await Bun.sleep(10);
    expect(pushed.filter((s) => s.inbox === 7).length).toBeGreaterThan(0);
    expect(pushed.filter((s) => s.inbox === 7).every(has)).toBe(true);
  } finally {
    server.stop(true);
    rmSync(P("settings.json"), { force: true });
    rmSync(cursorFile, { force: true });
  }
}, 90_000);
