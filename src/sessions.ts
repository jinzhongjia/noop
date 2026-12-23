// Learn the CEO: extract the owner's own words from local Claude Code / Codex / OpenCode / Devin / Antigravity session history
// (instructions, corrections, vetoes, trade-offs, taste) into a redacted digest that an agent distills
// into memory/taste.md + principles. Raw transcripts never leave this machine; only the distilled
// principles are synced to the shared data.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { Database, constants as sqlite } from "bun:sqlite";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type Cfg, P, list, readDoc, HOME_DIR } from "./core";
import { feed } from "./server";

/** Owner's interactions inside noop since `since`: chat instructions + decisions (incl. overrides of the judge). */
function hubInteractions(since: string): string {
  const out: string[] = [];
  for (const e of feed(since, 2000)) if (e.kind === "owner") out.push(`- [${e.ts.slice(0, 16)} hub-chat${e.ref ? " ↳" + e.ref : ""}] ${redact(e.text)}`);
  for (const p of list(P("decisions", "closed"))) {
    const m = readDoc(p).meta;
    if (!m.answered || m.answered < since || !/^owner/.test(m.answered_by ?? "")) continue;
    const shadow = m.shadow_verdict ? ` · judge would have: ${m.shadow_verdict} "${m.shadow_answer ?? ""}"` : "";
    const over = m.overridden_judge ? ` · OVERRODE judge's "${m.overridden_judge}"` : "";
    out.push(`- [${m.answered.slice(0, 16)} hub-decision ${m.id} · ${m.agent ?? m.kind}] Q: ${redact(m.question ?? "")} · options: ${redact(m.options ?? m.items ?? "")} · recommended: ${m.recommendation ?? "-"} → owner: **${redact(m.answer ?? "")}**${shadow}${over}`);
  }
  for (const p of list(P("tasks", "rejected"), /^T-.*\.md$/)) {
    const m = readDoc(p).meta;
    if ((m.created ?? "") >= since) out.push(`- [hub-rejected] owner declined proposed task: ${redact(m.title ?? "")} (${m.agent})`);
  }
  return out.join("\n");
}

const STATE = join(HOME_DIR, "learn", "state.json");
const OUT = join(HOME_DIR, "learn");

type Turn = { ts: string; project: string; tool: "claude" | "codex" | "opencode" | "devin" | "agy"; text: string; prev?: string };

