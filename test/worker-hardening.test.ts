// Hardening regression tests: role guards, query-token restrictions, concurrent TOTP replay/lockout, logout socket and
// refresh-token revocation, streaming uploads/media, SSRF guards, DPoP replay persistence, pruneMedia and repo validation.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { b64u, thumbprint } from "../cloud/src/dpop";
import { b32decode, hotp, stepAt } from "../cloud/src/totp";
import { OWNER_REPO_RE, sha256, validRepo } from "../cloud/src/util";
import { discover, register, safeHttpsUrl, tokenRequest, type OAuthState } from "../cloud/src/mcp-oauth";
import { parseGithubRef } from "../cloud/src/tools";
import { MAX_UPLOAD } from "../cloud/src/uploads";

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
(globalThis as any).WebSocketPair = class {
  0: FakeSocket; 1: FakeSocket;
  constructor() { this[0] = new FakeSocket(); this[1] = new FakeSocket(); }
};
const origResponse = globalThis.Response;
// Bun refuses status 101 on a Response; the Worker runtime takes it with a webSocket.
(globalThis as any).Response = class extends origResponse {
  constructor(b?: any, i?: any) { super(b, i?.status === 101 ? { status: 200, headers: { "x-ws": "1" } } : i); }
};

const workerModule = "../cloud/src/index";
const { Hub } = await import(workerModule);

function makeHub(env: Record<string, unknown> = {}, existingDb?: Database) {
  const db = existingDb ?? new Database(":memory:");
  const queries: string[] = [];
  const cursor = (rows: unknown[]) => Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 });
  const sql = {
    exec: (q: string, ...args: unknown[]) => {
      queries.push(q);
      if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); }
      return cursor(db.query(q).all(...(args as never[])));
    },
    get databaseSize() { return 0; },
  };
  const socks: { ws: FakeSocket; tags: string[] }[] = [];
  const ctx = {
    storage: { sql, transactionSync: (f: () => void) => f() },
    setWebSocketAutoResponse: () => {},
    getWebSockets: (tag?: string) => socks.filter((s) => !tag || s.tags.includes(tag)).map((s) => s.ws),
    getTags: (ws: FakeSocket) => socks.find((s) => s.ws === ws)?.tags ?? [],
    acceptWebSocket: (ws: FakeSocket, tags: string[] = []) => { socks.push({ ws, tags }); },
    waitUntil: () => {},
  };
  const hub = new Hub(ctx as never, { HUB_TOKEN: "root-token", HUB_OWNER_EMAIL: "owner@example.com", ...env } as never);
  return { hub, db, socks, queries };
}

type CallOpts = { body?: unknown; form?: FormData; headers?: Record<string, string> };
async function call(hub: any, token: string | null, path: string, method = "GET", o: CallOpts = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  let body: any;
  if (o.form) body = o.form;
  else if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await hub.handle(new Request(`https://hub${path}`, { method, headers, body }));
  let json: any = null;
  try { json = await res.clone().json(); } catch {}
  return { status: res.status, body: json, res };
}
async function login(hub: any) { return hub.newSession("owner@example.com", "browser") as Promise<string>; }

