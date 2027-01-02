// Small helpers shared by the Worker modules: hashing, chunk-safe base64/base64url, HTML escaping and owner/repo
// validation. Keeping one implementation avoids subtly different encodings between auth, files, MCP and media.

export const hex = (b: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sha256(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

/** Constant-time comparison for equal-length strings. */
export function sameStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Base64 encode bytes in chunks: `String.fromCharCode(...u)` overflows the stack on large files. */
export function b64enc(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64dec(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

export const b64url = (b: ArrayBuffer | Uint8Array): string =>
  b64enc(b instanceof Uint8Array ? b : new Uint8Array(b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function unb64url(s: string): Uint8Array<ArrayBuffer> {
  const p = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(p + "=".repeat((4 - (p.length % 4)) % 4));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** HTML text/attribute escape for the small pages the Worker renders itself. */
export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Owner/repo syntax accepted from untrusted input (PR routes, tools, guest tasks). */
export const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export function validRepo(v: unknown): v is string {
  if (typeof v !== "string" || !OWNER_REPO_RE.test(v)) return false;
  const repo = v.slice(v.indexOf("/") + 1);
  return repo !== "." && repo !== ".." && !repo.startsWith("-");
}