// ---------------------------------------------------------------- redaction
const SECRET = [
  /\b(sk-(?:ant|proj|live|test)?-?[\w-]{16,})/g, /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, /\b(xox[abpr]-[\w-]{10,})/g,
  /\b(github_pat_\w{20,})/g, /\b(glpat-[\w-]{15,})/g, /\b(npm_[A-Za-z0-9]{30,})/g, /\b(hf_[A-Za-z0-9]{25,})/g, /\b([rs]k_(?:live|test)_\w{10,})/g,
  /\b(AIza[\w-]{30,})/g, /\b(AQ\.[\w.-]{20,})/g, /\b(ya29\.[\w.-]{20,})/g, /\b(GOCSPX-[\w-]{15,})/g, // Google: API keys (old and new format), OAuth
  /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, /\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[\w.~+\/-]{16,}=*/g, /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:[^\s\/@]+@/gi,
  /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\S+)/gi, /\b[0-9a-f]{32,}\b/gi,
];
export function redact(s: string): string {
  let out = s.replace(/[\w.+-]{2000,}/g, "[REDACTED]"); // not prose, and the email and URL patterns go quadratic on it
  out = out.replace(/(\bhttps?:\/\/(?:[\w.-]+|\[[\da-f:.]+\])(?::\d+)?\/login\?)([^\s"'`<>()[\]#*]+)/gi,
    (_url, endpoint, query) => endpoint + query.replace(/(^|&)(cli=)[^&]+?(?=&|[.,;:!?]{0,3}$)/gi, "$1$2[REDACTED]"));
  for (const re of SECRET) out = out.replace(re, (_m, g1) => (typeof g1 === "string" && /[:=：]\s*$/.test(g1) ? `${g1}[REDACTED]` : "[REDACTED]"));
  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]");
}

// ---------------------------------------------------------------- filters
const FLEET_PROMPT = /^You are \*\*[^*]+\*\*, a permanent member|You are the owner's JUDGE|^\[SYSTEM NOTIFICATION|^You place tasks for an AI agent fleet|^You are Noop: the front of the owner's AI agent team|^You are the Noop MEDIC|^You are running on a shared test machine as a low-trust guest worker/;
const INJECTED = /^(<environment_context>|<user_instructions>|# AGENTS\.md|<permissions instructions>|<local-command|<command-name>|<command-message>|<task-notification>|<bash-|<agent-message|Caveat:|\[Request interrupted|This session is being continued|<artifact-content-authored-by-others|<turn_aborted>|<external_codex_apps_open_page|The following is the Codex agent history|<paseo-system)/;

function clean(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<in-app-browser-context[\s\S]*?<\/in-app-browser-context>/g, "")
    .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, "[pasted]")
    .replace(/^\s*# Files mentioned by the user:[\s\S]*?^## My request[^\n]*\n/m, "") // Codex attachment header: local paths, not the owner's words
    .replace(/```[\s\S]{600,}?```/g, "[long code block]")
    .trim();
}

export function ownerText(raw: string): string | null {
  if (!raw || FLEET_PROMPT.test(raw) || INJECTED.test(raw.trim())) return null;
  const t = redact(clean(raw)); // before truncating: a cut secret no longer matches its pattern
  if (t.length < 4 || /^\[pasted\]$/.test(t) || /^\[Image #\d+\]$/.test(t)) return null;
  return t.length > 1500 ? t.slice(0, 1500) + " …" : t;
}

// ---------------------------------------------------------------- readers
export function readClaude(file: string, project: string): Turn[] {
  const out: Turn[] = [];
  let lastAssistant = "";
  let fleet = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let l: any; try { l = JSON.parse(line); } catch { continue; }
    if (l.type === "assistant") {
      const c = l.message?.content;
      const txt = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join(" ") : String(c ?? "");
      if (txt) lastAssistant = txt;
      continue;
    }
    if (l.type !== "user" || l.isMeta || l.isSidechain) continue;
    const c = l.message?.content;
    const raw = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : "";
    if (FLEET_PROMPT.test(raw)) { fleet = true; break; } // whole session is a fleet agent run
    const t = ownerText(raw);
    if (t) out.push({ ts: l.timestamp ?? "", project, tool: "claude", text: t, prev: redact(lastAssistant).slice(-400) });
  }
  return fleet ? [] : out;
}

export function readCodex(file: string): Turn[] {
  const out: Turn[] = [];
  let project = "codex", lastAssistant = "";
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let l: any; try { l = JSON.parse(line); } catch { continue; }
    const p = l.payload ?? {};
    if (l.type === "session_meta" && p.cwd) project = basename(p.cwd);
    if (l.type === "turn_context" && p.cwd) project = basename(p.cwd);
    if (l.type !== "response_item" || p.type !== "message") continue;
    const txt = (p.content ?? []).map((x: any) => x.text ?? "").join("\n");
    if (p.role === "assistant") { lastAssistant = txt; continue; }
    if (p.role !== "user") continue;
    if (FLEET_PROMPT.test(txt)) return [];
    const t = ownerText(txt);
    if (t) out.push({ ts: l.timestamp ?? "", project, tool: "codex", text: t, prev: redact(lastAssistant).slice(-400) });
  }
  return out;
}

/** OpenCode v2 keeps sessions in SQLite, not JSONL: `session_v2` rows, their `session_message`s (a user message's
 *  words are `data.text`) and the assistant's `session_part`s of type `text`. Subagent sessions (`parent_id`) are the
 *  model talking to itself, like Claude's sidechains. Opened read-only; a locked or newer-schema database is skipped
 *  rather than failing the whole learn run. Returns each changed session's turns and its `time_updated`. */
export function readOpencode(db: string, seen: (id: string) => number, now = Date.now()): { id: string; updated: number; turns: Turn[] }[] {
  if (!existsSync(db)) return [];
  let d: Database;
  try { d = new Database(db, { readonly: true }); } catch { return []; }
  try {
    const sessions = d.query("SELECT id, directory, time_updated AS updated FROM session_v2 WHERE parent_id IS NULL AND time_updated < ?")
      .all(now - 10 * 60_000) as { id: string; directory: string; updated: number }[]; // skip live sessions
    const msgs = d.query(`SELECT m.type, m.data, m.time_created AS created,
        (SELECT group_concat(json_extract(p.data, '$.text'), char(10)) FROM session_part p WHERE p.message_id = m.id AND p.type = 'text') AS said
      FROM session_message m WHERE m.session_id = ? AND m.type IN ('user', 'assistant') ORDER BY m.seq`);
    const out: { id: string; updated: number; turns: Turn[] }[] = [];
    for (const s of sessions) {
      const since = seen(s.id);
      if (since >= s.updated) continue;
      const project = basename(s.directory || "") || "opencode";
      const turns: Turn[] = [];
      let lastAssistant = "", fleet = false;
      for (const m of msgs.all(s.id) as { type: string; data: string; created: number; said: string | null }[]) {
        if (m.type === "assistant") { if (m.said) lastAssistant = m.said; continue; }
        let text = "";
        try { text = String(JSON.parse(m.data)?.text ?? ""); } catch { continue; }
        if (FLEET_PROMPT.test(text)) { fleet = true; break; } // a Noop run: nothing in it is the owner's
        // only up to the stamp read above: a turn written since then is the next run's, under the newer stamp
        // (the two queries are separate snapshots), so it never enters two digests
        const t = m.created > since && m.created <= s.updated ? ownerText(text) : null;
        if (t) turns.push({ ts: new Date(m.created).toISOString(), project, tool: "opencode", text: t, prev: redact(lastAssistant).slice(-400) });
      }
      out.push({ id: s.id, updated: s.updated, turns: fleet ? [] : turns });
    }
    return out;
  } catch { return []; } finally { d.close(); }
}

/** Open another CLI's live SQLite database read-only. A plain read-only connection sees what the CLI committed to its
 *  WAL and not yet checkpointed; `immutable=1` would not, and a conversation read then would look empty and be marked
 *  as collected. Readers do not hold up a WAL writer. Only when that fails (a directory that does not let this account
 *  create the `-shm` file) is it opened immutable. The `file:` URI needs SQLITE_OPEN_URI: `{ readonly: true }` alone
 *  does not set it, and SQLite builds without URI support by default (Linux) then fail to open the file. */
export function openReadOnly(path: string): Database {
  try {
    const d = new Database(path, { readonly: true });
    try { d.query("SELECT 1 FROM sqlite_master LIMIT 1").all(); return d; } catch (e) { d.close(); throw e; }
  } catch {
    return new Database(`file:${path.replace(/[?#%]/g, (c) => encodeURIComponent(c))}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
  }
}

/** Devin CLI keeps sessions in SQLite (`sessions.db`): `sessions` rows and their `message_nodes`, each a chat message
 *  as JSON. What the owner typed is a `user` message with `metadata.is_user_input`; other user messages are tool
 *  results and context Devin adds. Times are in seconds. Noop's own ACP runs are recorded too and are skipped by
 *  their first prompt. Read-only, with what is still in its WAL (the CLI may hold it in WAL mode); returns each changed session's
 *  turns and its `last_activity_at`. */
export function readDevin(db: string, seen: (id: string) => number, now = Date.now()): { id: string; updated: number; turns: Turn[] }[] {
  if (!existsSync(db)) return [];
  let d: Database;
  try { d = openReadOnly(db); } catch { return []; }
  try {
    const sessions = d.query("SELECT id, working_directory AS dir, last_activity_at AS updated FROM sessions WHERE hidden = 0 AND last_activity_at < ?")
      .all(Math.floor((now - 10 * 60_000) / 1000)) as { id: string; dir: string; updated: number }[]; // skip live sessions
    const nodes = d.query("SELECT chat_message AS m, created_at AS created FROM message_nodes WHERE session_id = ? ORDER BY row_id");
    const out: { id: string; updated: number; turns: Turn[] }[] = [];
    for (const s of sessions) {
      const since = seen(s.id);
      if (since >= s.updated) continue;
      const project = basename(s.dir || "") || "devin";
      const turns: Turn[] = [];
      let lastAssistant = "", fleet = false, first = true;
      for (const n of nodes.all(s.id) as { m: string; created: number }[]) {
        let msg: any;
        try { msg = JSON.parse(n.m); } catch { continue; }
        const text = typeof msg?.content === "string" ? msg.content : "";
        if (msg?.role === "assistant") { if (text.trim()) lastAssistant = text; continue; }
        if (msg?.role !== "user" || msg.metadata?.is_user_input !== true) continue;
        if (first && FLEET_PROMPT.test(text)) { fleet = true; break; } // a Noop run: nothing in it is the owner's
        first = false;
        const t = n.created > since && n.created <= s.updated ? ownerText(text) : null; // up to the stamp read: see readOpencode
        if (t) turns.push({ ts: new Date(n.created * 1000).toISOString(), project, tool: "devin", text: t, prev: redact(lastAssistant).slice(-400) });
      }
      out.push({ id: s.id, updated: s.updated, turns: fleet ? [] : turns });
    }
    return out;
  } catch { return []; } finally { d.close(); }
}

/** Length-delimited fields numbered `f` of one protobuf message (no schema: Antigravity's is not published). */
function pbFields(b: Uint8Array, f: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  let p = 0;
  const varint = () => { let r = 0, m = 1; for (;;) { if (p >= b.length) throw 0; const x = b[p++]!; r += (x & 127) * m; m *= 128; if (!(x & 128)) return r; } };
  try {
    while (p < b.length) {
      const k = varint(), w = k % 8;
      if (w === 0) varint(); else if (w === 1) p += 8; else if (w === 5) p += 4;
      else if (w === 2) { const n = varint(); if (p + n > b.length) break; if (Math.floor(k / 8) === f) out.push(b.subarray(p, p + n)); p += n; }
      else break;
    }
  } catch {}
  return out;
}
const pbAt = (b: Uint8Array, ...path: number[]) => path.reduce<Uint8Array[]>((xs, f) => xs.flatMap((x) => pbFields(x, f)), [b])[0];
function pbVarint(b: Uint8Array | undefined, f: number): number | undefined {
  if (!b) return undefined;
  let p = 0;
  const varint = () => { let r = 0, m = 1; for (;;) { if (p >= b.length) throw 0; const x = b[p++]!; r += (x & 127) * m; m *= 128; if (!(x & 128)) return r; } };
  try {
    while (p < b.length) {
      const k = varint(), w = k % 8;
      if (w === 0) { const v = varint(); if (Math.floor(k / 8) === f) return v; }
      else if (w === 1) p += 8; else if (w === 5) p += 4; else if (w === 2) p += varint(); else return undefined;
    }
  } catch {}
  return undefined;
}
const utf8 = (b?: Uint8Array) => (b ? new TextDecoder().decode(b) : "");

/** Antigravity CLI keeps each conversation, interactive or headless, in `conversations/<id>.db`: a `steps` table
 *  whose `step_payload` is protobuf. Type 14 is what the user sent (text at 19.2, workspace URI at 19.12.12), type 15
 *  a model turn (its reply text at 20.1); 5.1.1 is the step's time in seconds. Field numbers come from reading the
 *  CLI's own files (1.6), so a step that does not parse is skipped. Subagent conversations (their "user" is the main
 *  agent) are listed as children in `conversation_summaries.db` and skipped, and so are Noop's own runs, by their
 *  first prompt. Read-only, with what is still in its WAL; returns each changed conversation's turns and its mtime. */
export function readAgyConversations(dir: string, seen: (id: string) => number, now = Date.now()): { id: string; updated: number; turns: Turn[] }[] {
  if (!existsSync(dir)) return [];
  const children = new Set<string>();
  const summaries = join(dir, "..", "conversation_summaries.db");
  if (existsSync(summaries)) {
    try {
      const d = openReadOnly(summaries);
      try {
        for (const r of d.query("SELECT conversation_id AS id FROM conversation_summaries WHERE parent_conversation_id <> ''").all() as { id: string }[]) children.add(r.id);
        for (const r of d.query("SELECT conversation_id AS id FROM conversation_parents").all() as { id: string }[]) children.add(r.id);
      } catch {} finally { d.close(); }
    } catch {}
  }
  const out: { id: string; updated: number; turns: Turn[] }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3), file = join(dir, name);
    if (children.has(id)) continue;
    let updated: number;
    try { updated = Math.max(statSync(file).mtimeMs, existsSync(file + "-wal") ? statSync(file + "-wal").mtimeMs : 0); } catch { continue; }
    if (now - updated < 10 * 60_000) continue; // skip live conversations
    const since = seen(id);
    if (since >= updated) continue;
    let d: Database;
    try { d = openReadOnly(file); } catch { continue; }
    const turns: Turn[] = [];
    let lastAssistant = "", fleet = false, first = true;
    try {
      for (const r of d.query("SELECT step_type AS t, step_payload AS p FROM steps ORDER BY idx").all() as { t: number; p: Uint8Array | null }[]) {
        if (!r.p) continue;
        const b = new Uint8Array(r.p);
        if (r.t === 15) { const reply = utf8(pbAt(b, 20, 1)); if (reply.trim()) lastAssistant = reply; continue; }
        if (r.t !== 14) continue;
        const text = utf8(pbAt(b, 19, 2));
        if (!text) continue;
        if (first && FLEET_PROMPT.test(text)) { fleet = true; break; } // a Noop run: nothing in it is the owner's
        first = false;
        const secs = pbVarint(pbAt(b, 5, 1), 1) ?? 0;
        if (secs * 1000 <= since || secs * 1000 > updated) continue; // up to the mtime read: see readOpencode
        const t = ownerText(text);
        let ws = utf8(pbAt(b, 19, 12, 12)).replace(/^file:\/\//, "");
        try { ws = decodeURIComponent(ws); } catch {}
        if (t) turns.push({ ts: new Date(secs * 1000 || updated).toISOString(), project: basename(ws) || "antigravity", tool: "agy", text: t, prev: redact(lastAssistant).slice(-400) });
      }
    } catch {} finally { d.close(); }
    out.push({ id, updated, turns: fleet ? [] : turns });
  }
  return out;
}

/** Where a prompt's conversation stands for the history fallback: its file was read (or skipped for good) by
 *  readAgyConversations, it is still live and waits for a later run, or it is gone. */
export type AgyConversation = "collected" | "pending" | "missing";

/** Antigravity's prompt history (`history.jsonl`): `display`, `timestamp` (ms), `workspace`, `conversationId`;
 *  `type: "slash_command"` lines are commands. Only a fallback for prompts whose conversation file is gone: it has no
 *  replies. A prompt of a conversation still live stops the read there, so the cursor stays before it until that
 *  conversation is collected or gone. Returns the turns after `since` and the timestamp read up to. */
export function readAgy(file: string, since: number, conversation: (id: string) => AgyConversation = () => "missing"): { turns: Turn[]; last: number } {
  let raw = "";
  try { raw = readFileSync(file, "utf8"); } catch { return { turns: [], last: since }; }
  const turns: Turn[] = [];
  let last = since;
  for (const line of raw.split("\n")) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const ts = Number(e?.timestamp);
    if (!Number.isFinite(ts) || ts <= since || e.type || typeof e.display !== "string") continue;
    const state = e.conversationId ? conversation(String(e.conversationId)) : "missing";
    if (state === "pending") break;
    last = Math.max(last, ts);
    if (FLEET_PROMPT.test(e.display) || state === "collected") continue;
    const t = ownerText(e.display);
    if (t) turns.push({ ts: new Date(ts).toISOString(), project: basename(String(e.workspace ?? "")) || "antigravity", tool: "agy", text: t });
  }
  return { turns, last };
}

function walk(dir: string, re: RegExp, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, re, acc); else if (re.test(e.name)) acc.push(p);
  }
  return acc;
}

/** Incrementally collect owner turns since the last run; writes a redacted digest file and returns its path. */
export function collect(cfg: Cfg, opts: { full?: boolean; maxChars?: number } = {}): { file: string | null; turns: number; sessions: number } {
  mkdirSync(OUT, { recursive: true });
  const state: Record<string, any> = !opts.full && existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
  const roots = cfg.learn ?? {};
  const claudeDir = (roots.claude_dir ?? join(homedir(), ".claude", "projects")).replace(/^~/, homedir());
  const codexDir = (roots.codex_dir ?? join(homedir(), ".codex", "sessions")).replace(/^~/, homedir());
  const files = [...walk(claudeDir, /\.jsonl$/).map((f) => ["claude", f] as const), ...walk(codexDir, /\.jsonl$/).map((f) => ["codex", f] as const)];
  const turns: Turn[] = [];
  let sessions = 0;
  for (const [tool, f] of files) {
    const m = statSync(f).mtimeMs;
    const seen = typeof state[f] === "number" ? state[f] : 0;
    if (seen >= m) continue;
    if (Date.now() - m < 10 * 60_000) continue; // skip live sessions
    const project = tool === "claude" ? basename(join(f, "..")).replace(/^-(home|Users)-[^-]+-/, "").replace(/^work-/, "").replace(/--claude-worktrees-.*$/, "") : "";
    // Anything appended (compaction, attachments) bumps mtime; only turns written after the last read are new.
    const t = (tool === "claude" ? readClaude(f, project) : readCodex(f)).filter((x) => !seen || Date.parse(x.ts) > seen);
    state[f] = m;
    if (t.length) { sessions++; turns.push(...t); }
  }
  const ocDb = (roots.opencode_db ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db")).replace(/^~/, homedir());
  for (const s of readOpencode(ocDb, (id) => (typeof state[`opencode:${id}`] === "number" ? state[`opencode:${id}`] : 0))) {
    state[`opencode:${s.id}`] = s.updated;
    if (s.turns.length) { sessions++; turns.push(...s.turns); }
  }
  const dvDb = (roots.devin_db ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "devin", "cli", "sessions.db")).replace(/^~/, homedir());
  for (const s of readDevin(dvDb, (id) => (typeof state[`devin:${id}`] === "number" ? state[`devin:${id}`] : 0))) {
    state[`devin:${s.id}`] = s.updated;
    if (s.turns.length) { sessions++; turns.push(...s.turns); }
  }
  const agyRoot = join(homedir(), ".gemini", "antigravity-cli");
  const agyDir = (roots.agy_dir ?? join(agyRoot, "conversations")).replace(/^~/, homedir());
  for (const s of readAgyConversations(agyDir, (id) => (typeof state[`agy:${id}`] === "number" ? state[`agy:${id}`] : 0))) {
    state[`agy:${s.id}`] = s.updated;
    if (s.turns.length) { sessions++; turns.push(...s.turns); }
  }
  const agyFile = (roots.agy_history ?? join(agyRoot, "history.jsonl")).replace(/^~/, homedir());
  const agy = readAgy(agyFile, typeof state["agy:history"] === "number" ? state["agy:history"] : 0, (id) => {
    const f = join(agyDir, `${id}.db`);
    // gone between checks: a vanished database is missing (its prompts come from the history), a vanished WAL waits
    let m: number;
    try { m = statSync(f).mtimeMs; } catch { return "missing"; }
    try { m = Math.max(m, statSync(`${f}-wal`).mtimeMs); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return "pending"; }
    return Date.now() - m < 10 * 60_000 ? "pending" : "collected"; // live: readAgyConversations left it for later
  });
  state["agy:history"] = agy.last;
  if (agy.turns.length) { sessions++; turns.push(...agy.turns); }
  const hubSince = opts.full ? "" : (state.__hub_since as unknown as string) ?? "";
  const hub = existsSync(P("decisions")) ? hubInteractions(hubSince) : "";
  (state as any).__hub_since = new Date().toISOString();
  writeFileSync(STATE, JSON.stringify(state));
  if (!turns.length && !hub) return { file: null, turns: 0, sessions };
  turns.sort((a, b) => a.ts.localeCompare(b.ts));
  const max = opts.maxChars ?? cfg.learn?.max_digest_chars ?? 400_000;
  const byProject = new Map<string, Turn[]>();
  for (const t of turns) byProject.set(t.project, [...(byProject.get(t.project) ?? []), t]);
  let body = "";
  for (const [proj, ts] of byProject) {
    body += `\n\n## ${proj}\n`;
    for (const t of ts) {
      const ctx = t.prev ? `  ↳ (after AI said: ${t.prev.replace(/\s+/g, " ").slice(0, 220)})\n` : "";
      body += `\n- [${t.ts.slice(0, 16)} ${t.tool}] ${t.text.replace(/\n/g, "\n  ")}\n${ctx}`;
    }
  }
  if (body.length > max) body = body.slice(-max); // keep the most recent
  const file = join(OUT, `digest-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`);
  const hubPart = hub ? `\n\n## Noop (decisions & chat — how the owner judges the fleet's questions)\n${hub}\n` : "";
  writeFileSync(file, `# Owner's own words from ${sessions} sessions (${turns.length} turns, redacted)\n${hubPart}${body}\n`, { mode: 0o600 });
  return { file, turns: turns.length, sessions };
}

export const LEARN_PROMPT = (digest: string) => `Learn the CEO. Read the redacted digest of the owner's own messages to AI coding agents at:
${digest}
(local to this machine; never copy raw text or the file into the hub repo, never quote anything that looks like a secret or a private person's data).

Distill durable, actionable knowledge — how the owner works, judges and decides — and update the hub's memory:
1. memory/taste.md — the owner's taste as concrete rules with an example each: UI/UX/visual ("too slow, not delightful"), code
   ("delete this path", naming, API shape), product calls, quality bar, what they reject and why, phrases they use when unhappy.
2. memory/principles.md — decision principles (what they approve/decline, trade-offs they repeatedly pick, risk appetite, when they
   want to be asked vs. not). Each entry: the rule, evidence count, latest date, source "session:<project>/<date>".
3. memory/focus.md — only if the digest clearly shows a shift in what they work on now (dated).
4. memory/projects.md / memory/release-cadence.md / memory/owner.md — correct facts (repos, cadences, tools, people roles) the digest reveals.
5. agents/<id>/memory.md — role-specific lessons (e.g. reviewer: what the owner checks in PRs; maintainer: build/test habits).

6. From the Noop section: for each agent/decision category, how often did the owner pick the recommendation, override the
   judge, or reject proposals? Record per-category rules in memory/principles.md so the judge can decide them next time, and note in
   your summary which agents look ready for more autonomy (the architect proposes graduation; you never change config).

Rules: merge with existing entries (strengthen counts/dates) instead of appending duplicates; keep each file < 200 lines; date everything;
prefer patterns seen ≥ 2 times; mark single-observation items "(weak)". Owner's corrections of AI ("不对", "不要", "revert", "太慢") are the
most valuable signal — capture what was wrong and what they wanted instead. Summary: top 5 new or strengthened insights.`;
