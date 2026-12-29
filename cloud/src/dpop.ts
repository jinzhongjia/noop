// DPoP (RFC 9449, trimmed): a machine token is bound to the P-256 key that was submitted when it was minted, and every
// request must carry a proof signed by that key. A copied token string (log, screenshot, dotfile sync) is then useless
// without the private key. Pure WebCrypto, so it runs in the Worker and in Bun tests alike.
//
//   DPoP: <JWT>  header {typ:"dpop+jwt", alg:"ES256", jwk:{kty:"EC",crv:"P-256",x,y}}
//                payload {htm: METHOD, htu: origin+pathname, iat: seconds, jti: random, ath: b64url(sha256(token))}
//                signature: raw r||s (WebCrypto format), base64url.
//   jkt = RFC 7638 thumbprint: b64url(sha256('{"crv":"P-256","kty":"EC","x":"…","y":"…"}')).

import { L } from "./i18n";

export type DpopMode = "off" | "warn" | "require";
export const dpopMode = (v?: string): DpopMode => { const m = (v ?? "").trim().toLowerCase(); return m === "off" || m === "require" ? m : "warn"; };

export const IAT_SKEW_S = 60;
// the iat check accepts a proof for 2*skew seconds plus the whole second the server clock is floored to
export const JTI_TTL_MS = (2 * IAT_SKEW_S + 1) * 1000;
const MAX_PROOF = 4096, MAX_JTI = 200;

export type PubJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
export type DpopCode = "dpop_missing" | "dpop_malformed" | "dpop_alg" | "dpop_key" | "dpop_signature" | "dpop_htm" | "dpop_htu" | "dpop_iat" | "dpop_ath" | "dpop_replay" | "dpop_unbound";
export class DpopError extends Error {
  constructor(public code: DpopCode, message: string) { super(message); }
}

const enc = new TextEncoder();
export const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  const p = s.replace(/-/g, "+").replace(/_/g, "/"), bin = atob(p + "=".repeat((4 - (p.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const sha256b64u = async (s: string) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** A clean public JWK from untrusted input, or null unless it is a P-256 public key (private members are refused). */
export function cleanJwk(j: unknown): PubJwk | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  if (o.kty !== "EC" || o.crv !== "P-256" || "d" in o) return null;
  if (typeof o.x !== "string" || typeof o.y !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(o.x) || !/^[A-Za-z0-9_-]{43}$/.test(o.y)) return null;
  return { kty: "EC", crv: "P-256", x: o.x, y: o.y };
}

/** Is it a point on the curve? (importKey checks), and the RFC 7638 thumbprint; null when the key is no good. */
export async function thumbprint(j: unknown): Promise<string | null> {
  const k = cleanJwk(j);
  if (!k) return null;
  try { await crypto.subtle.importKey("jwk", k, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]); } catch { return null; }
  return sha256b64u(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x, y: k.y }));
}

export type Expect = { method: string; htu: string; token: string; now?: number };
export type Proven = { jkt: string; jti: string; iat: number };

/** Checks the proof's shape, signature and claims against the request. Replay (jti) and the binding to a token's jkt
 *  are the caller's business (see JtiCache and `jkt` below). Throws DpopError. */
