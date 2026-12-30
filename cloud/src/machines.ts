// Per-machine credentials minted by /api/host/join. They replace handing every joining machine the fleet-wide HUB_TOKEN.
//
// A token is `m_` + 64 hex, stored only as a hash, and is bound to the owner session that minted it (`origin`).
// It is valid only while that session is: logging the session out, revoking all sessions, the idle limit and the owner
// leaving the allow-list all kill the tokens it minted, with no separate cleanup to forget. Each use keeps the origin
// session alive (hourly), so a machine that works every day never sees the origin expire.
// HUB_TOKEN stays the root credential (deploys, `init --primary`, re-binding 2FA); a leaked session can no longer turn
// into it. The route table treats both as "machine"; only the 2FA routes tell them apart (see index.ts).

import type { FilesSql } from "./files";
type SqlStorage = FilesSql;

export const MACHINE_TOKEN = /^m_[0-9a-f]{64}$/;
const SEEN_EVERY = 3600_000;

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

export function initMachineSchema(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS machine_tokens (id TEXT PRIMARY KEY, origin TEXT NOT NULL, host TEXT, created INTEGER, last_seen INTEGER);
    CREATE INDEX IF NOT EXISTS machine_tokens_origin ON machine_tokens (origin);`);
  // jkt: RFC 7638 thumbprint of the device key the token is bound to (dpop.ts); null for tokens minted without one
  try { sql.exec("ALTER TABLE machine_tokens ADD COLUMN jkt TEXT"); } catch { /* exists */ }
}

/** How many tokens are bound to a device key and how many are plain bearer tokens. */
export function machineCounts(sql: SqlStorage): { bound: number; unbound: number } {
  const r = sql.exec("SELECT COUNT(jkt) AS b, COUNT(*) AS n FROM machine_tokens").toArray()[0];
  return { bound: Number(r.b), unbound: Number(r.n) - Number(r.b) };
}

/** The key a token is bound to: null when unbound, undefined when the token is not known. */
export async function machineJkt(sql: SqlStorage, token: string): Promise<string | null | undefined> {
  if (!MACHINE_TOKEN.test(token)) return undefined;
  const r = sql.exec("SELECT jkt FROM machine_tokens WHERE id = ?", await sha256(token)).toArray()[0];
  return r ? ((r.jkt as string | null) ?? null) : undefined;
}

/** Mint a credential for `host`, tied to `originSession` (the hashed session id that approved the join). */
export async function mintMachine(sql: SqlStorage, originSession: string, host: string, jkt: string | null = null): Promise<string> {
  const token = "m_" + hex(crypto.getRandomValues(new Uint8Array(32))), now = Date.now();
  sql.exec("INSERT INTO machine_tokens (id, origin, host, created, last_seen, jkt) VALUES (?, ?, ?, ?, ?, ?)", await sha256(token), originSession, host.slice(0, 60), now, now, jkt);
  return token;
}

/** The token's row id when it is valid right now, else null (and a dead token is deleted). `alive(origin)` must say
 *  whether the origin session still exists and is allowed. `gate(jkt)` runs before the token counts as used (so a bare
 *  token string without its key cannot keep a login alive): a Response from it refuses the request. */
export async function machineWho(sql: SqlStorage, token: string, alive: (origin: string) => boolean, gate?: (jkt: string | null) => Promise<Response | null>): Promise<{ id: string; jkt: string | null } | { deny: Response } | null> {
  if (!MACHINE_TOKEN.test(token)) return null;
  const id = await sha256(token);
  const r = sql.exec("SELECT origin, last_seen, jkt FROM machine_tokens WHERE id = ?", id).toArray()[0];
  if (!r) return null;
  if (!alive(r.origin as string)) { sql.exec("DELETE FROM machine_tokens WHERE id = ?", id); return null; }
  const jkt = (r.jkt as string | null) ?? null;
  const deny = gate ? await gate(jkt) : null;
  if (deny) return { deny };
  if (!alive(r.origin as string)) { sql.exec("DELETE FROM machine_tokens WHERE id = ?", id); return null; } // the origin session may have been revoked while the proof was verified
  const now = Date.now();
  if (now - (r.last_seen as number) > SEEN_EVERY) {
    sql.exec("UPDATE machine_tokens SET last_seen = ? WHERE id = ?", now, id);
    sql.exec("UPDATE sessions SET last_seen = ? WHERE id = ?", now, r.origin);
  }
  return { id, jkt };
}

/** Drop every token minted by `session`. Returns how many. */
export function revokeMachinesOf(sql: SqlStorage, session: string): number {
  const n = Number(sql.exec("SELECT COUNT(*) AS n FROM machine_tokens WHERE origin = ?", session).one().n);
  sql.exec("DELETE FROM machine_tokens WHERE origin = ?", session);
  return n;
}

/** Drop tokens whose origin session is gone (after a bulk session delete). `keepOrigin` spares one lineage. */
export function sweepMachines(sql: SqlStorage, keepOrigin?: string): number {
  const where = "origin NOT IN (SELECT id FROM sessions)" + (keepOrigin ? " AND origin != ?" : "");
  const args = keepOrigin ? [keepOrigin] : [];
  const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM machine_tokens WHERE ${where}`, ...args).one().n);
  sql.exec(`DELETE FROM machine_tokens WHERE ${where}`, ...args);
  return n;
}
