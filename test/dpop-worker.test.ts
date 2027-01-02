// DPoP-bound machine tokens, the step-up for root operations, and SECRETS_KEK sealing (cloud/src/dpop.ts, machines.ts, secrets.ts, index.ts).
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { b64u, cleanJwk, JtiCache, thumbprint, verifyProof } from "../cloud/src/dpop";
import { isLegacySealed, seal, unseal } from "../cloud/src/secrets";
import { b32decode, hotp, stepAt } from "../cloud/src/totp";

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

// ---- helpers
const enc = new TextEncoder();
type Key = { priv: CryptoKey; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string }; jkt: string };
async function newKey(): Promise<Key> {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const j = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as any;
  const jwk = { kty: "EC" as const, crv: "P-256" as const, x: j.x, y: j.y };
  return { priv: kp.privateKey, jwk, jkt: (await thumbprint(jwk))! };
}
const sha = async (s: string) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function proof(k: Key, o: { method: string; url: string; token: string; iat?: number; jti?: string; ath?: string; htu?: string; typ?: string; alg?: string }) {
  const u = new URL(o.url);
  const head = b64u(enc.encode(JSON.stringify({ typ: o.typ ?? "dpop+jwt", alg: o.alg ?? "ES256", jwk: k.jwk })));
  const body = b64u(enc.encode(JSON.stringify({ htm: o.method, htu: o.htu ?? u.origin + u.pathname, iat: o.iat ?? Math.floor(Date.now() / 1000), jti: o.jti ?? crypto.randomUUID(), ath: o.ath ?? await sha(o.token) })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.priv, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64u(sig)}`;
}

function makeHub(env: Record<string, unknown> = {}) {
  const db = new Database(":memory:");
  const cursor = (rows: unknown[]) => Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 });
  const sql = {
    exec: (q: string, ...args: unknown[]) => {
      if (!args.length && /;\s*\S/.test(q)) { db.exec(q); return cursor([]); }
      return cursor(db.query(q).all(...(args as never[])));
    },
    get databaseSize() { return 0; },
  };
  const ctx = { storage: { sql, transactionSync: (f: () => void) => f() }, setWebSocketAutoResponse: () => {}, getWebSockets: () => [], acceptWebSocket: () => {}, waitUntil: () => {} };
  const hub = new Hub(ctx as never, { HUB_TOKEN: "root-token", HUB_OWNER_EMAIL: "owner@example.com", ...env } as never);
  const raw = async (token: string, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const r = await hub.fetch(new Request(`https://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  /** a request from a machine holding `k`, with a fresh proof */
  const signed = async (k: Key, token: string, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}, over: Parameters<typeof proof>[1] extends infer T ? Partial<T> : never = {}) =>
    raw(token, path, method, body, { dpop: await proof(k, { method, url: `https://hub${path}`, token, ...over }), ...headers });
  const login = () => hub.newSession("owner@example.com", "browser") as Promise<string>;
  /** a machine token, bound to `k` when given */
  const join = async (k?: Key, host = "laptop") => (await raw(await login(), "/api/host/join", "POST", { host, ...(k ? { jwk: k.jwk } : {}) })).body.token as string;
  return { hub, db, raw, signed, login, join };
}

// ---- proof verification (pure)
test("a valid proof verifies; thumbprint follows RFC 7638", async () => {
  const k = await newKey();
  const p = await verifyProof(await proof(k, { method: "GET", url: "https://hub/api/status", token: "m_x" }), { method: "GET", htu: "https://hub/api/status", token: "m_x" });
  expect(p.jkt).toBe(k.jkt);
  expect(await sha(JSON.stringify({ crv: "P-256", kty: "EC", x: k.jwk.x, y: k.jwk.y }))).toBe(k.jkt);
  expect(cleanJwk({ ...k.jwk, d: "secret" })).toBeNull(); // a private key is refused
  expect(cleanJwk({ ...k.jwk, crv: "P-384" })).toBeNull();
  expect(await thumbprint({ kty: "EC", crv: "P-256", x: "A".repeat(43), y: "A".repeat(43) })).toBeNull(); // not on the curve
});

