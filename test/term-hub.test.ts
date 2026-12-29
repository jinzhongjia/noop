// Remote terminal, Worker side: the Hub pairs an owner socket with the machine's socket and copies frames between them.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { b32decode, hotp, newSecret, stepAt } from "../cloud/src/totp";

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
// Bun refuses status 101 on a Response; the Worker runtime takes it with a webSocket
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
async function ownerSession(hub: any) { return hub.newSession("owner@example.com", "Mozilla/5.0 (Macintosh) Safari"); }
async function machineOnline(hub: any, host = "box-1") {
  const r = await hub.handle(req("/api/term/host", { token: "machine-key", host, ws: true }));
  expect(r.headers.get("x-ws")).toBe("1");
  return pairs.at(-1)!;
}
const SECRET = newSecret();
/** Each authenticator code works once per 30 s step, so tests that open several terminals reset the replay guard first. */
const freshCode = async (hub: any) => { hub.set("totp", { secret: SECRET, bound: 1 }); return hotp(b32decode(SECRET), stepAt()); };
async function openTerminal(hub: any, session: string, host = "box-1", totp?: string | null) {
  if (totp === undefined) totp = await freshCode(hub);
  const t = await hub.handle(req("/api/term/ticket", { token: session, body: { host, ...(totp ? { totp } : {}) } }));
  if (t.status !== 200) return { status: t.status, body: await t.json() as any, ticket: "", owner: undefined as any };
  const { ticket } = await t.json() as { ticket: string };
  const r = await hub.handle(req(`/api/term?ticket=${ticket}&cols=100&rows=30&token=${session}`, { ws: true }));
  return { status: r.status, ticket, owner: pairs.at(-1)! };
}

test("a terminal opens, pairs the machine's pipe with the owner's socket and relays both ways", async () => {
  const { hub, socks } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const machine = await machineOnline(hub);
  expect(await (await hub.handle(req("/api/term/hosts", { token: session }))).json()).toMatchObject({ hosts: ["box-1"] });

  const { owner } = await openTerminal(hub, session);
  const open = JSON.parse(String(machine.sent[0]));
  expect(open).toMatchObject({ type: "open", cols: 100, rows: 30 });
  expect(open.id).toMatch(/^[0-9a-f]{32}$/);

  const pipe = await hub.handle(req(`/api/term/pipe?id=${open.id}`, { token: "machine-key", host: "box-1", ws: true }));
  expect(pipe.headers.get("x-ws")).toBe("1");
  const pipeSock = pairs.at(-1)!;
  expect(JSON.parse(String(owner.sent[0]))).toEqual({ type: "ready" });

  hub.webSocketMessage(owner, new Uint8Array([108, 115, 10]).buffer); // keystrokes go to the machine, not back to the owner
  expect(pipeSock.sent.length).toBe(1);
  hub.webSocketMessage(owner, JSON.stringify({ type: "resize", cols: 9999, rows: 1 }));
  expect(JSON.parse(String(pipeSock.sent[1]))).toEqual({ type: "resize", cols: 500, rows: 3 }); // clamped
  hub.webSocketMessage(pipeSock, new Uint8Array([104, 105]).buffer); // output goes to the owner
  expect(owner.sent.at(-1)).toBeInstanceOf(ArrayBuffer);
  hub.webSocketMessage(pipeSock, JSON.stringify({ type: "exit", code: 0 }));
  expect(JSON.parse(String(owner.sent.at(-1)))).toEqual({ type: "exit", code: 0 });
  expect(owner.sent.length).toBe(3);

  hub.webSocketClose(owner); // the owner leaves: the shell's pipe is closed so the machine kills it
  expect(pipeSock.closed?.code).toBe(1000);
  expect(socks.length).toBe(3);
});

