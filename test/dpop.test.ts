import { expect, test } from "bun:test";
await import("../src/core"); // sets the sync home (the key file sits next to noop.toml there)
import { statSync, existsSync, readdirSync, unlinkSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { FileKeyStore, b64u, createKey, dpopProof, htuOf, keyFilePath, loadKey, thumbprint, toKey, generateJwk } from "../src/dpop";
import { rootAuth, stepUpSource, hubFetch, hubWsHeaders, tokenState, dpopRefusal } from "../src/hub";

const dec = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

test("a proof verifies with WebCrypto and carries the claimed fields", async () => {
  const key = toKey(generateJwk());
  const jwt = dpopProof(key, "post", "https://hub.example.com/api/x?secret=1#f", "tok123", 1_700_000_000_500);
  const [h, p, s] = jwt.split(".");
  expect(dec(h)).toEqual({ typ: "dpop+jwt", alg: "ES256", jwk: key.pub });
  const claims = dec(p);
  expect(claims.htm).toBe("POST");
  expect(claims.htu).toBe("https://hub.example.com/api/x");
  expect(claims.iat).toBe(1_700_000_000);
  expect(Buffer.from(claims.jti, "base64url").length).toBeGreaterThanOrEqual(16);
  expect(claims.ath).toBe(b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tok123")))));
  const pub = await crypto.subtle.importKey("jwk", key.pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sig = Buffer.from(s, "base64url");
  expect(sig.length).toBe(64);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, new TextEncoder().encode(`${h}.${p}`))).toBe(true);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, new TextEncoder().encode(`${h}.${p}x`))).toBe(false);
  expect(dpopProof(key, "GET", "https://hub.example.com/a", "t")).not.toBe(dpopProof(key, "GET", "https://hub.example.com/a", "t")); // fresh jti
});

