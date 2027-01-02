// Worker-side wakeups: hibernating sockets on the Hub, commit broadcasts, budget shedding, the client bridge, and the
// non-lossy daemon nap. Zero network and zero external services.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { startWorkerBridge, WORKER_WAKE_DEBOUNCE_MS, WORKER_WAKE_MIN_MS } from "../src/cloud";
import { nap, wakeDaemon } from "../src/cli";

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
const { Hub, isWorkerWakePath } = await import(workerModule);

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
const b64 = (s: string) => Buffer.from(s).toString("base64");
const until = async (ok: () => boolean, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await Bun.sleep(5);
};

async function connectWorker(hub: any, socks: { ws: FakeSocket; tags: string[] }[], host: string, token = "machine-key") {
  const r = await hub.handle(req(`/api/host/stream?role=worker&host=${encodeURIComponent(host)}`, { token, ws: true }));
  expect(r.headers.get("x-ws")).toBe("1");
  return socks.at(-1)!;
}
async function commit(hub: any, path: string, host = "arch") {
  const r = await hub.handle(req("/api/files/commit", { token: "machine-key", host, body: { msg: `touch ${path}`, changes: [{ path, base_version: 0, content: b64("x") }] } }));
  const body = await r.json() as any;
  expect(r.status).toBe(200);
  return body.rev as number;
}

test("worker sockets register as workers, stay invisible as hosts, and reconnect replaces the old socket", async () => {
  const { hub, socks } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  expect(hub.hostOnline()).toBe(false);
  const first = await connectWorker(hub, socks, "arch");
  expect(first.tags).toEqual(["worker", "w:arch", expect.stringMatching(/^k:[0-9a-f]{32}$/)]);
  expect(first.tags).not.toContain("host");
  expect(hub.hostOnline()).toBe(false);

  const usage = await (await hub.handle(req("/api/usage", { token: "machine-key" }))).json() as any;
  expect(usage.sockets.worker).toBe(1);
  expect(usage.sockets.host).toBe(0);

  const replacement = await connectWorker(hub, socks, "arch");
  expect(first.ws.closed).toEqual({ code: 1000, reason: "replaced" });
  expect(replacement.tags).toEqual(["worker", "w:arch", expect.stringMatching(/^k:[0-9a-f]{32}$/)]);
  expect(replacement.ws.closed).toBeNull();

  const bad = await hub.handle(req("/api/host/stream?role=worker&host=..%2Fx", { token: "machine-key", ws: true }));
  expect(bad.status).toBe(400);
  const missing = await hub.handle(req("/api/host/stream?role=worker", { token: "machine-key", ws: true }));
  expect(missing.status).toBe(400);

  const session = await hub.newSession("owner@example.com", "test");
  const forbidden = await hub.handle(req("/api/host/stream?role=worker&host=arch", { token: session, ws: true }));
  expect(forbidden.status).toBe(403);
});

test("commit broadcast wakes other workers only for worker-wake paths and excludes the committer", async () => {
  const { hub, socks } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com" });
  const arch = await connectWorker(hub, socks, "arch");
  const box = await connectWorker(hub, socks, "box");

  for (const path of ["tasks/inbox/T-0001.md", "tasks/active/T-0001.md", "fleet/login.json", "settings.json"]) {
    expect(isWorkerWakePath(path)).toBe(true);
    const rev = await commit(hub, path, "arch");
    expect(arch.ws.sent.length).toBe(0);
    expect(box.ws.sent.length).toBeGreaterThan(0);
    expect(JSON.parse(String(box.ws.sent.at(-1)))).toEqual({ type: "wake", rev, paths: [path] });
  }
  const before = box.ws.sent.length;
  for (const path of ["journal/2026-12-31.md", "fleet/hosts/arch.json", "tasks/done/T-0001.md"]) {
    expect(isWorkerWakePath(path)).toBe(false);
    await commit(hub, path, "arch");
  }
  expect(box.ws.sent.length).toBe(before);
  expect(arch.ws.sent.length).toBe(0);
});

test("shedding the write budget stops commit wake frames", async () => {
  const { hub, socks } = makeHub({ HUB_OWNER_EMAIL: "owner@example.com", HUB_DAILY_WRITE_BUDGET: "10" });
  const box = await connectWorker(hub, socks, "box");
  hub.today().rowsWritten = 8;
  expect(hub.level()).toBe("shed");
  await commit(hub, "tasks/inbox/T-0001.md", "arch");
  expect(box.ws.sent.length).toBe(0);
});

class MockSocket {
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(d: unknown) { this.sent.push(d); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.onclose?.(); }
  open() { this.onopen?.(); }
  emit(d: unknown) { this.onmessage?.({ data: typeof d === "string" ? d : JSON.stringify(d) }); }
}

function bridgeCfg() {
  return { cloud: { url: "https://hub.test" }, server: { token: "t" }, host: { name: "arch" } } as any;
}

