// The team's shared secrets (Settings → MCP → Keys): API keys the owner enters once in the app and every machine uses.
//
// They never enter the data repo (it syncs as files) nor the settings. The Worker keeps them in its own storage,
// AES-GCM encrypted with a key derived from the machine key (HUB_TOKEN), or from SECRETS_KEK when the deployment sets
// one (so HUB_TOKEN can be rotated, see docs/deploy.md), and the routes are one-way:
//   owner session  → write, replace, delete, and list names (never read a value back)
//   machine key    → read the values, to start agents with them
// A phone or browser that is lost or hijacked can therefore not take the keys out, and an MCP connector session
// (scope "mcp") can do neither. The local server (no Worker) keeps the same shape in a 0600 file outside the data.

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const SECRET_MAX = 8192;
/** AI-account credentials (app/App.tsx AccountRows): the only shared secrets the owner's app may read back. */
export const ACCOUNT_SECRET = /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_(API_KEY|BASE_URL)(_([2-9]|[1-9]\d))?|CLAUDE_ACCOUNT_[A-Z0-9]+(_[A-Z0-9]+)*?_(TOKEN|API_KEY|BASE_URL)(_([2-9]|[1-9]\d))?)$/;
export type SecretInfo = { name: string; updated: string };

const enc = new TextEncoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The keys a value can be sealed with. A bare string is the machine key (HUB_TOKEN) alone, the legacy shape.
 *  With `kek` set (the optional SECRETS_KEK secret) new values go under it, so rotating HUB_TOKEN no longer
 *  orphans them; legacy values still open with `token` until they are re-sealed (`POST /api/host/rekey`). */
export type SealKeys = string | { token: string; kek?: string };
const parts = (k: SealKeys) => (typeof k === "string" ? { token: k, kek: undefined } : k);

async function keyFor(token: string) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`noop-secrets:v1:${token}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function kekKey(kek: string) {
  const base = await crypto.subtle.importKey("raw", enc.encode(kek), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("noop-secrets"), info: enc.encode("k2") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Does this value predate SECRETS_KEK ("iv.ct", keyed by HUB_TOKEN)? New ones read "k2.iv.ct". */
export const isLegacySealed = (sealed: string) => !sealed.startsWith("k2.");

/** "k2.iv.ciphertext" under the KEK when there is one, else the legacy "iv.ciphertext" under HUB_TOKEN; all base64.
 *  The name is bound as associated data so a value cannot be moved to another name. */
export async function seal(keys: SealKeys, name: string, value: string): Promise<string> {
  const { token, kek } = parts(keys);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, kek ? await kekKey(kek) : await keyFor(token), enc.encode(value)));
  return `${kek ? "k2." : ""}${b64(iv)}.${b64(ct)}`;
}

/** null when it does not open (the key changed since it was saved, a k2 value without SECRETS_KEK, or altered data). */
export async function unseal(keys: SealKeys, name: string, sealed: string): Promise<string | null> {
  const { token, kek } = parts(keys);
  const k2 = sealed.startsWith("k2.");
  const [iv, ct] = (k2 ? sealed.slice(3) : sealed).split(".");
  if (!iv || !ct || (k2 && !kek)) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(name) }, k2 ? await kekKey(kek!) : await keyFor(token), unb64(ct));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}

/** What is wrong with a PUT body, or null. */
export function secretProblem(name: unknown, value: unknown): string | null {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) return "name: letters, digits and _, not starting with a digit";
  if (value === null || value === "") return null; // delete
  if (typeof value !== "string") return "value must be a string";
  if (value.length > SECRET_MAX) return "value too long";
  return null;
}