export async function verifyProof(proof: string | null | undefined, e: Expect): Promise<Proven> {
  if (!proof) throw new DpopError("dpop_missing", L("This token is bound to a device key: send a DPoP proof header with the request.", "这个令牌绑定了设备密钥：请求必须带 DPoP 证明头。"));
  const bad = (m = "") => new DpopError("dpop_malformed", L(`The DPoP proof is malformed${m ? ` (${m})` : ""}.`, `DPoP 证明格式不对${m ? `（${m}）` : ""}。`));
  if (proof.length > MAX_PROOF) throw bad("too long");
  const parts = proof.split(".");
  if (parts.length !== 3) throw bad("not a JWT");
  let head: any, body: any, sig: Uint8Array<ArrayBuffer>;
  try {
    head = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    body = JSON.parse(new TextDecoder().decode(unb64u(parts[1])));
    sig = unb64u(parts[2]);
  } catch { throw bad("not base64url JSON"); }
  if (!head || typeof head !== "object" || !body || typeof body !== "object") throw bad();
  if (head.typ !== "dpop+jwt") throw bad("typ must be dpop+jwt");
  if (head.alg !== "ES256") throw new DpopError("dpop_alg", L("The DPoP proof must use ES256.", "DPoP 证明必须使用 ES256。"));
  const jwk = cleanJwk(head.jwk), jkt = jwk && await thumbprint(jwk);
  if (!jwk || !jkt) throw new DpopError("dpop_key", L("The DPoP proof carries no usable P-256 public key.", "DPoP 证明里没有可用的 P-256 公钥。"));
  if (sig.length !== 64) throw new DpopError("dpop_signature", L("The DPoP signature must be raw r||s (64 bytes).", "DPoP 签名必须是 r||s 原始格式（64 字节）。"));
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, enc.encode(`${parts[0]}.${parts[1]}`)))
    throw new DpopError("dpop_signature", L("The DPoP signature does not verify.", "DPoP 签名校验不通过。"));
  if (typeof body.htm !== "string" || body.htm.toUpperCase() !== e.method.toUpperCase())
    throw new DpopError("dpop_htm", L(`The DPoP proof is for another method (proof ${String(body.htm)}, request ${e.method}).`, `DPoP 证明的请求方法不对（证明里是 ${String(body.htm)}，请求是 ${e.method}）。`));
  if (typeof body.htu !== "string" || body.htu !== e.htu)
    throw new DpopError("dpop_htu", L(`The DPoP proof is for another URL (proof ${String(body.htu).slice(0, 200)}, request ${e.htu}).`, `DPoP 证明的 URL 不对（证明里是 ${String(body.htu).slice(0, 200)}，请求是 ${e.htu}）。`));
  const now = Math.floor((e.now ?? Date.now()) / 1000);
  if (typeof body.iat !== "number" || !Number.isFinite(body.iat) || Math.abs(now - body.iat) > IAT_SKEW_S)
    throw new DpopError("dpop_iat", L(`The DPoP proof's time is off by ${typeof body.iat === "number" ? Math.round(now - body.iat) : "?"} s (allowed ±${IAT_SKEW_S} s): check this machine's clock.`, `DPoP 证明的时间偏差 ${typeof body.iat === "number" ? Math.round(now - body.iat) : "?"} 秒（允许 ±${IAT_SKEW_S} 秒）：请校准这台机器的时钟。`));
  if (typeof body.jti !== "string" || !body.jti || body.jti.length > MAX_JTI) throw bad("jti");
  if (typeof body.ath !== "string" || body.ath !== await sha256b64u(e.token))
    throw new DpopError("dpop_ath", L("The DPoP proof was made for another access token (ath mismatch).", "DPoP 证明是为另一个令牌生成的（ath 不匹配）。"));
  return { jkt, jti: body.jti, iat: body.iat };
}

/** Seen proof ids: a jti is remembered for the whole span its proof can pass the iat check, so it cannot be replayed
 *  while it is still acceptable. Memory is the fast path; with a `db` the ids also survive eviction or hibernation of
 *  the Durable Object. A full cache refuses new proofs rather than forgetting live ones. */
export type JtiStore = { has(id: string, since: number): boolean; put(id: string, at: number): void; purge(before: number): void };
export class JtiCache {
  private seen = new Map<string, number>();
  private purged = 0;
  constructor(private ttl = JTI_TTL_MS, private max = 5000, private db?: JtiStore) {}
  /** False when this jti (scoped by key thumbprint) was already used, or the cache is full of live ids. */
  take(jkt: string, jti: string, now = Date.now()): boolean {
    if (this.seen.size > this.max / 2 || this.seen.size >= this.max) for (const [k, at] of this.seen) if (now - at > this.ttl) this.seen.delete(k);
    const id = `${jkt}.${jti}`, at = this.seen.get(id);
    if (at !== undefined && now - at <= this.ttl) return false;
    if (this.seen.size >= this.max) return false; // still full of live ids: refuse, never drop a live replay record
    if (this.db) {
      if (now - this.purged > this.ttl) { this.db.purge(now - this.ttl); this.purged = now; }
      if (this.db.has(id, now - this.ttl)) return false;
      this.db.put(id, now);
    }
    this.seen.set(id, now);
    return true;
  }
}

/** The htu a proof must carry for this request: origin + path, no query or fragment. */
export const htuOf = (url: URL) => url.origin + url.pathname;

/** Full check for one request: proof valid, made by the key `jkt` the token is bound to, and not replayed. */
export async function checkRequest(cache: JtiCache, proof: string | null, req: { method: string; url: URL; token: string }, jkt: string, now = Date.now()): Promise<void> {
  const p = await verifyProof(proof, { method: req.method, htu: htuOf(req.url), token: req.token, now });
  if (p.jkt !== jkt) throw new DpopError("dpop_key", L("The DPoP proof was signed by a different key than the one this token is bound to.", "DPoP 证明用的密钥和这个令牌绑定的密钥不是同一个。"));
  if (!cache.take(p.jkt, p.jti, now)) throw new DpopError("dpop_replay", L("This DPoP proof was already used (replay): every request needs a fresh jti.", "这个 DPoP 证明已经用过（重放）：每个请求都要换新的 jti。"));
}