test("proofs fail on wrong method, URL, token, time, type, algorithm and a tampered signature", async () => {
  const k = await newKey(), e = { method: "GET", htu: "https://hub/api/status", token: "m_x" };
  const mk = (o: object = {}) => proof(k, { method: "GET", url: "https://hub/api/status", token: "m_x", ...o });
  const code = async (s: Promise<string>, e2 = e) => verifyProof(await s, e2).then(() => "ok", (x) => x.code);
  expect(await code(mk(), { ...e, method: "POST" })).toBe("dpop_htm");
  expect(await code(mk({ htu: "https://hub/api/other" }))).toBe("dpop_htu");
  expect(await code(mk(), { ...e, htu: "https://hub/api/status/x" })).toBe("dpop_htu");
  expect(await code(mk({ ath: await sha("m_other") }))).toBe("dpop_ath");
  expect(await code(mk({ iat: Math.floor(Date.now() / 1000) - 120 }))).toBe("dpop_iat");
  expect(await code(mk({ iat: Math.floor(Date.now() / 1000) + 120 }))).toBe("dpop_iat");
  expect(await code(mk({ iat: Math.floor(Date.now() / 1000) - 50 }))).toBe("ok");
  expect(await code(mk({ typ: "JWT" }))).toBe("dpop_malformed");
  expect(await code(mk({ alg: "RS256" }))).toBe("dpop_alg");
  const good = await mk(), [h, b, s] = good.split(".");
  const sigBytes = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  sigBytes[0] ^= 0xff; // always changes the signature
  expect(await code(Promise.resolve(`${h}.${b}.${b64u(sigBytes)}`))).toBe("dpop_signature");
  const forged = b64u(enc.encode(JSON.stringify({ ...JSON.parse(atob(b.replace(/-/g, "+").replace(/_/g, "/"))), jti: "forged" })));
  expect(await code(Promise.resolve(`${h}.${forged}.${s}`))).toBe("dpop_signature"); // payload changed after signing
  expect(await code(Promise.resolve("a.b.c"))).toBe("dpop_malformed");
  expect(await verifyProof(undefined, e).catch((x) => x.code)).toBe("dpop_missing");
});

test("JtiCache refuses a repeat inside the window and forgets after it", () => {
  const c = new JtiCache(1000);
  expect(c.take("k", "a", 0)).toBe(true);
  expect(c.take("k", "a", 500)).toBe(false);
  expect(c.take("k2", "a", 500)).toBe(true); // scoped by key
  expect(c.take("k", "a", 1501)).toBe(true);
});

test("JtiCache keeps live ids when full and refuses instead of clearing", () => {
  const c = new JtiCache(1000, 2);
  expect(c.take("k", "a", 0)).toBe(true);
  expect(c.take("k", "b", 1)).toBe(true);
  expect(c.take("k", "c", 2)).toBe(false); // full of live ids
  expect(c.take("k", "a", 3)).toBe(false); // the replay is still caught
  expect(c.take("k", "c", 1002)).toBe(true); // a's slot expired
});

test("JtiCache with a store survives a new instance (eviction)", () => {
  const rows = new Map<string, number>();
  const db = { has: (id: string, since: number) => rows.has(id) && rows.get(id)! > since, put: (id: string, at: number) => void rows.set(id, at), purge: (b: number) => { for (const [k, v] of rows) if (v <= b) rows.delete(k); } };
  expect(new JtiCache(1000, 10, db).take("k", "a", 0)).toBe(true);
  expect(new JtiCache(1000, 10, db).take("k", "a", 500)).toBe(false);
});

