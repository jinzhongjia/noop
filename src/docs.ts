// Markdown documents with front-matter and task id minting (split out of core.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "./integrity";
import { type Cfg, P, hostName } from "./config";

// ------------------------------------------------------------------ markdown docs w/ front-matter
export type Doc = { meta: Record<string, string>; body: string };

export function readDoc(path: string): Doc {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

/** Model output is untrusted: a field the spec says is a string can arrive as a number, object or nothing at all.
 *  Coerce at the door so one malformed field cannot abort a whole run (it used to take the daemon down). */
export const asText = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

export function writeDoc(path: string, meta: Record<string, string | undefined>, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  const head = Object.entries(meta).filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, " ")}`).join("\n");
  writeFileAtomic(path, `---\n${head}\n---\n${asText(body).trimEnd()}\n`);
}

export const list = (dir: string, re = /\.md$/) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => join(dir, f)) : [];

/** "…/decisions/open/D-0001.md" → "D-0001". Always use this (not split("/")): on Windows list() returns
 *  backslash paths, so splitting on "/" yields the whole path — that silently broke every chat reply to a card. */
export const fileId = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.md$/, "");

/** Non-primary hosts mint IDs with a host letter (T-M0001) so two machines never create the same ID. */
let idTag = "";
export const setIdTag = (tag: string) => { idTag = tag; };

const idHighWater = new Map<string, number>();
export function nextId(prefix: string, dir: string): string {
  const ck = `${dir}|${prefix}|${idTag}`;
  let max = idHighWater.get(ck);
  const exists = existsSync(dir);
  if (max === undefined || !exists) {
    let hi = max !== undefined && exists ? max : 0;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        const m = e.name.match(new RegExp(`^${prefix}-${idTag}(\\d+)`));
        if (m) hi = Math.max(hi, +m[1]);
      }
    };
    if (existsSync(dir)) walk(dir);
    max = hi;
    idHighWater.set(ck, max);
  }
  // the local mirror can lag other hosts: never hand out an id whose file already exists in any state folder
  const taken = (id: string) => existsSync(dir) && readdirSync(dir, { withFileTypes: true })
    .some((e) => e.isDirectory() ? existsSync(join(dir, e.name, `${id}.md`)) : e.name === `${id}.md`);
  let n = max + 1;
  while (taken(`${prefix}-${idTag}${String(n).padStart(4, "0")}`)) n++;
  idHighWater.set(ck, n);
  return `${prefix}-${idTag}${String(n).padStart(4, "0")}`;
}
/** Forget the nextId high-water marks (tests clearing a data folder in place). */
export function resetIdCache() { idHighWater.clear(); }

/**
 * Whether `host` is the fleet's primary (runs routines, the judge, the server, mints untagged ids). Named by
 * [fleet] primary; with none named, a host is the primary only while it is alone: once another host's heartbeat
 * is in the data, it is a worker, so a machine that joined before its config synced never takes over.
 */
export function isPrimary(cfg: Cfg, host = hostName(cfg)): boolean {
  if (cfg.fleet?.primary) return cfg.fleet.primary === host;
  return !list(P("fleet", "hosts"), /\.json$/).some((p) => basename(p, ".json") !== host);
}

/** Id tag for a host: "" on the primary, else [host].id_tag or the host name's first letter, upper-cased. */
export function idTagFor(cfg: Cfg, host: string): string {
  if (isPrimary(cfg, host)) return "";
  return String(cfg.host?.id_tag ?? (host.replace(/[^a-z]/gi, "").charAt(0) || "W")).toUpperCase();
}