test("thumbprint is the RFC 7638 canonical-JSON sha256 (vector)", () => {
  const j = { kty: "EC", crv: "P-256", x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0" };
  const expected = b64u(new Bun.CryptoHasher("sha256").update(`{"crv":"P-256","kty":"EC","x":"${j.x}","y":"${j.y}"}`).digest());
  expect(thumbprint(j)).toBe(expected);
  expect(thumbprint(j)).toBe("oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U"); // computed independently with openssl dgst
});

test("htu: query/fragment stripped, ws/wss normalised to http/https", () => {
  expect(htuOf("wss://h.example.com/api/term/pipe?id=ab")).toBe("https://h.example.com/api/term/pipe");
  expect(htuOf("ws://localhost:8787/api/host/stream")).toBe("http://localhost:8787/api/host/stream");
  expect(htuOf("https://h.example.com/a/b?x=1#y")).toBe("https://h.example.com/a/b");
});

test("the key file is created exclusively with mode 0600 inside the test home", () => {
  const f = keyFilePath();
  expect(f.startsWith(process.env.NOOP_HOME!)).toBe(true);
  if (existsSync(f)) unlinkSync(f);
  const k = createKey();
  if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(loadKey()?.jkt).toBe(k.jkt);
  expect(createKey().jkt).toBe(k.jkt); // never overwrites a key: the one in place comes back
  expect(readdirSync(dirname(f)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  expect(new FileKeyStore().mode()).toBe(process.platform === "win32" ? null : 0o600);
});

test("hubFetch adds Bearer + DPoP for a bound token and none for a root one; htu has no query", async () => {
  const key = toKey(generateJwk());
  let seen: Request | undefined;
  const fetcher = (async (u: any, init: any) => { seen = new Request(u, init); return new Response("{}"); }) as any;
  const cfgBound = { cloud: { url: "https://h.example.com/" }, server: { token: "m_abc", jkt: key.jkt } };
  // the saved key is the one created above; use an explicit key for the check
  await hubFetch(cfgBound, "/api/host/inbox?after=3", { method: "PUT", headers: { "X-A": "1" } }, { key, fetcher });
  expect(seen!.url).toBe("https://h.example.com/api/host/inbox?after=3");
  expect(seen!.headers.get("authorization")).toBe("Bearer m_abc");
  expect(seen!.headers.get("x-a")).toBe("1");
  const claims = dec(seen!.headers.get("dpop")!.split(".")[1]);
  expect(claims.htm).toBe("PUT");
  expect(claims.htu).toBe("https://h.example.com/api/host/inbox");
  await hubFetch({ cloud: { url: "https://h.example.com" }, server: { token: "roottoken" } }, "/api/status", {}, { fetcher });
  expect(seen!.headers.get("authorization")).toBe("Bearer roottoken");
  expect(seen!.headers.get("dpop")).toBeNull();
  await hubFetch(cfgBound, "/x", {}, { key: null, totp: "123456", fetcher });
  expect(seen!.headers.get("x-noop-totp")).toBe("123456");
});

test("a bound token uses the saved key; ws headers sign GET for the http form", () => {
  const k = loadKey() ?? createKey();
  const cfg = { server: { token: "m_t", jkt: k.jkt } };
  expect(tokenState(cfg)).toBe("bound");
  const h = hubWsHeaders(cfg, "wss://h.example.com/api/term/pipe?id=1", { "x-noop-host": "m" });
  expect(h["x-noop-host"]).toBe("m");
  expect(h.authorization).toBe("Bearer m_t");
  expect(dec(h.dpop.split(".")[1])).toMatchObject({ htm: "GET", htu: "https://h.example.com/api/term/pipe" });
});

test("token states: unbound m_ token and wrong key need a new login; clock refusals name the clock", async () => {
  expect(tokenState({ server: { token: "m_old" } })).toBe("unbound");
  expect(tokenState({ server: { token: "m_old", jkt: "not-this-key" } })).toBe("unbound");
  expect(tokenState({ server: { token: "r".repeat(40) } })).toBe("root");
  expect(tokenState({})).toBe("none");
  const r = new Response(JSON.stringify({ error: "dpop_iat_out_of_range" }), { status: 401, headers: { date: new Date(Date.now() + 300_000).toUTCString() } });
  expect(await dpopRefusal(r)).toMatch(/clock/);
  expect(await dpopRefusal(new Response("{}", { status: 401 }))).toBeNull();
});

test("key save races: the loser gets the winner's key, nothing is overwritten, a corrupt file is an error", () => {
  const f = keyFilePath();
  if (existsSync(f)) unlinkSync(f);
  const st = new FileKeyStore();
  const a = generateJwk(), b = generateJwk();
  expect(st.save(a).d).toBe(a.d);
  expect(st.save(b).d).toBe(a.d); // EEXIST: reloaded the existing key
  expect(st.load()!.d).toBe(a.d);
  unlinkSync(f);
  writeFileSync(f, "{ half");
  expect(() => st.save(b)).toThrow(/not a usable device key/);
  expect(require("node:fs").readFileSync(f, "utf8")).toBe("{ half"); // left alone, not discarded
  unlinkSync(f);
});

test("step-up: --totp serves one request only; later requests need a new code", async () => {
  const k = loadKey() ?? createKey();
  const cfg = { server: { token: "m_t", jkt: k.jkt } };
  const answers = ["222222", "333333"]; const real = (globalThis as any).prompt; const tty = process.stdin.isTTY;
  (globalThis as any).prompt = () => answers.shift();
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    const next = stepUpSource(cfg, "111111", async () => true);
    expect((await next())?.totp).toBe("111111");
    expect((await next())?.totp).toBe("222222");
    expect((await next())?.totp).toBe("333333");
    // no terminal and no fresh code: refuses instead of reusing 111111
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const err = console.error; console.error = () => {};
    expect(await next()).toBeNull();
    console.error = err;
  } finally { (globalThis as any).prompt = real; Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true }); }
});

test("hub calls never follow redirects", async () => {
  let opts: any;
  await hubFetch({ cloud: { url: "https://h.example" }, server: { token: "t" } }, "/x", {}, { fetcher: (async (_u: any, i: any) => { opts = i; return new Response("{}"); }) as any });
  expect(opts.redirect).toBe("manual");
});