// ---- Worker: bound tokens
test("join with a jwk binds the token; a bad jwk is refused; no jwk leaves it unbound", async () => {
  const t = makeHub(), k = await newKey();
  const tok = await t.join(k);
  expect(t.db.query("SELECT jkt FROM machine_tokens").all()).toEqual([{ jkt: k.jkt }]);
  const s = await t.login();
  expect((await t.raw(s, "/api/host/join", "POST", { host: "x", jwk: { ...k.jwk, d: "oops" } })).status).toBe(400);
  expect((await t.raw(s, "/api/host/join", "POST", { host: "x", jwk: { kty: "RSA" } })).status).toBe(400);
  const plain = await t.join();
  expect(t.db.query("SELECT COUNT(*) AS n FROM machine_tokens WHERE jkt IS NULL").get()).toEqual({ n: 1 });
  expect(tok).not.toBe(plain);
});

test("a bound token needs a valid proof: accepts, rejects replay, wrong key, wrong htu/htm/ath, skew, missing", async () => {
  const t = makeHub(), k = await newKey(), other = await newKey();
  const tok = await t.join(k);
  expect((await t.signed(k, tok, "/api/status")).status).toBe(200);
  // missing
  const miss = await t.raw(tok, "/api/status");
  expect(miss.status).toBe(401);
  expect(miss.body.code).toBe("dpop_missing");
  expect(miss.body.error).toContain("DPoP");
  // replay: the very same proof twice
  const p = await proof(k, { method: "GET", url: "https://hub/api/status", token: tok });
  expect((await t.raw(tok, "/api/status", "GET", undefined, { dpop: p })).status).toBe(200);
  const again = await t.raw(tok, "/api/status", "GET", undefined, { dpop: p });
  expect([again.status, again.body.code]).toEqual([401, "dpop_replay"]);
  // a different key signs a perfectly valid proof
  expect((await t.signed(other, tok, "/api/status")).body.code).toBe("dpop_key");
  // proof made for another URL / method / token
  expect((await t.signed(k, tok, "/api/status", "GET", undefined, {}, { htu: "https://hub/api/feed" })).body.code).toBe("dpop_htu");
  expect((await t.signed(k, tok, "/api/status", "GET", undefined, {}, { method: "POST" })).body.code).toBe("dpop_htm");
  expect((await t.signed(k, tok, "/api/status", "GET", undefined, {}, { ath: await sha("m_" + "0".repeat(64)) })).body.code).toBe("dpop_ath");
  // clock
  const old = await t.signed(k, tok, "/api/status", "GET", undefined, {}, { iat: Math.floor(Date.now() / 1000) - 300 });
  expect([old.status, old.body.code]).toEqual([401, "dpop_iat"]);
  expect(old.body.error).toMatch(/clock|时钟/);
  expect((await t.signed(k, tok, "/api/status", "GET", undefined, {}, { iat: Math.floor(Date.now() / 1000) + 300 })).body.code).toBe("dpop_iat");
  // the query string is not part of htu
  expect((await t.signed(k, tok, "/api/files/changes?since=0")).status).toBe(200);
  // a proof for GET /a cannot be spent on POST
  expect((await t.signed(k, tok, "/api/events", "POST", {}, {}, { method: "GET" })).body.code).toBe("dpop_htm");
});

test("a failed proof does not keep the minting login alive (the token without its key is inert)", async () => {
  const t = makeHub(), k = await newKey();
  const tok = await t.join(k);
  t.db.run("UPDATE machine_tokens SET last_seen = ?", [Date.now() - 2 * 3600_000]);
  t.db.run("UPDATE sessions SET last_seen = ?", [Date.now() - 20 * 86_400_000]);
  expect((await t.raw(tok, "/api/status")).status).toBe(401);
  expect(t.db.query("SELECT COUNT(*) AS n FROM sessions WHERE last_seen > ?").get(Date.now() - 60_000)).toEqual({ n: 0 });
  expect((await t.signed(k, tok, "/api/status")).status).toBe(200);
  expect(t.db.query("SELECT COUNT(*) AS n FROM sessions WHERE last_seen > ?").get(Date.now() - 60_000)).toEqual({ n: 1 });
});

