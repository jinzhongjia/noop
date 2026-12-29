// DPoP (RFC 9449, trimmed): this machine's ES256 key pair and the per-request proof JWT. The Worker binds a machine
// token to the key's thumbprint (jkt) at join, so a stolen token string alone is useless. Signing is synchronous
// (node:crypto) because WebSocket upgrades build their headers synchronously.
// Never log the key, the tokens or a proof.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hubTomlPath } from "./sync";

export type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
export type PrivateJwk = PublicJwk & { d: string };
export type DpopKey = { jwk: PrivateJwk; pub: PublicJwk; jkt: string };

/** Where the private key lives. A Keychain / TPM backend implements the same two methods later. */
export interface KeyStore {
  load(): PrivateJwk | null;
  /** Persist a new key without ever replacing an existing one. Returns the key that is in place: the given one, or (when
   *  another process saved first) the one already there. */
  save(jwk: PrivateJwk): PrivateJwk;
  /** Human-readable location for diagnostics (never the key itself). */
  describe(): string;
}

export const b64u = (b: Uint8Array | Buffer | string): string => Buffer.from(b as any).toString("base64url");

/** The key file sits next to noop.toml: machine-local, never synced. */
export const keyFilePath = (): string => {
  const toml = process.env.HUB_CONF ? resolve(process.env.HUB_CONF) : hubTomlPath();
  if (!isAbsolute(toml)) throw new Error("the sync home is not set yet; refusing to place the device key relative to the current folder");
  return join(dirname(toml), "dpop-key.json");
};

export class FileKeyStore implements KeyStore {
  constructor(private path: () => string = keyFilePath) {}
  load(): PrivateJwk | null {
    try {
      const j = JSON.parse(readFileSync(this.path(), "utf8"));
      if (!(j?.kty === "EC" && j.crv === "P-256" && j.x && j.y && j.d)) return null;
      createPrivateKey({ key: j, format: "jwk" }); // a key that cannot be imported would only fail later, at signing
      return j;
    } catch { return null; }
  }
  save(jwk: PrivateJwk): PrivateJwk {
    const f = this.path();
    mkdirSync(dirname(f), { recursive: true });
    // Write a private temp file (0600 from the first byte), then link it into place: link fails with EEXIST instead of
    // replacing, and a reader never sees a half-written key file.
    const tmp = `${f}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try { writeFileSync(fd, JSON.stringify(jwk) + "\n"); } // writes every byte or throws (writeSync may be short)
      finally { closeSync(fd); } // a close error also leaves through the outer finally, which removes the temp key file
      linkSync(tmp, f);
      try { chmodSync(f, 0o600); } catch {}
      return jwk;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const there = this.load();
      if (!there) throw new Error(`${f} exists but is not a usable device key: move it aside and run again`);
      return there;
    } finally { try { unlinkSync(tmp); } catch {} }
  }
  describe() { return this.path(); }
  exists() { return existsSync(this.path()); }
  /** Permission bits of the key file, or null when it does not exist / on Windows. */
  mode(): number | null {
    if (process.platform === "win32" || !existsSync(this.path())) return null;
    return statSync(this.path()).mode & 0o777;
  }
}

let store: KeyStore = new FileKeyStore();
export const keyStore = (): KeyStore => store;
export function setKeyStore(s: KeyStore) { store = s; }

const pubOf = (j: PublicJwk): PublicJwk => ({ kty: "EC", crv: "P-256", x: j.x, y: j.y });

/** RFC 7638 thumbprint: base64url(sha256 of the members crv, kty, x, y in that order, no whitespace). */
export function thumbprint(j: { crv: string; kty: string; x: string; y: string }): string {
  return b64u(createHash("sha256").update(`{"crv":${JSON.stringify(j.crv)},"kty":${JSON.stringify(j.kty)},"x":${JSON.stringify(j.x)},"y":${JSON.stringify(j.y)}}`).digest());
}

export function toKey(jwk: PrivateJwk): DpopKey {
  const pub = pubOf(jwk);
  return { jwk, pub, jkt: thumbprint(pub) };
}

export function generateJwk(): PrivateJwk {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const j = privateKey.export({ format: "jwk" }) as any;
  return { kty: "EC", crv: "P-256", x: j.x, y: j.y, d: j.d };
}

/** The saved key, or null. */
export function loadKey(): DpopKey | null {
  const j = store.load();
  return j ? toKey(j) : null;
}

/** Make a fresh key and save it; when a key is already saved (another process won the race) that one is returned. */
export function createKey(): DpopKey {
  return toKey(store.save(generateJwk()));
}

/** Normalise a URL for the proof's htu: origin + path, no query or fragment; ws→http, wss→https (what the Worker sees). */
export function htuOf(url: string): string {
  const u = new URL(url);
  const proto = u.protocol === "ws:" ? "http:" : u.protocol === "wss:" ? "https:" : u.protocol;
  return `${proto}//${u.host}${u.pathname}`;
}

/** Build a proof JWT for one request. `token` is the access token string the proof is bound to (ath). */
export function dpopProof(key: DpopKey, method: string, url: string, token: string, now: number = Date.now()): string {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.pub };
  const payload = {
    htm: method.toUpperCase(), htu: htuOf(url), iat: Math.floor(now / 1000),
    jti: b64u(randomBytes(16)), ath: b64u(createHash("sha256").update(token).digest()),
  };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = sign("sha256", Buffer.from(input), { key: createPrivateKey({ key: key.jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `${input}.${b64u(sig)}`;
}

/** The value of the `DPoP` header. `key` may be a DpopKey or a Cfg-less caller's loaded key. */
export const dpopHeader = (key: DpopKey, method: string, url: string, token: string, now?: number): string => dpopProof(key, method, url, token, now);

/** True when the public half of this JWK is a valid P-256 point (used by tests / sanity). */
export const validPublic = (j: PublicJwk): boolean => { try { createPublicKey({ key: j, format: "jwk" }); return true; } catch { return false; } };