test("only an owner session opens a terminal: not the machine key, not a stranger, not twice with one ticket", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  await machineOnline(hub);
  expect((await hub.handle(req("/api/term/ticket", { token: "machine-key", body: { host: "box-1" } }))).status).toBe(403);
  expect((await hub.handle(req("/api/term/ticket", { body: { host: "box-1" } }))).status).toBe(401);
  expect((await hub.handle(req("/api/term", { token: "machine-key", ws: true }))).status).toBe(403);
  expect((await hub.handle(req("/api/term/hosts", { token: "machine-key" }))).status).toBe(403);
  // a signed-in owner is not a machine: they can't pose as one to offer or answer a shell
  expect((await hub.handle(req("/api/term/host", { token: session, host: "evil", ws: true }))).status).toBe(403);
  expect((await hub.handle(req("/api/term/pipe?id=" + "a".repeat(32), { token: session, host: "box-1", ws: true }))).status).toBe(403);
  const first = await openTerminal(hub, session);
  expect(first.status).toBe(200);
  const again = await hub.handle(req(`/api/term?ticket=${first.ticket}&token=${session}`, { ws: true }));
  expect(again.status).toBe(403); // single use
  const other = await ownerSession(hub);
  const t = await (await hub.handle(req("/api/term/ticket", { token: session, body: { host: "box-1", totp: await freshCode(hub) } }))).json() as any;
  expect((await hub.handle(req(`/api/term?ticket=${t.ticket}&token=${other}`, { ws: true }))).status).toBe(403); // another session's ticket
  expect((await hub.handle(req("/api/term/ticket", { token: session, body: { host: "nope" } }))).status).toBe(404);
  expect((await hub.handle(req("/api/term/ticket", { token: session, body: { host: "../x" } }))).status).toBe(404);
});

test("only the machine the owner picked can answer a session, and only once", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const machine = await machineOnline(hub, "box-1");
  await machineOnline(hub, "box-2");
  await openTerminal(hub, session, "box-1");
  const id = JSON.parse(String(machine.sent[0])).id;
  expect((await hub.handle(req(`/api/term/pipe?id=${id}`, { token: "machine-key", host: "box-2", ws: true }))).status).toBe(404);
  expect((await hub.handle(req(`/api/term/pipe?id=${"0".repeat(32)}`, { token: "machine-key", host: "box-1", ws: true }))).status).toBe(404);
  expect((await hub.handle(req(`/api/term/pipe?id=nope`, { token: "machine-key", host: "box-1", ws: true }))).status).toBe(400);
  expect((await hub.handle(req(`/api/term/pipe?id=${id}`, { token: "machine-key", host: "box-1", ws: true }))).headers.get("x-ws")).toBe("1");
  expect((await hub.handle(req(`/api/term/pipe?id=${id}`, { token: "machine-key", host: "box-1", ws: true }))).status).toBe(404);
});

test("the authenticator is asked for a fresh code each time, and no terminal without one bound", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  await machineOnline(hub);
  const none = await openTerminal(hub, session, "box-1", null); // nothing bound at all: fail closed
  expect([none.status, (none as any).body.code]).toEqual([403, "totp_required"]);
  hub.set("totp", { secret: SECRET, bound: Date.now() });
  expect((await openTerminal(hub, session, "box-1", null)).status).toBe(403);
  expect((await openTerminal(hub, session, "box-1", "000000")).status).toBe(403);
  const code = await hotp(b32decode(SECRET), stepAt());
  expect((await openTerminal(hub, session, "box-1", code)).status).toBe(200);
  expect((await openTerminal(hub, session, "box-1", code)).status).toBe(403); // a code works once
});

test("wrong codes count toward the sign-in's daily lockout and raise an alert", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  await machineOnline(hub);
  hub.set("totp", { secret: SECRET, bound: Date.now() });
  for (let i = 0; i < 20; i++) expect((await openTerminal(hub, session, "box-1", "000000")).status).toBe(403);
  const locked = await openTerminal(hub, session, "box-1", await hotp(b32decode(SECRET), stepAt())); // even a right code
  expect(locked.status).toBe(429);
  expect(hub.get("auth_fails").n).toBe(20);
});

const notices = (hub: any) => (hub.sql.exec("SELECT json FROM events").toArray() as any[]).map((r) => JSON.parse(r.json).text as string);
/** What an up-to-date machine does: answer the Worker's probe. */
const answerProbes = (ws: FakeSocket, hub: any) => { const send = ws.send.bind(ws); ws.send = (d: unknown) => { send(d); try { const p = JSON.parse(String(d)); if (p.type === "probe") queueMicrotask(() => hub.webSocketMessage(ws, JSON.stringify({ type: "probe-ack", n: p.n }))); } catch {} }; };