test("HUB_DPOP=off skips proofs for bound tokens; warn/require demand them", async () => {
  const k = await newKey();
  for (const [mode, want] of [["off", 200], ["warn", 401], ["require", 401], [undefined, 401]] as const) {
    const t = makeHub({ HUB_DPOP: mode }), tok = await t.join(k);
    expect([mode, (await t.raw(tok, "/api/status")).status]).toEqual([mode, want]);
  }
});

test("unbound tokens: pass under off/warn (warn counts), refused under require; root and sessions unaffected", async () => {
  for (const mode of ["off", "warn", "require"] as const) {
    const t = makeHub({ HUB_DPOP: mode }), tok = await t.join(), s = await t.login();
    const r = await t.raw(tok, "/api/status");
    expect([mode, r.status]).toEqual([mode, mode === "require" ? 401 : 200]);
    if (mode === "require") { expect(r.body.code).toBe("dpop_unbound"); expect(r.body.error).toContain("noop init"); }
    expect((await t.raw("root-token", "/api/status")).status).toBe(200);
    expect((await t.raw(s, "/api/status")).status).toBe(200);
    const st = (await t.raw("root-token", "/api/host/2fa")).body;
    expect(st.dpop.mode).toBe(mode);
    expect(st.dpop).toMatchObject({ bound: 0, unbound: 1 });
    expect(st.dpop.warnings).toBe(mode === "warn" ? 1 : 0);
  }
});

test("2fa status counts bound and unbound tokens", async () => {
  const t = makeHub(), k = await newKey();
  await t.join(k); await t.join(k); await t.join();
  expect((await t.raw("root-token", "/api/host/2fa")).body.dpop).toMatchObject({ mode: "warn", bound: 2, unbound: 1 });
});

test("2fa status reports live owner allow-list and mail readiness without leaking SMTP secrets", async () => {
  const none = makeHub({ HUB_OWNER_EMAIL: "" });
  const rNone = (await none.raw("root-token", "/api/host/2fa")).body;
  expect(rNone.owners).toEqual([]);
  expect(rNone.mail).toBe(false);

  const normalized = makeHub({ HUB_OWNER_EMAIL: " Owner@Example.com , second@example.com " });
  const rNorm = (await normalized.raw("root-token", "/api/host/2fa")).body;
  expect(rNorm.owners).toEqual(["owner@example.com", "second@example.com"]);
  expect(rNorm.mail).toBe(false);

  const smtp = makeHub({
    HUB_SMTP: JSON.stringify({ host: "smtp.secret.example", port: 465, secure: true, user: "u-secret", pass: "p-secret", from: "noop@example.com" }),
  });
  const rSmtp = (await smtp.raw("root-token", "/api/host/2fa")).body;
  expect(rSmtp.owners).toEqual(["owner@example.com"]);
  expect(rSmtp.mail).toBe(true);
  const rawSmtp = JSON.stringify(rSmtp);
  expect(rawSmtp).not.toContain("smtp.secret.example");
  expect(rawSmtp).not.toContain("u-secret");
  expect(rawSmtp).not.toContain("p-secret");

  const cf = makeHub({ EMAIL: { send: async () => {} }, HUB_MAIL_FROM: "noop@mail.example.com" });
  const rCf = (await cf.raw("root-token", "/api/host/2fa")).body;
  expect(rCf.mail).toBe(true);
  expect(JSON.stringify(rCf)).not.toContain("noop@mail.example.com");
});

