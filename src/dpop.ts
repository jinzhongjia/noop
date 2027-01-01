// DPoP (RFC 9449, trimmed): this machine's ES256 key pair and the per-request proof JWT. The Worker binds a machine
// token to the key's thumbprint (jkt) at join, so a stolen token string alone is useless. Signing is synchronous
// (node:crypto) because WebSocket upgrades build their headers synchronously.
// Never log the key, the tokens or a proof.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hubTomlPath } from "./sync";

export type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
export type PrivateJwk = PublicJwk & { d: string };
export type DpopKey = { jwk: PrivateJwk; pub: PublicJwk; jkt: string };

/** Where the private key lives: the OS secret store (OsKeyStore) or, where there is none, a 0600 file (FileKeyStore). */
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

const SERVICE = "noop-dpop-key";
const parseJwk = (txt: string): PrivateJwk | null => {
  try {
    const j = JSON.parse(txt);
    if (!(j?.kty === "EC" && j.crv === "P-256" && j.x && j.y && j.d)) return null;
    createPrivateKey({ key: j, format: "jwk" });
    return j;
  } catch { return null; }
};

/** A place the OS protects secrets: get() is null only when nothing is stored, and throws when the store cannot be read
 *  (locked, no service); set() never replaces and reports false when a value is already there. The value is base64url, so
 *  it needs no quoting anywhere. */
export interface SecretBackend {
  name: string;
  get(account: string): string | null;
  set(account: string, value: string): boolean;
}