test("a registration over a socket that still answers its probe is announced, with both IPs", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const r1 = await hub.handle(new Request("https://hub.test/api/term/host", { headers: { authorization: "Bearer machine-key", "x-noop-host": "box-1", upgrade: "websocket", "cf-connecting-ip": "1.1.1.1" } }));
  expect(r1.headers.get("x-ws")).toBe("1");
  const first = pairs.at(-1)!;
  answerProbes(first, hub);
  expect(notices(hub).some((t) => /registered its terminal again/.test(t))).toBe(false);
  await hub.handle(new Request("https://hub.test/api/term/host", { headers: { authorization: "Bearer machine-key", "x-noop-host": "box-1", upgrade: "websocket", "cf-connecting-ip": "2.2.2.2" } }));
  expect(first.closed?.reason).toBe("replaced");
  const n = notices(hub).find((t) => /box-1/.test(t) && /(registered its terminal again|终端在旧连接仍然响应)/.test(t));
  expect(n).toContain("2.2.2.2");
  expect(n).toContain("1.1.1.1");
});

test("two live copies reconnecting over each other raise one alert, not one per reconnect", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const reg = async () => { await hub.handle(new Request("https://hub.test/api/term/host", { headers: { authorization: "Bearer machine-key", "x-noop-host": "box-1", upgrade: "websocket" } })); answerProbes(pairs.at(-1)!, hub); };
  await reg();
  for (let i = 0; i < 4; i++) await reg();
  expect(notices(hub).filter((t) => /box-1/.test(t) && /终端在旧连接仍然响应|registered its terminal again/.test(t)).length).toBe(1);
});

test("a leftover socket that never answers is replaced without an alert", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const first = await machineOnline(hub);
  const t0 = Date.now();
  hub.probeMs = 30; // a short probe window for the test
  await machineOnline(hub);
  expect(first.closed?.reason).toBe("replaced");
  expect(first.sent.some((m: any) => String(m).includes('"probe"'))).toBe(true);
  expect(notices(hub).some((t) => /box-1/.test(t) && /(registered its terminal again|终端在旧连接仍然响应)/.test(t))).toBe(false);
  expect(Date.now() - t0).toBeLessThan(2000);
});

test("a socket whose send throws is dead at once", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const first = await machineOnline(hub);
  first.send = () => { throw new Error("closed"); };
  const t0 = Date.now();
  await machineOnline(hub);
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(notices(hub).some((t) => /box-1/.test(t) && /(registered its terminal again|终端在旧连接仍然响应)/.test(t))).toBe(false);
});

test("a machine token claims the first terminal name it registers; no other key can take that name or change its own", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const join = async (host: string) => ((await (await hub.handle(req("/api/host/join", { token: session, body: { host } }))).json()) as any).token as string;
  const a = await join("box-1"), b = await join("box-2");
  const reg = (token: string, host: string) => hub.handle(req("/api/term/host", { token, host, ws: true }));
  expect((await reg(a, "box-1")).headers.get("x-ws")).toBe("1");
  expect((await reg(b, "box-1")).status).toBe(403); // another machine's key
  expect((await reg("machine-key", "box-1")).status).toBe(403); // not even the root key
  expect((await reg(a, "box-2")).status).toBe(403); // a token cannot hop to another name
  expect((await reg(b, "box-2")).headers.get("x-ws")).toBe("1");
  expect(notices(hub).some((t) => /box-1/.test(t) && /(Refused|已拒绝)/.test(t))).toBe(true);
  const a2 = await join("box-1"); // joining again replaces the machine's token and frees its name
  expect((await reg(a, "box-1")).status).toBe(401);
  hub.probeMs = 30;
  expect((await reg(a2, "box-1")).headers.get("x-ws")).toBe("1");
});