test("WebSocket upgrades are checked at the handshake with htm GET", async () => {
  const t = makeHub(), k = await newKey(), tok = await t.join(k);
  for (const path of ["/api/host/stream", "/api/term/host"]) {
    const noproof = await t.raw(tok, path, "GET", undefined, { upgrade: "websocket", "x-noop-host": "h1" });
    expect([path, noproof.status, noproof.body.code]).toEqual([path, 401, "dpop_missing"]);
    // ?token= works too; a valid proof gets past auth (here to "websocket expected": bun has no WebSocketPair)
    const q = `${path}?token=${tok}`;
    const ok = await t.raw("", q, "GET", undefined, { authorization: "", dpop: await proof(k, { method: "GET", url: `https://hub${path}`, token: tok }), "x-noop-host": "h1" });
    expect([path, ok.status]).toEqual([path, 426]);
    const wrong = await t.raw("", q, "GET", undefined, { authorization: "", dpop: await proof(k, { method: "POST", url: `https://hub${path}`, token: tok }) });
    expect(wrong.body.code).toBe("dpop_htm");
  }
});

// ---- step-up
const SECRET = "JBSWY3DPEHPK3PXP";
const codeAt = async (step: number) => hotp(b32decode(SECRET), step);
async function boundHub(env: Record<string, unknown> = {}) {
  const t = makeHub(env), k = await newKey(), tok = await t.join(k);
  return { ...t, k, tok, up: (path: string, method = "GET", body?: unknown, totp?: string) => t.signed(k, tok, path, method, body, totp ? { "x-noop-totp": totp } : {}) };
}

test("step-up: a bound token with a fresh 2FA code may do the root operations; root still can", async () => {
  const t = await boundHub();
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  const n = stepAt();
  expect((await t.up("/api/host/export")).status).toBe(403); // no code
  expect((await t.up("/api/host/export")).body.code).toBe("totp_required");
  const bad = await t.up("/api/host/export", "GET", undefined, "000000");
  expect([bad.status, bad.body.code]).toEqual([403, "totp"]);
  expect((await t.up("/api/host/export", "GET", undefined, await codeAt(n - 1))).status).toBe(200);
  // the same code again (replay) is refused, on any step-up route
  const replay = await t.up("/api/host/revoke-sessions", "POST", {}, await codeAt(n - 1));
  expect([replay.status, replay.body.code]).toEqual([403, "totp"]);
  // a later code is fine for another operation
  expect((await t.up("/api/host/2fa/setup", "POST", {}, await codeAt(n))).status).toBe(200);
  expect((await t.raw("root-token", "/api/host/export")).status).toBe(200);
  expect(t.hub.totp().last).toBe(n);
});

test("step-up: export/import page on one code for a short while; other operations need a code each", async () => {
  const t = await boundHub();
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  const n = stepAt();
  expect((await t.up("/api/host/export", "GET", undefined, await codeAt(n - 1))).status).toBe(200);
  expect((await t.up("/api/host/export?table=files")).status).toBe(200); // same token, within the grant
  expect((await t.up("/api/host/import", "POST", { table: "kv", rows: [] })).status).toBe(403); // import is its own operation
  expect((await t.up("/api/host/rekey", "POST", {})).status).toBe(403);
});

test("step-up: not before 2FA is bound, not with an unbound token (unless HUB_DPOP=off), not for sessions or wrong codes", async () => {
  const t = await boundHub();
  const n = stepAt();
  const first = await t.up("/api/host/2fa/setup", "POST", {}, await codeAt(n));
  expect([first.status, first.body.code]).toEqual([403, "totp_required"]); // first binding stays root-only
  expect((await t.raw("root-token", "/api/host/2fa/setup", "POST", {})).status).toBe(200);
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  // unbound token under warn
  const plain = await t.join();
  const r = await t.raw(plain, "/api/host/export", "GET", undefined, { "x-noop-totp": await codeAt(n) });
  expect([r.status, r.body.code]).toEqual([403, "dpop_unbound"]);
  // the owner's own session is never a step-up
  expect((await t.raw(await t.login(), "/api/host/export", "GET", undefined, { "x-noop-totp": await codeAt(n) })).status).toBe(403);
  // under off, an unbound token may step up
  const off = makeHub({ HUB_DPOP: "off" }), tok = await off.join();
  off.hub.set("totp", { secret: SECRET, bound: Date.now() });
  expect((await off.raw(tok, "/api/host/export", "GET", undefined, { "x-noop-totp": await codeAt(n) })).status).toBe(200);
});