// ---- key/proof helpers for DPoP
const enc = new TextEncoder();
const shaB64u = async (s: string) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(s)));
type Key = { priv: CryptoKey; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string }; jkt: string };
async function newKey(): Promise<Key> {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const j = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as any;
  const jwk = { kty: "EC" as const, crv: "P-256" as const, x: j.x, y: j.y };
  return { priv: kp.privateKey, jwk, jkt: (await thumbprint(jwk))! };
}
async function proof(k: Key, o: { method: string; url: string; token: string; jti?: string }) {
  const u = new URL(o.url);
  const head = b64u(enc.encode(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: k.jwk })));
  const body = b64u(enc.encode(JSON.stringify({ htm: o.method, htu: u.origin + u.pathname, iat: Math.floor(Date.now() / 1000), jti: o.jti ?? crypto.randomUUID(), ath: await shaB64u(o.token) })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.priv, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64u(sig)}`;
}

test("role guards: owner-only and machine-only routes return 403 for the wrong principal", async () => {
  const { hub } = makeHub();
  const owner = await login(hub);
  const machine = "root-token";
  const ownerOnly: [string, string, CallOpts?][] = [
    ["POST", "/api/push/answer", { body: { ref: "D-1", answer: "A" } }],
    ["POST", "/api/messages", { body: { text: "hi" } }],
    ["POST", "/api/uploads"],
    ["PUT", "/api/settings", { body: { media_days: 7 } }],
    ["GET", "/api/stream", { headers: { upgrade: "websocket" } }],
  ];
  for (const [method, path, o] of ownerOnly) {
    const r = await call(hub, machine, path, method, o);
    expect([path, r.status, r.body?.error]).toEqual([path, 403, "owner session required"]);
  }
  const machineOnly: [string, string, CallOpts?][] = [
    ["POST", "/api/media"],
    ["POST", "/api/events", { body: { from: "h", kind: "notice", text: "x" } }],
    ["PUT", "/api/host/state", { body: { status: {}, settings: { current: {} } } }],
    ["GET", "/api/host/inbox"],
  ];
  for (const [method, path, o] of machineOnly) {
    const r = await call(hub, owner, path, method, o);
    expect([path, r.status, r.body?.error]).toEqual([path, 403, "forbidden"]);
  }
  // the right principal still reaches the same handlers
  expect((await call(hub, owner, "/api/settings", "PUT", { body: { media_days: 7 } })).status).toBe(200);
  expect((await call(hub, owner, "/api/messages", "POST", { body: { text: "hello" } })).status).toBe(200);
  expect((await call(hub, owner, "/api/push/answer", "POST", { body: { ref: "D-1", answer: "A" } })).status).toBe(200);
  expect((await call(hub, machine, "/api/events", "POST", { body: { from: "h", kind: "notice", text: "x" } })).status).toBe(200);
  expect((await call(hub, machine, "/api/host/state", "PUT", { body: { status: {}, settings: { current: {} } } })).status).toBe(200);
  expect(((await call(hub, machine, "/api/host/inbox")).body as any).items.some((i: any) => i.type === "message")).toBe(true);
});

test("?token= is rejected on JSON routes and allowed on WebSocket and media GET only", async () => {
  const { hub, socks } = makeHub();
  const owner = await login(hub);
  expect((await call(hub, null, `/api/status?token=${owner}`)).status).toBe(401);
  expect((await call(hub, null, `/api/host/inbox?token=root-token`)).status).toBe(401);
  expect((await call(hub, null, `/api/events?token=root-token`, "POST", { body: {} })).status).toBe(401);

  const ws = await hub.handle(new Request(`https://hub/api/stream?token=${owner}`, { headers: { upgrade: "websocket" } }));
  expect(ws.headers.get("x-ws")).toBe("1");
  expect(socks.at(-1)!.tags).toContain("owner");
  expect(socks.at(-1)!.tags.some((t) => t.startsWith("k:"))).toBe(true);

  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "a.bin", { type: "image/png" }));
  const up = await call(hub, "root-token", "/api/media", "POST", { form });
  expect(up.status).toBe(200);
  const url = up.body.url as string;
  const media = await call(hub, null, `${url}?token=root-token`);
  expect(media.status).toBe(200);
  expect(new Uint8Array(await media.res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
});