test("after one good code the same login opens terminals without another for the grace period; another login or an expired grace asks again", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub), other = await ownerSession(hub);
  const machine = await machineOnline(hub);
  expect((await openTerminal(hub, session, "box-1", null)).status).toBe(403); // never verified
  const first = await openTerminal(hub, session); // a fresh code
  expect(first.status).toBe(200);
  expect((await openTerminal(hub, session, "box-1", null)).status).not.toBe(403); // no code needed now
  expect((await openTerminal(hub, other, "box-1", null)).status).toBe(403); // the grace belongs to the login that proved it
  hub.set("term_unlock", { session, until: Date.now() - 1 });
  expect((await openTerminal(hub, session, "box-1", null)).status).toBe(403); // expired
  // a terminal id the client wants back reaches the machine, a malformed one does not
  const code = await freshCode(hub);
  const t = await hub.handle(req("/api/term/ticket", { token: session, body: { host: "box-1", totp: code, term: "ab".repeat(16) } }));
  const { ticket } = await t.json() as any;
  machine.sent.length = 0;
  await hub.handle(req(`/api/term?ticket=${ticket}&cols=80&rows=24&token=${session}`, { ws: true }));
  expect(JSON.parse(String(machine.sent[0])).term).toBe("ab".repeat(16));
  const code2 = await freshCode(hub);
  const t2 = await hub.handle(req("/api/term/ticket", { token: session, body: { host: "box-1", totp: code2, term: "../x" } }));
  machine.sent.length = 0;
  await hub.handle(req(`/api/term?ticket=${(await t2.json() as any).ticket}&cols=80&rows=24&token=${session}`, { ws: true }));
  expect(JSON.parse(String(machine.sent[0])).term).toBeUndefined();
});

test("a task or folder the owner asks for reaches the machine's open message, cleaned; bad values are dropped and the chat says where", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const machine = await machineOnline(hub);
  const opened = async (body: Record<string, unknown>) => {
    const t = await hub.handle(req("/api/term/ticket", { token: session, body: { host: "box-1", totp: await freshCode(hub), ...body } }));
    machine.sent.length = 0;
    await hub.handle(req(`/api/term?ticket=${(await t.json() as any).ticket}&cols=80&rows=24&token=${session}`, { ws: true }));
    const msg = JSON.parse(String(machine.sent[0]));
    pairs.at(-1)!.close(); // free the slot (4 open terminals at most)
    return msg;
  };
  const a = await opened({ task: "T-0136", repo: "jinzhongjia/noop" });
  expect([a.task, a.repo, a.cwd]).toEqual(["T-0136", "jinzhongjia/noop", undefined]);
  const b = await opened({ cwd: "~/work/noop" });
  expect([b.cwd, b.task]).toEqual(["~/work/noop", undefined]);
  const c = await opened({ task: "T-1", cwd: "/etc" }); // a task wins over a folder: one meaning per open
  expect([c.task, c.cwd]).toEqual(["T-1", undefined]);
  for (const bad of [{ cwd: "a\u0000b" }, { cwd: "a\nb" }, { cwd: "x".repeat(513) }, { cwd: 5 }, { task: "../x" }, { task: "a b" }, { task: "T-1".repeat(30) }]) {
    const d = await opened(bad as Record<string, unknown>);
    expect([d.cwd, d.task, d.repo]).toEqual([undefined, undefined, undefined]); // opens in Home, as before
  }
  const e = await opened({ task: "T-9", repo: "bad\u0007repo" });
  expect([e.task, e.repo]).toEqual(["T-9", undefined]);
  const texts = (hub.sql.exec("SELECT json FROM events").toArray() as any[]).map((r) => JSON.parse(r.json).text as string);
  expect(texts.some((t) => /Terminal opened on box-1 · T-0136 /.test(t) || /终端已在 box-1 · T-0136 /.test(t))).toBe(true);
  expect(texts.some((t) => /~\/work\/noop/.test(t))).toBe(true);
});

test("the owner may send resize and kill to the machine, nothing else", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const machine = await machineOnline(hub);
  const { owner } = await openTerminal(hub, session);
  await hub.handle(req(`/api/term/pipe?id=${JSON.parse(String(machine.sent[0])).id}`, { token: "machine-key", host: "box-1", ws: true }));
  const pipe = pairs.at(-1)!;
  hub.webSocketMessage(owner, JSON.stringify({ type: "kill", extra: "x" }));
  expect(JSON.parse(String(pipe.sent.at(-1)))).toEqual({ type: "kill" });
  expect(owner.closed ?? null).toBeNull();
});