test("step-up failures lock that token out after 10 an hour, and never touch the sign-in counter", async () => {
  const t = await boundHub(), other = await t.join(t.k);
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  for (let i = 0; i < 10; i++) expect((await t.up("/api/host/export", "GET", undefined, "000000")).body.code).toBe("totp");
  const locked = await t.up("/api/host/export", "GET", undefined, await codeAt(stepAt()));
  expect([locked.status, locked.body.code]).toEqual([429, "locked"]);
  expect(t.hub.get("auth_fails")).toBeFalsy(); // owners' logins are not affected
  // another token is not locked, and an hour later this one is free again
  expect((await t.signed(t.k, other, "/api/host/export", "GET", undefined, { "x-noop-totp": await codeAt(stepAt()) })).status).toBe(200);
  const fails = t.hub.get("step_fails"); for (const v of Object.values(fails) as any[]) v.at -= 3601_000; t.hub.set("step_fails", fails);
  expect((await t.up("/api/host/export", "GET", undefined, "000000")).body.code).toBe("totp");
});

test("step-up cannot export or import credential tables; root can", async () => {
  const t = await boundHub();
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  const n = stepAt();
  expect((await t.up("/api/host/export", "GET", undefined, await codeAt(n - 1))).status).toBe(200);
  const names = Object.keys((await t.up("/api/host/export")).body.tables);
  for (const x of ["kv", "sessions", "machine_tokens", "secrets", "mcp_oauth", "oauth_refresh", "oauth_codes", "auth_codes"]) expect(names).not.toContain(x);
  expect(names).toContain("events");
  for (const x of ["kv", "sessions", "machine_tokens", "secrets", "mcp_oauth", "oauth_clients"]) {
    const r = await t.up(`/api/host/export?table=${x}`);
    expect([x, r.status, r.body.code]).toEqual([x, 403, "root_only_table"]);
  }
  // an import grant first (a different, unused code), so the refusals below come from the table restriction, not from a missing code
  expect((await t.up("/api/host/import", "POST", { table: "events", rows: [] }, await codeAt(n))).status).toBe(200);
  for (const x of ["kv", "sessions", "machine_tokens", "secrets", "mcp_oauth", "oauth_clients"]) {
    const i = await t.up("/api/host/import", "POST", { table: x, rows: [{ k: "totp", v: "{}" }] });
    expect([x, i.status, i.body.code]).toEqual([x, 403, "root_only_table"]);
  }
  // column names go into SQL: a key that is not one of the table's columns is refused, nothing is copied
  const inj = await t.up("/api/host/import", "POST", { table: "events", rows: [{ [`seq", "json") SELECT 9001, (SELECT v FROM kv WHERE k='totp') --`]: 1 }] });
  expect([inj.status, inj.body.code]).toEqual([400, "bad_column"]);
  expect((await t.up("/api/host/import", "POST", { table: "events", rows: [{ nope: 1 }] })).status).toBe(400);
  expect(t.hub.totp().secret).toBe(SECRET); // untouched
  expect((await t.up("/api/host/export?table=files")).status).toBe(200);
  expect((await t.raw("root-token", "/api/host/export?table=kv")).status).toBe(200);
  expect((await t.raw("root-token", "/api/host/export")).body.tables.kv).toBeDefined();
  expect((await t.raw("root-token", "/api/host/import", "POST", { table: "kv", rows: [{ k: "zz", v: "1" }] })).status).toBe(200);
});

