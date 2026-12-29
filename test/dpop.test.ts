import { expect, test } from "bun:test";
await import("../src/core"); // sets the sync home (the key file sits next to noop.toml there)
import { statSync, existsSync, unlinkSync } from "node:fs";
import { FileKeyStore, b64u, createKey, dpopProof, htuOf, keyFilePath, loadKey, thumbprint, toKey, generateJwk } from "../src/dpop";
import { hubFetch, hubWsHeaders, tokenState, dpopRefusal } from "../src/hub";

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
  expect(() => createKey()).toThrow(); // never overwrites a key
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