test("frames that are too big or owner text that is not a resize end the session", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const machine = await machineOnline(hub);
  const { owner } = await openTerminal(hub, session);
  await hub.handle(req(`/api/term/pipe?id=${JSON.parse(String(machine.sent[0])).id}`, { token: "machine-key", host: "box-1", ws: true }));
  const pipe = pairs.at(-1)!;
  hub.webSocketMessage(owner, JSON.stringify({ type: "open", id: "x" })); // the owner can't speak to the machine's control channel
  expect(owner.closed?.code).toBe(1009);
  expect(pipe.sent.length).toBe(0);
});

test("at most four terminals at once", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  await machineOnline(hub);
  for (let i = 0; i < 4; i++) expect((await openTerminal(hub, session)).status).toBe(200);
  expect((await openTerminal(hub, session)).status).toBe(429);
});

test("switching a machine's terminal on from the app needs the owner, a fresh 2FA code, and reaches the machine; off needs only the session", async () => {
  const { hub } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const session = await ownerSession(hub);
  const post = (body: unknown, token: string = session) => hub.handle(req("/api/term/enable", { token, body }));
  const inbox = async () => ((await (await hub.handle(req("/api/host/inbox?after=0", { token: "machine-key" }))).json()) as any).items.filter((i: any) => i.type === "terminal");
  expect((await post({ host: "box-1", enabled: true }, "machine-key")).status).toBe(403); // the machine key can't switch shells on
  expect((await post({ host: "box-1", enabled: true }, "")).status).toBe(401);
  expect((await post({ host: "../x", enabled: true })).status).toBe(400);
  const none = await post({ host: "box-1", enabled: true, totp: "123456" }); // no authenticator bound: no shell either
  expect([none.status, ((await none.json()) as any).code]).toEqual([403, "totp_required"]);
  hub.set("totp", { secret: SECRET, bound: Date.now() });
  const nocode = await post({ host: "box-1", enabled: true });
  expect([nocode.status, ((await nocode.json()) as any).code]).toEqual([403, "totp"]);
  const wrong = await post({ host: "box-1", enabled: true, totp: "000000" });
  expect(wrong.status).toBe(403);
  expect(await inbox()).toEqual([]);
  expect(((await (await hub.handle(req("/api/term/hosts", { token: session }))).json()) as any).enabled).toEqual([]);

  const code = await freshCode(hub);
  const ok = await post({ host: "box-1", enabled: true, totp: code });
  expect(ok.status).toBe(200);
  expect(await inbox()).toMatchObject([{ type: "terminal", host: "box-1", enabled: true }]);
  expect(((await (await hub.handle(req("/api/term/hosts", { token: session }))).json()) as any).enabled).toEqual(["box-1"]);
  expect((await post({ host: "box-1", enabled: true, totp: code })).status).toBe(403); // a code works once

  // the general settings route can't smuggle it in without the code
  await hub.handle(req("/api/settings", { token: session, method: "PUT", body: { terminal: { hosts: { "box-2": true } }, media_days: 7 } }));
  expect((await inbox()).length).toBe(1);

  // off: no code, live shells and the machine's offer go at once
  const machine = await machineOnline(hub);
  const off = await post({ host: "box-1", enabled: false });
  expect(off.status).toBe(200);
  expect(machine.closed?.code).toBe(1000);
  expect(await inbox()).toMatchObject([{ host: "box-1", enabled: true }, { host: "box-1", enabled: false }]);
  expect(((await (await hub.handle(req("/api/term/hosts", { token: session }))).json()) as any).enabled).toEqual([]);
  // the machine reconnecting before it has read the setting is turned away, no terminal can be had from it; switching on again lifts that
  expect((await hub.handle(req("/api/term/host", { token: "machine-key", host: "box-1", ws: true }))).status).toBe(403);
  expect((await hub.handle(req("/api/term/host", { token: "machine-key", host: "box-2", ws: true }))).headers.get("x-ws")).toBe("1"); // others are not held
  expect((await post({ host: "box-1", enabled: true, totp: await freshCode(hub) })).status).toBe(200);
  expect((await hub.handle(req("/api/term/host", { token: "machine-key", host: "box-1", ws: true }))).headers.get("x-ws")).toBe("1");
});