test("step-up grants slide with use and expired ones are pruned", async () => {
  const t = await boundHub();
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  expect((await t.up("/api/host/import", "POST", { table: "events", rows: [], reset: true }, await codeAt(stepAt() - 1))).status).toBe(200);
  const key = [...t.hub.stepGrants.keys()].find((k: string) => k.startsWith("import:"))!;
  t.hub.stepGrants.set(key, Date.now() + 2000); // nearly out
  t.hub.stepGrants.set("export:stale", Date.now() - 1);
  expect((await t.up("/api/host/import", "POST", { table: "events", rows: [] })).status).toBe(200); // a page, no new code
  expect(t.hub.stepGrants.get(key)).toBeGreaterThan(Date.now() + 80_000); // pushed out again
  expect(t.hub.stepGrants.has("export:stale")).toBe(false);
  t.hub.stepGrants.set(key, Date.now() - 1); // 90 s of silence
  expect((await t.up("/api/host/import", "POST", { table: "events", rows: [] })).status).toBe(403);
});

test("a machine token without DPoP never reaches the step-up", async () => {
  const t = await boundHub();
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  const r = await t.raw(t.tok, "/api/host/export", "GET", undefined, { "x-noop-totp": await codeAt(stepAt()) });
  expect([r.status, r.body.code]).toEqual([401, "dpop_missing"]);
});

// ---- SECRETS_KEK
test("seal/unseal: legacy and k2 formats, mixed", async () => {
  const legacy = await seal("tok", "A", "v1");
  expect(isLegacySealed(legacy)).toBe(true);
  const k2 = await seal({ token: "tok", kek: "kek" }, "A", "v2");
  expect(k2.startsWith("k2.")).toBe(true);
  expect(k2).not.toContain("v2");
  const keys = { token: "tok", kek: "kek" };
  expect(await unseal(keys, "A", legacy)).toBe("v1"); // legacy opens with the token even when a KEK is set
  expect(await unseal(keys, "A", k2)).toBe("v2");
  expect(await unseal({ token: "other-token", kek: "kek" }, "A", k2)).toBe("v2"); // k2 survives a HUB_TOKEN rotation
  expect(await unseal({ token: "other-token", kek: "kek" }, "A", legacy)).toBeNull();
  expect(await unseal({ token: "tok" }, "A", k2)).toBeNull(); // no KEK, no k2
  expect(await unseal({ token: "tok", kek: "wrong" }, "A", k2)).toBeNull();
  expect(await unseal(keys, "B", k2)).toBeNull(); // name is bound
  expect(await unseal("tok", "A", legacy)).toBe("v1"); // string form, as src/secrets.ts calls it
  expect(isLegacySealed(await seal({ token: "tok" }, "A", "x"))).toBe(true); // no KEK: legacy as before
});