const run = (cmd: string[], input?: string) => {
  const r = Bun.spawnSync(cmd, { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString().trim() };
};

/** macOS login Keychain via /usr/bin/security. The secret goes in on stdin (`security -i`), never on a command line that
 *  `ps` could show. Exit 44 = item not found, 45 = already exists. */
/** Account names become Keychain `-a` arguments and shell-like fields of `security -i`: no control chars, quotes or backslashes. */
const validKeychainAccount = (account: string) => typeof account === "string" && account.length > 0 && account.length <= 512 && !/[\x00-\x1f\x7f"'\\]/.test(account);
export const macKeychain: SecretBackend = {
  name: "macOS Keychain",
  get(account) {
    if (!validKeychainAccount(account)) throw new Error("invalid account name for the macOS Keychain");
    const r = run(["security", "find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
    if (r.code === 0) return r.out.trim();
    if (r.code === 44) return null;
    throw new Error(`the macOS Keychain could not be read (security exit ${r.code}: ${r.err.slice(0, 160)}); unlock it with: security unlock-keychain`);
  },
  set(account, value) {
    if (!validKeychainAccount(account)) throw new Error("invalid account name for the macOS Keychain");
    const r = run(["security", "-i"], `add-generic-password -s ${SERVICE} -a ${JSON.stringify(account)} -j "noop device key (DPoP)" -w ${value}\n`);
    if (r.code === 0 && !/error|already exists/i.test(r.err + r.out)) return true;
    if (/already exists|duplicate/i.test(r.err + r.out)) return false;
    throw new Error(`the macOS Keychain refused to store the device key (${r.err.slice(0, 160) || `exit ${r.code}`})`);
  },
};

/** Linux: libsecret's secret-tool (GNOME Keyring / KWallet over D-Bus). Needs a running secret service. */
export const libsecret: SecretBackend = {
  name: "Secret Service (libsecret)",
  get(account) {
    const r = run(["secret-tool", "lookup", "service", SERVICE, "account", account]);
    if (r.code === 0 && r.out.trim()) return r.out.trim();
    if (r.code === 1 && !r.err) return null;
    throw new Error(`the secret service could not be read (${r.err.slice(0, 160) || `exit ${r.code}`})`);
  },
  set(account, value) {
    if (libsecret.get(account) !== null) return false;
    const r = run(["secret-tool", "store", "--label=noop device key (DPoP)", "service", SERVICE, "account", account], value);
    if (r.code !== 0) throw new Error(`the secret service refused to store the device key (${r.err.slice(0, 160) || `exit ${r.code}`})`);
    return true;
  },
};


/** Windows: the value is encrypted with DPAPI (CurrentUser scope, the same protection Credential Manager uses: only this
 *  Windows user on this machine can decrypt it) by Windows PowerShell; only the ciphertext is stored, in a file next to the
 *  account path. The secret goes in on stdin. */
const PS_COMMON = "Add-Type -AssemblyName System.Security;$f=$env:NOOP_BLOB;";
const psBlob = (account: string) => join(dirname(account), "dpop-key.dpapi");
const ps = (script: string, account: string, input?: string) => {
  const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", PS_COMMON + script], {
    stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", env: { ...process.env, NOOP_BLOB: psBlob(account) },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString().trim() };
};
export const winDpapi: SecretBackend = {
  name: "Windows DPAPI (current user)",
  get(account) {
    const r = ps("if(-not(Test-Path -LiteralPath $f)){exit 44};$b=[IO.File]::ReadAllBytes($f);$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))", account);
    if (r.code === 0) return r.out.trim();
    if (r.code === 44) return null;
    throw new Error(`the Windows DPAPI key could not be read (${r.err.slice(0, 160) || `exit ${r.code}`})`);
  },
  set(account, value) {
    mkdirSync(dirname(psBlob(account)), { recursive: true });
    const r = ps("$v=[Console]::In.ReadToEnd().Trim();$e=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,'CurrentUser');try{$s=[IO.File]::Open($f,'CreateNew','Write')}catch [IO.IOException]{exit 45};try{$s.Write($e,0,$e.Length)}finally{$s.Close()}", account, value);
    if (r.code === 0) return true;
    if (r.code === 45) return false;
    throw new Error(`Windows DPAPI refused to store the device key (${r.err.slice(0, 160) || `exit ${r.code}`})`);
  },
};

/** Overwrite a file with zeros, flush, delete. On SSD/APFS this cannot promise the old blocks are gone (copy-on-write,
 *  wear levelling); it removes the plain-text file and its easy recovery, nothing more. */
export function shredFile(f: string) {
  try {
    const n = statSync(f).size;
    const fd = openSync(f, "r+");
    try { writeFileSync(fd, Buffer.alloc(Math.max(n, 1))); fsyncSync(fd); } finally { closeSync(fd); }
  } catch {}
  try { unlinkSync(f); } catch {}
}

/** The device key in the OS secret store; never written to disk. A plain key file left by an older version is moved in
 *  (same key, so the machine token stays valid) and shredded once the stored copy reads back identical. */
export class OsKeyStore implements KeyStore {
  private cached: PrivateJwk | null = null;
  private warned = false;
  constructor(private backend: SecretBackend, private legacy: FileKeyStore = new FileKeyStore(), private account: () => string = keyFilePath) {}
  private read(): PrivateJwk | null {
    const raw = this.backend.get(this.account());
    return raw === null ? null : parseJwk(Buffer.from(raw, "base64url").toString("utf8"));
  }
  load(): PrivateJwk | null {
    if (this.cached) return this.cached;
    try {
      let k = this.read();
      if (!k && this.legacy.exists()) k = this.migrate();
      else if (k && this.legacy.exists()) { // already in the store: the plain copy only adds risk, but only a matching one is safe to remove
        const old = this.legacy.load();
        if (old && old.d === k.d) shredFile(this.legacy.describe());
        else if (!this.warned) { this.warned = true; console.error(`warning: ${this.legacy.describe()} holds a different plain-text key than the ${this.backend.name}; it was left alone: move it away`); }
      }
      return (this.cached = k);
    } catch (e) {
      if (!this.warned) { this.warned = true; console.error(`warning: ${(e as Error).message}`); }
      return null;
    }
  }
  private migrate(): PrivateJwk | null {
    const old = this.legacy.load();
    if (!old) return null; // unreadable file: leave it for the owner, never delete what cannot be moved
    const put = this.save(old);
    if (put.d !== old.d) return put;
    shredFile(this.legacy.describe());
    return put;
  }
  save(jwk: PrivateJwk): PrivateJwk {
    const there = this.read();
    if (there) return (this.cached = there);
    if (this.legacy.exists() && !this.legacy.load()) throw new Error(`${this.legacy.describe()} exists but is not a usable device key: move it aside and run again`);
    const value = b64u(JSON.stringify(jwk));
    if (!this.backend.set(this.account(), value)) { const won = this.read(); if (won) return (this.cached = won); throw new Error("the device key store is in an unexpected state"); }
    const back = this.read(); // never trust a write that cannot be read back
    if (!back || back.d !== jwk.d) throw new Error(`the ${this.backend.name} accepted the device key but did not return it`);
    return (this.cached = back);
  }
  describe() { return `${this.backend.name} (item ${SERVICE})`; }
  /** A plain-text key file is still on disk (moved at the next load, or unreadable). */
  plainLeft() { return this.legacy.exists(); }
}

/** The store this machine uses: always the OS secret store (macOS Keychain, Windows DPAPI, Linux Secret Service); the key
 *  is never written to disk in plain text. NOOP_KEY_STORE=file forces the 0600 file (tests only). A Linux host with no
 *  `secret-tool` fails loudly instead of falling back to a plain file. */
export function defaultKeyStore(): KeyStore {
  if (process.env.NOOP_KEY_STORE === "file") return new FileKeyStore();
  if (process.platform === "darwin") return new OsKeyStore(macKeychain);
  if (process.platform === "win32") return new OsKeyStore(winDpapi);
  if (process.platform === "linux") {
    if (!Bun.which("secret-tool", process.env.PATH !== undefined ? { PATH: process.env.PATH } : undefined)) throw new Error("no secret store on this Linux host: install libsecret's secret-tool and run a Secret Service (gnome-keyring or KWallet); the device key is never kept in a plain file");
    return new OsKeyStore(libsecret);
  }
  throw new Error(`no OS secret store support for ${process.platform}; the device key is never kept in a plain file`);
}

let store: KeyStore | null = null;
export const keyStore = (): KeyStore => (store ??= defaultKeyStore());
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
  const j = keyStore().load();
  return j ? toKey(j) : null;
}

/** Make a fresh key and save it; when a key is already saved (another process won the race) that one is returned. */
export function createKey(): DpopKey {
  return toKey(keyStore().save(generateJwk()));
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
