// Remote control signaling, Worker side: strict signaling-only enforcement, 2FA, single-use tickets, and STUN/TURN.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { b32decode, hotp, newSecret, stepAt } from "../cloud/src/totp";
import { buildIceServers, clampScreenParams, turnRestCredential } from "../cloud/src/screen";

mock.module("cloudflare:workers", () => ({ DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } } }));
mock.module("cloudflare:email", () => ({ EmailMessage: class {} }));
mock.module("cloudflare:sockets", () => ({ connect: () => { throw new Error("No network in this test"); } }));
(globalThis as any).WebSocketRequestResponsePair ??= class { constructor(_a: string, _b: string) {} };

class FakeSocket {
  sent: unknown[] = []; closed: { code?: number; reason?: string } | null = null; readyState = 1; att: unknown;
  send(d: unknown) { this.sent.push(d); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3; }
  serializeAttachment(a: unknown) { this.att = a; }
  deserializeAttachment() { return this.att; }
}
let pairs: FakeSocket[] = [];
(globalThis as any).WebSocketPair = class { constructor() { const c = new FakeSocket(), s = new FakeSocket(); pairs.push(s); Object.assign(this, { 0: c, 1: s }); } };
const origResponse = globalThis.Response;
(globalThis as any).Response = class extends origResponse { constructor(b?: any, i?: any) { super(b, i?.status === 101 ? { status: 200, headers: { "x-ws": "1" } } : i); } };

const workerModule = "../cloud/src/index";
const { Hub } = await import(workerModule);

function sqliteSql(db: Database) {
  const cursor = (rows: unknown[]) => Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 });
  return { exec: (q: string, ...args: unknown[]) => { if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); } return cursor(db.query(q).all(...(args as never[]))); }, get databaseSize() { return 0; } };
}
function makeHub(env: Record<string, unknown> = {}) {
  const db = new Database(":memory:");
  const socks: { ws: FakeSocket; tags: string[] }[] = [];
  const ctx = {
    storage: { sql: sqliteSql(db) },
    setWebSocketAutoResponse: () => {},
    getWebSockets: (tag?: string) => socks.filter((s) => !tag || s.tags.includes(tag)).map((s) => s.ws),
    getTags: (ws: FakeSocket) => socks.find((s) => s.ws === ws)?.tags ?? [],
    acceptWebSocket: (ws: FakeSocket, tags: string[]) => { socks.push({ ws, tags }); },
    waitUntil: () => {},
  };
  return { hub: new Hub(ctx as never, { HUB_TOKEN: "machine-key", ...env } as never), socks };
}
const req = (path: string, o: { token?: string; host?: string; method?: string; body?: unknown; ws?: boolean } = {}) => new Request(`https://hub.test${path}`, {
  method: o.method ?? (o.body ? "POST" : "GET"),
  headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.host ? { "x-noop-host": o.host } : {}), ...(o.ws ? { upgrade: "websocket" } : {}) },
  body: o.body ? JSON.stringify(o.body) : undefined,
});
const SECRET = newSecret();
const freshCode = async (hub: any) => { hub.set("totp", { secret: SECRET, bound: 1 }); return hotp(b32decode(SECRET), stepAt()); };

async function machineOnline(hub: any, host = "box-1") {
  const r = await hub.handle(req("/api/screen/host", { token: "machine-key", host, ws: true }));
  expect(r.headers.get("x-ws")).toBe("1");
  return pairs.at(-1)!;
}