test("worker bridge coalesces burst wakes, enforces min interval, and ignores stale revisions", async () => {
  expect(WORKER_WAKE_DEBOUNCE_MS).toBe(300);
  expect(WORKER_WAKE_MIN_MS).toBe(2_000);
  const wakes: { rev?: number; paths?: string[]; at: number }[] = [];
  const sockets: MockSocket[] = [];
  const seenUrls: string[] = [];
  const stop = startWorkerBridge(bridgeCfg(), (info) => wakes.push({ ...info, at: Date.now() }), {
    debounceMs: 40, minIntervalMs: 200, localRev: () => 10,
    connectSocket: (url) => { seenUrls.push(url); const s = new MockSocket(); sockets.push(s); return s as any; },
  });
  try {
    expect(sockets.length).toBe(1);
    expect(seenUrls[0]).toContain("/api/host/stream?role=worker&host=arch");
    const sock = sockets[0];
    sock.open();

    sock.emit({ type: "wake", rev: 10, paths: ["stale-at"] });
    sock.emit({ type: "wake", rev: 5, paths: ["stale-below"] });
    await Bun.sleep(100);
    expect(wakes.length).toBe(0);

    sock.emit({ type: "wake", rev: 11, paths: ["a"] });
    sock.emit({ type: "wake", rev: 12, paths: ["b"] });
    sock.emit({ type: "wake", rev: 13, paths: ["c"] });
    expect(wakes.length).toBe(0);
    await until(() => wakes.length === 1);
    expect(wakes[0]).toMatchObject({ rev: 13, paths: ["c"] });

    sock.emit({ type: "wake", rev: 14, paths: ["d"] });
    await Bun.sleep(70); // past debounce, before min interval
    expect(wakes.length).toBe(1);
    await until(() => wakes.length === 2);
    expect(wakes[1]).toMatchObject({ rev: 14, paths: ["d"] });
    expect(wakes[1].at - wakes[0].at).toBeGreaterThanOrEqual(180);
  } finally {
    stop();
  }
});

test("stopping the worker bridge closes the socket and cancels pending wakes and reconnects", async () => {
  const wakes: unknown[] = [];
  const sockets: MockSocket[] = [];
  const stop = startWorkerBridge(bridgeCfg(), (info) => wakes.push(info), {
    debounceMs: 30, minIntervalMs: 50, localRev: () => 0,
    connectSocket: () => { const s = new MockSocket(); sockets.push(s); return s as any; },
  });
  const sock = sockets[0];
  sock.open();
  sock.emit({ type: "wake", rev: 3, paths: ["tasks/inbox/T-0001.md"] });
  stop();
  expect(sock.closed).toEqual({ code: 1000, reason: "stopping" });
  await Bun.sleep(100);
  expect(wakes.length).toBe(0);
  expect(sockets.length).toBe(1);
});

test("worker bridge rebuilds headers on reconnect and a stale socket close does not disturb its replacement", async () => {
  const sockets: MockSocket[] = [];
  const headerSets: Record<string, string>[] = [];
  let headerCalls = 0;
  const stop = startWorkerBridge(bridgeCfg(), () => {}, {
    debounceMs: 20, minIntervalMs: 50, localRev: () => 0,
    pingMs: 20, pongTimeoutMs: 60_000, reconnectInitialMs: 30,
    buildHeaders: () => { headerCalls++; return { "x-noop-host": "arch", "x-test-proof": `proof-${headerCalls}` }; },
    connectSocket: (_url, headers) => { headerSets.push(headers); const s = new MockSocket(); sockets.push(s); return s as any; },
  });
  try {
    expect(sockets.length).toBe(1);
    expect(headerSets[0]["x-test-proof"]).toBe("proof-1");
    const first = sockets[0];
    first.open();
    first.onclose?.();
    await until(() => sockets.length === 2);
    expect(headerCalls).toBe(2);
    expect(headerSets[1]["x-test-proof"]).toBe("proof-2");

    const replacement = sockets[1];
    replacement.open();
    first.onclose?.(); // late close from the socket that was already replaced
    await until(() => replacement.sent.length > 0);
    expect(replacement.sent).toContain("ping"); // its keepalive is still running
    await Bun.sleep(80); // a stale close would have scheduled another reconnect
    expect(sockets.length).toBe(2);
    expect(headerCalls).toBe(2);
  } finally {
    stop();
  }
});

test("wakeDaemon before nap resolves once, and the next nap actually sleeps", async () => {
  wakeDaemon();
  const t0 = Date.now();
  await nap(60_000);
  expect(Date.now() - t0).toBeLessThan(1_000);
  const t1 = Date.now();
  await nap(50);
  const waited = Date.now() - t1;
  expect(waited).toBeGreaterThanOrEqual(30);
  expect(waited).toBeLessThan(5_000);
});