test("a key whose private part cannot be imported is not loaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-key-")); // its own key store: never the real key file, never an early return
  try {
    const f = join(dir, "key.json");
    const st = new FileKeyStore(() => f);
    writeFileSync(f, JSON.stringify({ ...generateJwk(), d: "!" }));
    expect(st.load()).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a saved key leaves no temp file behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-key-"));
  try {
    const f = join(dir, "key.json");
    new FileKeyStore(() => f).save(generateJwk());
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("hubFetch rejects (not throws) on a bad URL", async () => {
  const p = hubFetch({ cloud: { url: "bad-url" }, server: { token: "x".repeat(48) } } as any, "/x", {}, { key: toKey(generateJwk()) });
  await expect(p).rejects.toBeDefined();
});

// ---- OS secret store (fake backend: no real Keychain in the suite)
import { OsKeyStore, type SecretBackend, defaultKeyStore, macKeychain, shredFile, winDpapi } from "../src/dpop";
const fakeBackend = (): SecretBackend & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { name: "fake", items, get: (a) => items.get(a) ?? null, set: (a, v) => (items.has(a) ? false : (items.set(a, v), true)) };
};

test("OsKeyStore keeps the key out of the filesystem and survives a second load", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-os-"));
  try {
    const be = fakeBackend(), f = join(dir, "key.json");
    const st = new OsKeyStore(be, new FileKeyStore(() => f), () => "acct");
    const a = generateJwk();
    expect(st.save(a).d).toBe(a.d);
    expect(st.save(generateJwk()).d).toBe(a.d); // never replaces
    expect(existsSync(f)).toBe(false);
    expect(new OsKeyStore(be, new FileKeyStore(() => f), () => "acct").load()!.d).toBe(a.d);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a legacy plain key file is moved into the store with the same key, then shredded", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-os-"));
  try {
    const be = fakeBackend(), f = join(dir, "key.json"), legacy = new FileKeyStore(() => f);
    const a = generateJwk();
    legacy.save(a);
    const st = new OsKeyStore(be, legacy, () => "acct");
    expect(st.load()!.d).toBe(a.d);
    expect(existsSync(f)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expect(be.items.size).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a plain file with a different key is left alone; an unreadable one blocks a new key", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-os-"));
  try {
    const be = fakeBackend(), f = join(dir, "key.json"), legacy = new FileKeyStore(() => f);
    const err = console.error; console.error = () => {};
    const a = generateJwk();
    be.set("acct", b64u(JSON.stringify(a)));
    legacy.save(generateJwk());
    expect(new OsKeyStore(be, legacy, () => "acct").load()!.d).toBe(a.d);
    expect(existsSync(f)).toBe(true);
    unlinkSync(f);
    writeFileSync(f, "{ half");
    const be2 = fakeBackend();
    expect(() => new OsKeyStore(be2, legacy, () => "acct").save(generateJwk())).toThrow(/not a usable device key/);
    expect(new OsKeyStore(be2, legacy, () => "acct").load()).toBeNull();
    expect(existsSync(f)).toBe(true);
    console.error = err;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a store that cannot be read is not mistaken for an empty one", () => {
  const be: SecretBackend = { name: "locked", get: () => { throw new Error("locked"); }, set: () => true };
  const err = console.error; console.error = () => {};
  const st = new OsKeyStore(be, new FileKeyStore(() => "/nonexistent/x"), () => "a");
  expect(st.load()).toBeNull();
  expect(() => st.save(generateJwk())).toThrow(/locked/);
  console.error = err;
});

test("shredFile removes the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "dpop-os-"));
  const f = join(dir, "x"); writeFileSync(f, "secret");
  shredFile(f);
  expect(existsSync(f)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform !== "darwin")("real macOS Keychain round trip (throwaway account, removed afterwards)", () => {
  const acct = `noop-test-${process.pid}-${Date.now()}`;
  try {
    expect(macKeychain.get(acct)).toBeNull();
    const v = b64u(JSON.stringify(generateJwk()));
    expect(macKeychain.set(acct, v)).toBe(true);
    expect(macKeychain.set(acct, "other")).toBe(false);
    expect(macKeychain.get(acct)).toBe(v);
  } finally { Bun.spawnSync(["security", "delete-generic-password", "-s", "noop-dpop-key", "-a", acct]); }
});

test("defaultKeyStore never falls back to a plain file on Linux without secret-tool", () => {
  if (process.platform !== "linux" || Bun.which("secret-tool")) return;
  const prev = process.env.NOOP_KEY_STORE; delete process.env.NOOP_KEY_STORE;
  try { expect(() => defaultKeyStore()).toThrow(/no secret store/); } finally { if (prev !== undefined) process.env.NOOP_KEY_STORE = prev; }
});

test("Windows DPAPI backend round-trips and never replaces (Windows only)", () => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "dpop-win-"));
  try {
    const acct = join(dir, "dpop-key.json");
    expect(winDpapi.get(acct)).toBeNull();
    expect(winDpapi.set(acct, "abc")).toBe(true);
    expect(winDpapi.set(acct, "def")).toBe(false);
    expect(winDpapi.get(acct)).toBe("abc");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