test("TOTP: concurrent replay of one code succeeds once; concurrent wrong guesses hit the daily lockout", async () => {
  const SECRET = "JBSWY3DPEHPK3PXP", EMAIL = "owner@example.com", CODE = "K7MPQ3XR";
  const insertCode = async (hub: any, email = EMAIL) => hub.sql.exec("INSERT OR REPLACE INTO auth_codes (email, hash, expires, attempts) VALUES (?, ?, ?, 0)",
    email, await sha256(`${email}:${CODE}`), Date.now() + 600_000);

  const a = makeHub().hub;
  a.set("totp", { secret: SECRET, bound: Date.now() });
  await insertCode(a);
  const totp = await hotp(b32decode(SECRET), stepAt());
  const results = await Promise.all([a.checkCode(EMAIL, CODE, totp), a.checkCode(EMAIL, CODE, totp)]);
  expect(results.filter((r) => r.email).length).toBe(1);
  expect(results.filter((r) => r.error).length).toBe(1);
  expect(a.sql.exec("SELECT COUNT(*) AS n FROM auth_codes").toArray()[0].n).toBe(0); // consumed atomically

  const b = makeHub().hub;
  b.set("totp", { secret: SECRET, bound: Date.now() });
  // distinct emails/codes so the per-code attempts limit does not stop them before the daily lockout counter
  const emails = Array.from({ length: 25 }, (_, i) => `u${i}@example.com`);
  for (const e of emails) await insertCode(b, e);
  b.set("auth_fails", { day: new Date().toISOString().slice(0, 10), n: 0 });
  const guesses = await Promise.all(emails.map((e) => b.checkCode(e, "AAAAAAAA", "000000")));
  expect(guesses.filter((r) => r.status === 401).length).toBe(20);
  expect(guesses.filter((r) => r.status === 429).length).toBe(5);
  expect(b.get("auth_fails").n).toBe(20);
  expect(b.sql.exec("SELECT COUNT(*) AS n FROM auth_codes").toArray()[0].n).toBe(0);
  await insertCode(b, EMAIL);
  expect((await b.checkCode(EMAIL, CODE, totp)).status).toBe(429); // locked even with a fresh valid pair
});

test("logout closes tagged owner/host/worker/termhost sockets and deletes oauth_refresh", async () => {
  const { hub, socks } = makeHub();
  const owner = await login(hub);
  const ownerHash = await sha256(owner);
  hub.sql.exec("INSERT INTO oauth_refresh (hash, client_id, email, session, created) VALUES (?, ?, ?, ?, ?)",
    "refresh-hash", "client-1", "owner@example.com", ownerHash, Date.now());
  const join = await call(hub, owner, "/api/host/join", "POST", { body: { host: "box" } });
  const machine = join.body.token as string;

  const open = async (path: string, headers: Record<string, string>) => {
    const r = await hub.handle(new Request(`https://hub${path}`, { headers: { upgrade: "websocket", ...headers } }));
    expect(r.headers.get("x-ws")).toBe("1");
    return socks.at(-1)!.ws;
  };
  const ownerWs = await open(`/api/stream?token=${owner}`, {});
  const hostWs = await open(`/api/host/stream?token=${machine}`, {});
  const workerWs = await open(`/api/host/stream?token=${machine}&role=worker&host=box`, {});
  const termWs = await open(`/api/term/host?token=${machine}`, { "x-noop-host": "box" });

  expect((await call(hub, owner, "/api/auth/logout", "POST", { body: {} })).status).toBe(200);
  for (const ws of [ownerWs, hostWs, workerWs, termWs]) expect(ws.closed).toEqual({ code: 1008, reason: "logged out" });
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM sessions").toArray()[0].n).toBe(0);
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM machine_tokens").toArray()[0].n).toBe(0);
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM oauth_refresh").toArray()[0].n).toBe(0);
  expect((await call(hub, machine, "/api/status")).status).toBe(401);
});

