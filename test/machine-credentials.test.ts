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
  return { hub, db, call, login };
}
const join = async (t: ReturnType<typeof makeHub>, session: string, host = "laptop") => (await t.call(session, "/api/host/join", "POST", { host })).body.token as string;

test("join hands out a per-machine token, never the fleet-wide HUB_TOKEN", async () => {
  const t = makeHub();
  const tok = await join(t, await t.login());
  expect(tok).toMatch(/^m_[0-9a-f]{64}$/);
  expect(tok).not.toBe("root-token");
  expect((await t.call(tok, "/api/status")).status).toBe(200); // works like a machine key
  expect((await t.call("root-token", "/api/status")).status).toBe(200); // root unchanged
  const stored = JSON.stringify(t.db.query("SELECT * FROM machine_tokens").all());
  expect(stored).not.toContain(tok); // only the hash is stored
});

test("logging the session out revokes the machine tokens it minted, and only those", async () => {
  const t = makeHub();
  const leaked = await t.login(), other = await t.login();
  const stolen = await join(t, leaked, "attacker"), legit = await join(t, other, "laptop");
  expect((await t.call(stolen, "/api/status")).status).toBe(200);
  expect((await t.call(leaked, "/api/auth/logout", "POST", {})).status).toBe(200);
  expect((await t.call(stolen, "/api/status")).status).toBe(401); // the token minted from the logged-out session is dead
  expect((await t.call(stolen, "/api/files/changes?since=0")).status).toBe(401);
  expect((await t.call(legit, "/api/status")).status).toBe(200); // another login's machine is untouched
  expect(t.db.query("SELECT COUNT(*) AS n FROM machine_tokens").get()).toEqual({ n: 1 });
});

test("revoke-sessions is root-only and kills every login and every machine token", async () => {
  const t = makeHub();
  const a = await join(t, await t.login(), "a"), b = await join(t, await t.login(), "b");
  expect((await t.call(a, "/api/host/revoke-sessions", "POST", {})).status).toBe(403); // a machine token cannot sign everyone out
  expect((await t.call(b, "/api/status")).status).toBe(200);
  expect((await t.call("root-token", "/api/host/revoke-sessions", "POST", {})).status).toBe(200);
  expect((await t.call(a, "/api/status")).status).toBe(401);
  expect((await t.call(b, "/api/status")).status).toBe(401);
  expect((await t.call("root-token", "/api/status")).status).toBe(200);
});

test("a joined machine's token cannot export, import, bind 2FA or revoke; root can; secrets values stay open to machines", async () => {
  const t = makeHub();
  const m = await join(t, await t.login(), "a");
  const evil = { table: "kv", rows: [{ k: "totp", v: "{}" }] };
  for (const [path, method, body] of [["/api/host/export?table=sessions", "GET"], ["/api/host/export", "GET"], ["/api/host/import", "POST", evil], ["/api/host/2fa/setup", "POST", {}], ["/api/host/2fa/confirm", "POST", { totp: "000000" }], ["/api/host/revoke-sessions", "POST", {}]] as const)
    expect((await t.call(m, path, method, body)).status).toBe(403);
  expect((await t.call(m, "/api/host/2fa")).status).toBe(200); // read-only status stays open
  expect((await t.call(m, "/api/secrets/values")).status).toBe(200); // the daemon reads these on every machine
  expect((await t.call("root-token", "/api/host/export")).status).toBe(200);
  expect((await t.call("root-token", "/api/host/2fa/setup", "POST", {})).status).not.toBe(403);
});

test("a machine token dies when its login idles out, and a machine in use keeps the login alive", async () => {
  const t = makeHub();
  const s = await t.login();
  const tok = await join(t, s);
  const old = Date.now() - 31 * 86_400_000;
  t.db.run("UPDATE sessions SET last_seen = ?", [old]);
  expect((await t.call(tok, "/api/status")).status).toBe(401);
  const s2 = await t.login(), tok2 = await join(t, s2);
  t.db.run("UPDATE sessions SET last_seen = ? WHERE id != ''", [Date.now() - 20 * 86_400_000]);
  t.db.run("UPDATE machine_tokens SET last_seen = ?", [Date.now() - 2 * 3600_000]);
  expect((await t.call(tok2, "/api/status")).status).toBe(200);
  const seen = (t.db.query("SELECT last_seen FROM sessions WHERE last_seen > ?").all(Date.now() - 60_000) as unknown[]).length;
  expect(seen).toBe(1); // use refreshed the origin session
});

test("a joined machine cannot mint more machines or re-bind 2FA; the root key can", async () => {
  const t = makeHub();
  const tok = await join(t, await t.login());
  expect((await t.call(tok, "/api/host/join", "POST", { host: "x" })).status).toBe(403);
  expect((await t.call(tok, "/api/host/2fa/setup", "POST", {})).status).toBe(403); // root-only even before 2FA is bound
  t.hub.set("totp", { secret: "JBSWY3DPEHPK3PXP", bound: Date.now() });
  expect((await t.call(tok, "/api/host/2fa/setup", "POST", {})).status).toBe(403);
  expect((await t.call(tok, "/api/host/2fa/confirm", "POST", { totp: "000000" })).status).toBe(403);
  expect((await t.call(tok, "/api/host/2fa")).status).toBe(200); // read-only status stays
  expect((await t.call("root-token", "/api/host/2fa/setup", "POST", {})).status).toBe(200);
});

test("a session whose email left the allow-list takes its machine tokens with it", async () => {
  const t = makeHub();
  const tok = await join(t, await t.login());
  t.hub.env.HUB_OWNER_EMAIL = "someone-else@example.com";
  expect((await t.call(tok, "/api/status")).status).toBe(401);
});