test("screen signaling pairs owner and machine and forwards only valid rtc.* frames", async () => {
  const { hub } = makeHub({
    HUB_OWNER_EMAIL: "owner@example.com",
    HUB_TURN_URLS: "turn:turn.example.com:3478?transport=udp",
    HUB_TURN_SECRET: "super-secret",
  });
  const session = await hub.newSession("owner@example.com", "Mozilla/5.0 Safari");
  const machine = await machineOnline(hub);

  const hosts = await (await hub.handle(req("/api/screen/hosts", { token: session }))).json() as any;
  expect(hosts.hosts).toEqual(["box-1"]);

  const totp = await freshCode(hub);
  const tr = await hub.handle(req("/api/screen/ticket", { token: session, body: { host: "box-1", totp, fps: 60, bitrate_kbps: 8000 } }));
  expect(tr.status).toBe(200);
  const tdata = await tr.json() as any;
  expect(typeof tdata.ticket).toBe("string");
  expect(tdata.ice_servers.length).toBeGreaterThanOrEqual(2);
  expect(tdata.ice_servers[1].username).toMatch(/^\d+:noop-/);

  const sr = await hub.handle(req(`/api/screen?ticket=${tdata.ticket}&token=${session}`, { ws: true }));
  expect(sr.headers.get("x-ws")).toBe("1");
  const owner = pairs.at(-1)!;

  // Ticket is single-use
  const replay = await hub.handle(req(`/api/screen?ticket=${tdata.ticket}&token=${session}`, { ws: true }));
  expect(replay.status).toBe(403);

  const open = JSON.parse(String(machine.sent[0]));
  expect(open.type).toBe("open");
  expect(open.fps).toBe(60);
  expect(open.bitrate_kbps).toBe(8000);

  const pr = await hub.handle(req(`/api/screen/pipe?id=${open.id}`, { token: "machine-key", host: "box-1", ws: true }));
  expect(pr.headers.get("x-ws")).toBe("1");
  const pipe = pairs.at(-1)!;
  expect(JSON.parse(String(owner.sent[0]))).toEqual({ type: "ready" });

  // Machine -> Owner offer allowed
  hub.webSocketMessage(pipe as any, JSON.stringify({ type: "rtc.offer", sdp: "v=0\r\noffer" }));
  expect(JSON.parse(String(owner.sent.at(-1)))).toEqual({ type: "rtc.offer", sdp: "v=0\r\noffer" });

  // Owner -> Machine answer allowed
  hub.webSocketMessage(owner as any, JSON.stringify({ type: "rtc.answer", sdp: "v=0\r\nanswer" }));
  expect(JSON.parse(String(pipe.sent.at(-1)))).toEqual({ type: "rtc.answer", sdp: "v=0\r\nanswer" });

  // ICE candidates allowed both ways
  hub.webSocketMessage(pipe as any, JSON.stringify({ type: "rtc.ice", candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
  expect(JSON.parse(String(owner.sent.at(-1)))).toMatchObject({ type: "rtc.ice", sdpMid: "0", sdpMLineIndex: 0 });

  // Direction enforcement: owner cannot send rtc.offer
  const ownerBefore = pipe.sent.length;
  hub.webSocketMessage(owner as any, JSON.stringify({ type: "rtc.offer", sdp: "evil" }));
  expect(pipe.sent.length).toBe(ownerBefore);
  expect((owner.closed as any)?.code).toBe(1009);

  // Binary frames (media/mouse) are strictly rejected and close the socket
  owner.closed = null;
  hub.webSocketMessage(pipe as any, new Uint8Array([1, 2, 3, 4]).buffer);
  expect((pipe.closed as any)?.code).toBe(1009);

  // Non-rtc.* JSON messages are strictly rejected
  pipe.closed = null;
  hub.webSocketMessage(pipe as any, JSON.stringify({ type: "key", code: "KeyA" }));
  expect((pipe.closed as any)?.code).toBe(1009);

  // rtc.close closes both peers cleanly
  owner.closed = null; pipe.closed = null;
  hub.webSocketMessage(owner as any, JSON.stringify({ type: "rtc.close", reason: "done" }));
  expect(JSON.parse(String(pipe.sent.at(-1)))).toEqual({ type: "rtc.close", reason: "done" });
  expect((pipe.closed as any)?.code).toBe(1000);
  expect((owner.closed as any)?.code).toBe(1000);
});

test("TURN REST HMAC-SHA1 and Cloudflare Calls TURN credential generation", async () => {
  const cred = await turnRestCredential("my-secret", "1700003600:noop-abc");
  expect(cred.length).toBeGreaterThan(10);
  // Deterministic check
  expect(await turnRestCredential("my-secret", "1700003600:noop-abc")).toBe(cred);

  const servers = await buildIceServers(
    {
      HUB_STUN_URLS: "stun:stun.custom:3478",
      HUB_TURN_URLS: "turn:turn.custom:3478?transport=udp",
      HUB_TURN_SECRET: "my-secret",
      HUB_TURN_TTL: "1200",
    },
    "abcdef123456",
    fetch,
    1700000000,
  );
  expect(servers[0]).toEqual({ urls: ["stun:stun.custom:3478"] });
  expect(servers[1]).toMatchObject({
    urls: ["turn:turn.custom:3478?transport=udp"],
    username: "1700001200:noop-abcdef12",
  });

  // Cloudflare Calls TURN API integration
  let calledUrl = "";
  const cfServers = await buildIceServers(
    {
      HUB_CF_TURN_TOKEN_ID: "key123",
      HUB_CF_TURN_API_TOKEN: "tok456",
      HUB_TURN_TTL: "900",
    },
    "sess1",
    (async (url: string | URL | Request) => {
      calledUrl = String(url);
      return Response.json({
        iceServers: { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" },
      });
    }) as typeof fetch,
  );
  expect(calledUrl).toContain("/turn/keys/key123/credentials/generate-ice-servers");
  expect(cfServers.some((s) => s.username === "u" && s.credential === "c")).toBe(true);
});

test("clampScreenParams enforces safe bounds", () => {
  expect(clampScreenParams({ fps: 999, bitrate_kbps: 10 })).toEqual({ fps: 120, bitrate_kbps: 250 });
  expect(clampScreenParams({ fps: 0, bitrate_kbps: 0 })).toEqual({ fps: 60, bitrate_kbps: 8000 });
  expect(clampScreenParams({ fps: 30, bitrate_kbps: 4000 })).toEqual({ fps: 30, bitrate_kbps: 4000 });
});

test("machine key cannot request screen ticket or list screen hosts", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  await machineOnline(hub);
  expect((await hub.handle(req("/api/screen/ticket", { token: "machine-key", body: { host: "box-1" } }))).status).toBe(403);
  expect((await hub.handle(req("/api/screen/hosts", { token: "machine-key" }))).status).toBe(403);
});

test("a host registration that finishes probing after the off switch is refused", async () => {
  const { hub, socks } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  hub.probeMs = 40;
  const session = await hub.newSession("owner@example.com", "Mozilla/5.0 Safari");
  await machineOnline(hub);
  const pending = hub.handle(req("/api/screen/host", { token: "machine-key", host: "box-1", ws: true }));
  const off = await hub.handle(req("/api/screen/enable", { token: session, body: { host: "box-1", enabled: false } }));
  expect(off.status).toBe(200);
  expect((await pending).status).toBe(403);
  expect(socks.filter((s) => s.tags.includes("sh:box-1") && s.ws.readyState === 1)).toHaveLength(0);
});

test("each owner session keeps its own remote screen unlock", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const a = await hub.newSession("owner@example.com", "Mozilla/5.0 Safari");
  const b = await hub.newSession("owner@example.com", "Mozilla/5.0 Firefox");
  await machineOnline(hub);
  const ticket = (token: string, totp?: string) => hub.handle(req("/api/screen/ticket", { token, body: { host: "box-1", ...(totp ? { totp } : {}) } }));
  expect((await ticket(a, await freshCode(hub))).status).toBe(200);
  expect((await ticket(a)).status).toBe(200);
  expect((await ticket(b)).status).toBe(403);
  expect((await ticket(b, await freshCode(hub))).status).toBe(200);
  expect((await ticket(a)).status).toBe(200);
});