test("uploads reject oversized/empty files before reading their bytes; media HEAD and Range fetch chunks only", async () => {
  const { hub, queries } = makeHub();
  const owner = await login(hub);
  let read = false;
  const fakeFile = (size: number) => ({ size, name: "big.png", type: "image/png", arrayBuffer: async () => { read = true; throw new Error("must not read"); } });
  const uploadReq = (file: unknown, headers: Record<string, string> = {}) => {
    const req = new Request("https://hub/api/uploads", { method: "POST", headers: { authorization: `Bearer ${owner}`, ...headers } });
    (req as any).formData = async () => ({ get: (k: string) => k === "file" ? file : null });
    return req;
  };
  let r = await hub.handle(uploadReq(fakeFile(MAX_UPLOAD + 1)));
  expect(r.status).toBe(413);
  expect(read).toBe(false);
  r = await hub.handle(uploadReq(fakeFile(0)));
  expect(r.status).toBe(400);
  let called = false;
  const bigCl = new Request("https://hub/api/uploads", { method: "POST", headers: { authorization: `Bearer ${owner}`, "content-length": String(MAX_UPLOAD + 500_000) } });
  (bigCl as any).formData = async () => { called = true; return { get: () => null }; };
  r = await hub.handle(bigCl);
  expect(r.status).toBe(413);
  expect(called).toBe(false);

  // media: 2.5 chunks so a range crosses the SQLite chunk boundary
  const bytes = new Uint8Array(2_500_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
  const form = new FormData();
  form.set("file", new File([bytes], "clip.bin", { type: "video/mp4" }));
  const up = await call(hub, "root-token", "/api/media", "POST", { form });
  expect(up.status).toBe(200);
  const id = (up.body.url as string).slice("/media/".length);
  expect(id).toMatch(/^\d{13}-clip\.bin-[0-9a-f]{8}$/);

  queries.length = 0;
  const head = await call(hub, "root-token", `/media/${id}`, "HEAD");
  expect(head.status).toBe(200);
  expect(head.res.headers.get("content-length")).toBe("2500000");
  expect(head.res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(await head.res.arrayBuffer()).toHaveProperty("byteLength", 0);
  expect(queries.some((q) => q.includes("SUM(LENGTH(data))"))).toBe(true);
  expect(queries.some((q) => /SELECT data FROM media/.test(q))).toBe(false);

  queries.length = 0;
  const range = await call(hub, "root-token", `/media/${id}`, "GET", { headers: { range: "bytes=999990-1000010" } });
  expect(range.status).toBe(206);
  expect(range.res.headers.get("content-range")).toBe("bytes 999990-1000010/2500000");
  expect(range.res.headers.get("content-length")).toBe("21");
  expect(new Uint8Array(await range.res.arrayBuffer())).toEqual(bytes.slice(999990, 1000011));
  expect(queries.some((q) => /n BETWEEN \? AND \?/.test(q))).toBe(true);

  const badRange = await call(hub, "root-token", `/media/${id}`, "GET", { headers: { range: "bytes=999999999-" } });
  expect(badRange.status).toBe(416);
  expect(badRange.res.headers.get("content-range")).toBe("bytes */2500000");
  expect((await call(hub, "root-token", "/media/%E0%A4%A")).status).toBe(400);

  const stringForm = new FormData();
  stringForm.set("file", "not-a-file");
  expect((await call(hub, "root-token", "/api/media", "POST", { form: stringForm })).status).toBe(400);

  // pruneMedia walks a PK range, not instr/substr/CAST
  hub.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", "1000000000001-old", 0, "image/png", new Uint8Array([1]).buffer);
  hub.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", `${Date.now()}-new`, 0, "image/png", new Uint8Array([2]).buffer);
  hub.set("settings", { current: { media_days: 7 } });
  queries.length = 0;
  hub.pruneMedia(true);
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM media WHERE id = '1000000000001-old'").toArray()[0].n).toBe(0);
});

test("pruneMedia keeps recent media and uses the id range predicate", async () => {
  const { hub, queries } = makeHub();
  const nowId = `${Date.now()}-keep`;
  hub.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", "1000000000001-old", 0, "image/png", new Uint8Array([1]).buffer);
  hub.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", nowId, 0, "image/png", new Uint8Array([2]).buffer);
  hub.set("settings", { current: { media_days: 7 } });
  queries.length = 0;
  hub.pruneMedia(true);
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM media WHERE id = '1000000000001-old'").toArray()[0].n).toBe(0);
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM media WHERE id = ?", nowId).toArray()[0].n).toBe(1);
  const del = queries.find((q) => q.startsWith("DELETE FROM media"));
  expect(del).toContain("id >= '1000000000000-' AND id < ?");
  expect(del).not.toMatch(/instr|substr|CAST/i);
});

test("mcp-oauth rejects loopback/private/internal destinations and uses redirect:manual", async () => {
  for (const bad of ["http://mcp.example.com/mcp", "https://localhost/mcp", "https://127.0.0.1/mcp", "https://169.254.169.254/latest",
    "https://10.0.0.5/mcp", "https://172.16.0.5/mcp", "https://192.168.1.5/mcp", "https://[::1]/mcp", "https://[fc00::1]/mcp",
    "https://[fe80::1]/mcp", "https://box.local/mcp", "https://metadata.google.internal/mcp", "https://intranet/mcp"]) {
    expect(safeHttpsUrl(bad)).toBe(false);
  }
  expect(safeHttpsUrl("https://mcp.example.com/mcp")).toBe(true);
  const seen: { url: string; init?: RequestInit }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    if (url === "https://mcp.example.com/mcp") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://127.0.0.1/meta"' } });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  expect(await discover(f, "https://mcp.example.com/mcp")).toBeNull();
  expect(seen.every((x) => !x.url.includes("127.0.0.1"))).toBe(true);
  expect(seen.every((x) => x.init?.redirect === "manual")).toBe(true);
  seen.length = 0;
  expect(await discover(f, "https://127.0.0.1/mcp")).toBeNull();
  expect(seen.length).toBe(0);

  const privateIssuer = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push({ url, init: {} });
    if (url.endsWith("oauth-protected-resource/mcp") || url.endsWith("oauth-protected-resource")) return Response.json({ authorization_servers: ["https://10.0.0.1"] });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  expect(await discover(privateIssuer, "https://mcp.example.com/mcp")).toBeNull();
  expect(seen.every((x) => !x.url.includes("10.0.0.1"))).toBe(true);

  const privateEndpoint = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("protected-resource/mcp")) return Response.json({ authorization_servers: ["https://auth.example.com"] });
    if (url.includes("oauth-authorization-server")) return Response.json({ authorization_endpoint: "https://auth.example.com/authorize", token_endpoint: "https://127.0.0.1/token" });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  expect(await discover(privateEndpoint, "https://mcp.example.com/mcp")).toBeNull();

  let fetched = false;
  const noFetch = (async () => { fetched = true; return new Response("", { status: 200 }); }) as unknown as typeof fetch;
  expect(await register(noFetch, { authorization_endpoint: "https://auth.example.com/a", token_endpoint: "https://auth.example.com/t", registration_endpoint: "https://127.0.0.1/register" }, "https://hub/cb")).toBeNull();
  const state: OAuthState = { meta: { authorization_endpoint: "https://auth.example.com/a", token_endpoint: "https://127.0.0.1/t" }, client: { client_id: "c" }, resource: "https://mcp.example.com" };
  expect(await tokenRequest(noFetch, state, { grant_type: "authorization_code", code: "x" })).toBeNull();
  expect(fetched).toBe(false);
});

test("DPoP: GET proofs are replayed in memory only, while mutating POST proofs persist in dpop_jti", async () => {
  const t = makeHub();
  const owner = await login(t.hub);
  const k = await newKey();
  const join = await call(t.hub, owner, "/api/host/join", "POST", { body: { host: "laptop", jwk: k.jwk } });
  const tok = join.body.token as string;
  // sign helper via direct Request so headers can carry the proof
  const signedFetch = async (hub: any, method: string, path: string, jti: string, body?: unknown) => {
    const headers: Record<string, string> = { authorization: `Bearer ${tok}`, dpop: await proof(k, { method, url: `https://hub${path}`, token: tok, jti }) };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await hub.handle(new Request(`https://hub${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const count = () => t.db.query("SELECT COUNT(*) AS n FROM dpop_jti").get() as { n: number };

  const jti = "get-proof-1";
  expect((await signedFetch(t.hub, "GET", "/api/status", jti)).status).toBe(200);
  expect(count().n).toBe(0); // read-only GET never writes SQLite
  expect((await signedFetch(t.hub, "GET", "/api/status", jti)).body.code).toBe("dpop_replay"); // same Hub replays in memory

  const postJti = "post-proof-1";
  expect((await signedFetch(t.hub, "POST", "/api/events", postJti, { from: "h", kind: "notice", text: "x" })).status).toBe(200);
  expect(count().n).toBe(1); // mutating request persisted the jti
  expect((await signedFetch(t.hub, "POST", "/api/events", postJti, { from: "h", kind: "notice", text: "x" })).body.code).toBe("dpop_replay");

  // a brand-new Hub shares the SQLite store: POST replay survives, GET proof was never persisted
  const fresh = makeHub({}, t.db);
  expect((await signedFetch(fresh.hub, "POST", "/api/events", postJti, { from: "h", kind: "notice", text: "x" })).body.code).toBe("dpop_replay");
  expect((await signedFetch(fresh.hub, "GET", "/api/status", jti)).status).toBe(200);
});

test("OWNER_REPO_RE rejects traversal and unsafe repo segments in the util, PR routes and tools", async () => {
  expect(OWNER_REPO_RE.test("jinzhongjia/noop")).toBe(true);
  expect(validRepo("jinzhongjia/noop")).toBe(true);
  expect(validRepo("a/b.c-d_e")).toBe(true);
  for (const bad of ["../etc/passwd", "owner/..", "owner/.", "-owner/repo", "owner/-repo", "owner/repo/sub", "owner/repo space", "", "a".repeat(40) + "/x"]) {
    expect(validRepo(bad)).toBe(false);
  }
  expect(parseGithubRef("#7", "../x")).toBeNull();
  expect(parseGithubRef("owner/-repo#1")).toBeNull();
  expect(parseGithubRef("owner/repo#12")).toEqual({ repo: "owner/repo", number: 12 });

  const { hub } = makeHub();
  const owner = await login(hub);
  for (const repo of ["../x", "owner/-repo", "owner/.."]) {
    const r = await call(hub, owner, "/api/prs/merge", "POST", { body: { repo, number: 1, headSha: "abcdef1" } });
    expect([repo, r.status]).toEqual([repo, 400]);
    const t = await call(hub, owner, "/api/prs/title", "POST", { body: { repo, number: 1, title: "t" } });
    expect([repo, t.status]).toEqual([repo, 400]);
  }
});

test("oauth refresh enforces 30d TTL and owner allow-list before deleting the old session; authorize send checks Origin/CSRF", async () => {
  const { hub } = makeHub();
  const raw = await login(hub);
  const sessId = await sha256(raw);
  hub.sql.exec("INSERT INTO oauth_clients (id, json, created) VALUES (?, ?, ?)", "c1",
    JSON.stringify({ client_id: "c1", client_name: "t", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }), Date.now());
  const putRefresh = async (created: number) => hub.sql.exec("INSERT OR REPLACE INTO oauth_refresh (hash, client_id, email, session, created) VALUES (?, ?, ?, ?, ?)",
    await sha256("rt"), "c1", "owner@example.com", sessId, created);
  const refresh = async () => {
    const res = await hub.handle(new Request("https://hub/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt", client_id: "c1" }) }));
    return { status: res.status, body: await res.json() as any };
  };
  const sessions = () => hub.sql.exec("SELECT COUNT(*) AS n FROM sessions WHERE id = ?", sessId).toArray()[0].n;
  await putRefresh(Date.now() - 31 * 86_400_000);
  let r = await refresh();
  expect([r.status, r.body.error]).toEqual([400, "invalid_grant"]);
  expect(sessions()).toBe(1); // expired refresh must not delete the old session
  hub.env.HUB_OWNER_EMAIL = "other@example.com";
  await putRefresh(Date.now());
  r = await refresh();
  expect([r.status, r.body.error]).toEqual([400, "invalid_grant"]);
  expect(sessions()).toBe(1); // owner removed: old session stays, 400 invalid_grant
  hub.env.HUB_OWNER_EMAIL = "owner@example.com";
  await putRefresh(Date.now());
  r = await refresh();
  expect(r.status).toBe(200);
  expect(r.body.refresh_token).toBeString();
  expect(sessions()).toBe(0); // valid refresh rotated and replaced the old access session
  expect(hub.sql.exec("SELECT COUNT(*) AS n FROM sessions").toArray()[0].n).toBe(1);

  const q = new URLSearchParams({ response_type: "code", client_id: "c1", redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s" });
  const bad = await hub.handle(new Request(`https://hub/oauth/authorize?${q}`, { method: "POST", body: new URLSearchParams({ step: "send", email: "owner@example.com" }) }));
  expect(bad.status).toBe(403);
});

test("malformed JSON bodies return 400 instead of crashing route handlers", async () => {
  const { hub } = makeHub();
  const owner = await login(hub);
  const bad = await hub.handle(new Request("https://hub/api/messages", { method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" }, body: "{" }));
  expect(bad.status).toBe(400);
  const settings = await hub.handle(new Request("https://hub/api/settings", { method: "PUT", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" }, body: "{" }));
  expect(settings.status).toBe(400);
  const imp = await call(hub, "root-token", "/api/host/import", "POST", { body: { table: "events", rows: {} } });
  expect(imp.status).toBe(400);
});