test("secrets routes: legacy values re-seal on read when a KEK is set; rekey moves the rest and reports remaining", async () => {
  const t = makeHub();
  const owner = await t.login();
  await t.raw(owner, "/api/secrets", "PUT", { name: "GITHUB_TOKEN", value: "ghp_1" });
  await t.raw(owner, "/api/secrets", "PUT", { name: "OTHER", value: "o1" });
  const sealedOf = (n: string) => (t.db.query("SELECT sealed FROM secrets WHERE name = ?").get(n) as any).sealed as string;
  expect(isLegacySealed(sealedOf("GITHUB_TOKEN"))).toBe(true);
  t.db.run("INSERT INTO mcp_oauth (name, sealed, updated) VALUES ('linear', ?, 'x')", [await seal("root-token", "mcp-oauth:linear", JSON.stringify({ tokens: { access_token: "a" } }))]);

  t.hub.env.SECRETS_KEK = "kek-1"; // the deployment turns the KEK on
  expect((await t.raw("root-token", "/api/secrets/values")).body.values.GITHUB_TOKEN).toBe("ghp_1");
  expect(isLegacySealed(sealedOf("GITHUB_TOKEN"))).toBe(false); // re-sealed on read
  expect(isLegacySealed(sealedOf("OTHER"))).toBe(false); // every value read is re-sealed
  t.db.run("INSERT INTO secrets (name, sealed, updated) VALUES ('LATE', ?, 'x')", [await seal("root-token", "LATE", "l1")]); // one nobody read yet
  t.db.run("INSERT INTO mcp_oauth (name, sealed, updated) VALUES ('notion', ?, 'x')", [await seal("root-token", "mcp-oauth:notion", "{}")]);
  // new writes use the KEK
  await t.raw(owner, "/api/secrets", "PUT", { name: "NEW", value: "n1" });
  expect(isLegacySealed(sealedOf("NEW"))).toBe(false);

  // owners cannot rekey; a plain machine token cannot either; root can
  const m = await t.join();
  expect((await t.raw(owner, "/api/host/rekey", "POST", {})).status).toBe(403);
  expect((await t.raw(m, "/api/host/rekey", "POST", {})).status).toBe(403);
  const r = await t.raw("root-token", "/api/host/rekey", "POST", {});
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ secrets: 1, mcp_oauth: 1, remaining: 0 });
  expect(JSON.stringify(r.body)).not.toContain("l1");
  expect((t.db.query("SELECT updated FROM secrets WHERE name = 'LATE'").get() as any).updated).toBe("x");
  expect((await t.raw("root-token", "/api/host/rekey", "POST", {})).body).toEqual({ secrets: 0, mcp_oauth: 0, remaining: 0 });

  // after HUB_TOKEN rotates, everything still opens
  t.hub.env.HUB_TOKEN = "root-token-2";
  const v = (await t.raw("root-token-2", "/api/secrets/values")).body.values;
  expect(v).toMatchObject({ GITHUB_TOKEN: "ghp_1", OTHER: "o1", NEW: "n1", LATE: "l1" });
  expect(v.MCP_OAUTH_LINEAR ?? v[Object.keys(v).find((k) => /LINEAR/.test(k)) ?? ""]).toBe("a");
});

test("rekey without a KEK says so, and a value that no longer opens stays in remaining", async () => {
  const t = makeHub();
  expect((await t.raw("root-token", "/api/host/rekey", "POST", {})).body.code).toBe("kek_missing");
  t.hub.env.SECRETS_KEK = "kek";
  t.db.run("INSERT INTO secrets (name, sealed, updated) VALUES ('LOST', ?, 'x')", [await seal("old-hub-token", "LOST", "gone")]);
  expect((await t.raw("root-token", "/api/host/rekey", "POST", {})).body).toEqual({ secrets: 0, mcp_oauth: 0, remaining: 1 });
});

test("rekey counts k2 values: readable ones add nothing, ones sealed under another KEK count as remaining", async () => {
  const t = makeHub();
  t.hub.env.SECRETS_KEK = "kek";
  t.db.run("INSERT INTO secrets (name, sealed, updated) VALUES ('OK', ?, 'x')", [await seal({ token: "root-token", kek: "kek" }, "OK", "v")]);
  expect((await t.raw("root-token", "/api/host/rekey", "POST", {})).body).toEqual({ secrets: 0, mcp_oauth: 0, remaining: 0 });
  t.hub.env.SECRETS_KEK = "other-kek";
  expect((await t.raw("root-token", "/api/host/rekey", "POST", {})).body).toEqual({ secrets: 0, mcp_oauth: 0, remaining: 1 });
});

test("rekey by step-up", async () => {
  const t = await boundHub({ SECRETS_KEK: "kek" });
  t.hub.set("totp", { secret: SECRET, bound: Date.now() });
  expect((await t.up("/api/host/rekey", "POST", {})).status).toBe(403);
  expect((await t.up("/api/host/rekey", "POST", {}, await codeAt(stepAt()))).status).toBe(200);
});
