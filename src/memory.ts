// Journal, long-term memory, lessons, archives and prompt tails (split out of core.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as sync from "./sync";
import { recoverMemory, snapshotMemory, writeFileAtomic } from "./integrity";
import { type Cfg, DATA, HOME_DIR, P, L, today, hhmm, localTimeZone } from "./config";
import { asText, list, readDoc, writeDoc } from "./docs";

// ------------------------------------------------------------------ journal & memory
export function journal(host: string, line: string) {
  const f = P("journal", `${today()}.md`);
  if (!existsSync(f)) writeFileSync(f, `# Journal ${today()}\n\n`);
  appendFileSync(f, `- ${hhmm()} \`${host}\` ${line}\n`);
}

/** Torn-write protection (src/integrity.ts). A crash can leave a file at full length but zero-filled; sync refuses to push such
 *  a file. Here: memory files in that state are restored from the last good copy (sync-base, then the daily snapshots) and the
 *  restore is journaled; any other damaged file sync skipped is journaled once; one snapshot of the memory files per day goes to
 *  <home>/memory-snapshots (outside the data folder, never synced). `full` checks every memory file (daemon start); otherwise only
 *  the files sync reported since the last call. Never throws: this must not take the daemon down. Call it inside `locked`. */
export function guardMemory(host: string, opts: { full?: boolean } = {}) {
  try {
    const alerts = sync.takeDamageAlerts();
    const only = opts.full ? undefined : [...new Set(alerts.map((a) => a.path))];
    const { restored, unrecovered } = recoverMemory(DATA, sync.syncBaseDir(), sync.snapshotDir(), only);
    for (const r of restored) journal(host, L(`🩹 ${r.path} was zero-filled by a crash; restored ${r.bytes} bytes from ${r.from} (edits after that copy are lost)`, `🩹 ${r.path} 被崩溃写成全零；已从 ${r.from} 恢复 ${r.bytes} 字节（该副本之后的改动已丢失）`));
    for (const u of unrecovered) journal(host, L(`⚠️ ${u.path} is damaged (${u.nul} of ${u.bytes} bytes are NUL) and no good copy exists; it is not synced`, `⚠️ ${u.path} 已损坏（${u.bytes} 字节里有 ${u.nul} 个 NUL）且没有可用的好副本；不会同步它`));
    const handled = new Set([...restored.map((r) => r.path), ...unrecovered.map((u) => u.path)]);
    for (const a of alerts) {
      if (handled.has(a.path)) continue;
      journal(host, a.side === "remote"
        ? L(`⚠️ the cloud copy of ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); the local copy replaces it on the next sync`, `⚠️ 云端的 ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；下次同步用本机副本覆盖它`)
        : L(`⚠️ ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); it is not synced`, `⚠️ ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；不会同步它`));
    }
    const snap = snapshotMemory(DATA, sync.snapshotDir(), today());
    if (snap.skipped.length) journal(host, L(`⚠️ memory snapshot skipped damaged files: ${snap.skipped.join(", ")}`, `⚠️ 记忆快照跳过了损坏的文件：${snap.skipped.join("、")}`));
  } catch (e) { console.error("memory guard failed", e); }
}

/** A lesson may open with "[ttl 7d] " (or "[ttl:7d]"): temporary state ("this week's freeze") that should not sit in the
 *  prompt tail for good. The tag is written as ", ttl 7d" inside the " _(source, date)_" suffix, so isLesson still matches. */
const TTL_PREFIX = /^\[ttl[ :]\s*(\d{1,4})\s*d(?:ays?)?\]\s*/i;
const TTL_TAG = /^(.*) _\(([^()]*?), (\d{4}-\d{2}-\d{2})(?:, ttl (\d+)d)?\)_\s*$/;
/** Same lesson modulo case, spacing and punctuation (CJK letters and digits count, so two different Chinese lessons never collapse). */
export const normLesson = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
type LessonLine = { text: string; source: string; date: string; ttl?: number };
export function parseLessonLine(line: string): LessonLine | undefined {
  if (!line.startsWith("- ")) return;
  const m = TTL_TAG.exec(line.slice(2));
  return m ? { text: m[1], source: m[2], date: m[3], ttl: m[4] ? Number(m[4]) : undefined } : undefined;
}
const lessonLine = (l: LessonLine) => `- ${l.text} _(${l.source}, ${l.date}${l.ttl ? `, ttl ${l.ttl}d` : ""})_`;
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
/** A temporary lesson is expired once its date + ttl days is before `now`. */
export const lessonExpired = (l: LessonLine, now = today()) => !!l.ttl && addDays(l.date, l.ttl) < now;

export function remember(agent: string, lessons: string[] | undefined, source: string) {
  // a single lesson the model sent as a bare string (not the array the spec asks for) is still a lesson
  const list = (Array.isArray(lessons) ? lessons : typeof lessons === "string" ? [lessons] : [])
    .map(asText).map((l) => l.trim()).filter(Boolean);
  if (!list.length) return;
  const f = P("agents", agent, "memory.md");
  if (!existsSync(f)) { mkdirSync(dirname(f), { recursive: true }); writeFileAtomic(f, `# ${agent} memory\n\n`); }
  const lines = readFileSync(f, "utf8").split("\n");
  const seen = new Map<string, number>(); // normalized text -> line index of the lesson already on file
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p) seen.set(normLesson(p.text), i); });
  const fresh: string[] = [];
  let touched = false;
  for (const raw of list) {
    const m = TTL_PREFIX.exec(raw);
    const ttl = m ? Number(m[1]) : undefined;
    const text = raw.replace(TTL_PREFIX, "").trim();
    if (!text) continue;
    const key = normLesson(text);
    const at = seen.get(key);
    if (at !== undefined && at < 0) continue; // repeated within this very call
    if (at !== undefined) { // a repeat only refreshes the date (and a ttl, if the repeat carries one); the original text stays
      const p = parseLessonLine(lines[at])!;
      lines[at] = lessonLine({ ...p, date: today(), ttl: ttl ?? p.ttl });
      touched = true;
    } else {
      seen.set(key, -1 - fresh.length);
      fresh.push(lessonLine({ text, source, date: today(), ttl }));
    }
  }
  if (touched) writeFileAtomic(f, lines.join("\n"));
  if (fresh.length) appendFileSync(f, fresh.join("\n") + "\n");
  archiveExpiredLessons(f, source);
  archiveAgentMemory(f, source);
}

/** Moves lessons whose ttl ran out to the archive, verbatim (the ttl tag included): archived, never deleted. */
export function archiveExpiredLessons(f: string, source: string, now = today()): string[] {
  const lines = readFileSync(f, "utf8").split("\n");
  const moved = new Set<number>();
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p && lessonExpired(p, now)) moved.add(i); });
  if (!moved.size) return [];
  const written = writeArchive(f, lines.filter((_, i) => moved.has(i)), `${source}, expired ttl`);
  writeFileAtomic(f, lines.filter((_, i) => !moved.has(i)).join("\n"));
  return written;
}

export type ConsolidationCluster = { remove: string[]; replacement?: string };
export type ConsolidationReport = { ok: boolean; errors: string[]; removed: string[]; added: string[]; before: number; after: number };
/** evolve-style consolidation, previewable. Each cluster names lessons (their text, any case/punctuation) to replace by one
 *  synthesized lesson. Invariant: a cluster is never deleted without a synthesized replacement; an unknown lesson or an empty
 *  replacement aborts the whole plan. Removed lessons go to the archive verbatim. With `dryRun` nothing on disk changes. */
export function consolidateMemory(f: string, clusters: ConsolidationCluster[], source: string, opts: { dryRun?: boolean } = {}): ConsolidationReport {
  const text = readFileSync(f, "utf8");
  const lines = text.split("\n");
  const idx = new Map<string, number>();
  lines.forEach((ln, i) => { const p = parseLessonLine(ln); if (p) idx.set(normLesson(p.text), i); });
  const errors: string[] = [];
  const moved = new Set<number>();
  const added: string[] = [];
  clusters.forEach((c, n) => {
    const rep = (c.replacement ?? "").trim();
    if (!c.remove?.length) { errors.push(`cluster ${n}: nothing to remove`); return; }
    if (!rep) { errors.push(`cluster ${n}: would delete ${c.remove.length} lesson(s) without a synthesized replacement`); return; }
    for (const t of c.remove) {
      const i = idx.get(normLesson(t));
      if (i === undefined) errors.push(`cluster ${n}: no such lesson: ${t.slice(0, 60)}`);
      else moved.add(i);
    }
    added.push(rep);
  });
  const removed = [...moved].sort((a, b) => a - b).map((i) => lines[i]);
  const report: ConsolidationReport = { ok: !errors.length, errors, removed, added: added.map((a) => lessonLine({ text: a, source, date: today() })), before: text.length, after: text.length };
  if (errors.length) { report.removed = []; report.added = []; return report; }
  const kept = lines.filter((_, i) => !moved.has(i));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  const out = kept.join("\n") + "\n" + report.added.join("\n") + (report.added.length ? "\n" : "");
  report.after = out.length;
  if (opts.dryRun) return report;
  writeArchive(f, removed, `${source}, consolidated`);
  writeFileAtomic(f, out);
  return report;
}

/** An agent's memory.md reaches its prompt through readTail(…, 8000) in runner.ts, so a longer file loses its oldest
 *  lessons without a trace. It used to be trimmed by hand on every evolve run: lead and rust-maintainer grew by 30–70 KB
 *  a day (T-10957, T-11568, T-11791). Over AGENT_MEMORY_BUDGET characters — the unit the 8000-character prompt tail
 *  counts in; bytes would archive a CJK file at a third of the room the prompt has (a 7500-byte Chinese memory is only
 *  ~2500 characters, so the agent would see 2500 of its 8000) — the oldest "- " entries move verbatim to
 *  memory-archive-<date>[-n].md next to it until the file is back under AGENT_MEMORY_KEEP; headings and any other lines
 *  stay. A lesson is a "- " line ending in the " _(source, date)_" tag remember() adds: a hand-curated "- " rule (an
 *  architect's consolidated standing rules, usually at the top and so the oldest) is not one, so it is not the first
 *  thing to go. Archive files hold < 150 lines each, like the hand-made ones. */
export const AGENT_MEMORY_BUDGET = 7500;
export const AGENT_MEMORY_KEEP = 6000;
const ARCHIVE_LINES = 140;
const isLesson = (line: string) => line.startsWith("- ") && /_\([^()]*\)_\s*$/.test(line);

/** Appends lines verbatim to memory-archive-<date>[-n].md next to `f` (< ~150 lines per file); returns the files written. */
function writeArchive(f: string, old: string[], source: string): string[] {
  const written: string[] = [];
  const day = today();
  let n = 0;
  for (let k = 0; k < old.length; k += ARCHIVE_LINES) {
    let out: string;
    do out = join(dirname(f), `memory-archive-${day}${n++ ? `-${n}` : ""}.md`);
    while (existsSync(out) && readFileSync(out, "utf8").split("\n").length + Math.min(ARCHIVE_LINES, old.length - k) > ARCHIVE_LINES + 10);
    const chunk = old.slice(k, k + ARCHIVE_LINES).join("\n") + "\n";
    if (existsSync(out)) appendFileSync(out, chunk);
    else writeFileAtomic(out, `# archived memory (oldest entries, moved verbatim; ${source}, ${day})\n\n${chunk}`);
    written.push(out);
  }
  return written;
}

export function archiveAgentMemory(f: string, source: string): string[] {
  const text = readFileSync(f, "utf8");
  if (text.length <= AGENT_MEMORY_BUDGET) return [];
  const lines = text.split("\n");
  const moved = new Set<number>();
  let size = text.length;
  for (let i = 0; i < lines.length && size > AGENT_MEMORY_KEEP; i++) {
    if (!isLesson(lines[i])) continue;
    moved.add(i);
    size -= lines[i].length + 1;
  }
  if (!moved.size) return [];
  const written = writeArchive(f, lines.filter((_, i) => moved.has(i)), source);
  writeFileAtomic(f, lines.filter((_, i) => !moved.has(i)).join("\n"));
  return written;
}

export const readIf = (p: string, tail = 12000) => (existsSync(p) ? readFileSync(p, "utf8").slice(-tail) : "");

/** The last `tail` characters of a file, for a prompt. A cut start is announced: the opening of a file is usually where
 *  its standing rules sit, and dropping it silently leaves the reader with no idea there is more to read. */
export function readTail(p: string, tail = 12000): string {
  if (!existsSync(p)) return "";
  const s = readFileSync(p, "utf8");
  if (s.length <= tail) return s;
  return `[… the first ${s.length - tail} of ${s.length} characters are cut; read ${p} for them]\n${s.slice(-tail)}`;
}

/** The memory files every prompt is built around: the owner's profile, current focus and the principles the judge decides
 *  by (sessions.ts tells the learner to record per-category rules there "so the judge can decide them next time"). */
export const MEMORY_KEEP = ["focus.md", "owner.md", "principles.md"];
/** memory/ for every task and judge prompt. Kept files go last, in MEMORY_KEEP order, so principles.md is the last one cut.
 *  At 12000 characters the window held focus.md (9.4k) and owner.md whole and only the first ~1000 characters of
 *  principles.md (15.9k): the judge decided with almost none of the owner's principles (T-16282, 2026-12-20).
 *  work-style.md is where the owner's standing instructions from chat go; it sorts last by name, so it is the next file kept
 *  whole. At 16000 most of it was cut, and a machine whose Claude does not load rules.md broke rules nobody had shown it:
 *  12 of 47 NSH PRs from that machine named no model in their commits, 1 of 41 from one that loads it (T-17529, 2026-12-28). */
export const MEMORY_BUDGET = 28000;
/** Memory files that only the judge needs: execution prompts skip them and point at the file instead. */
export const JUDGE_ONLY_MEMORY = new Set(["judge.md"]);
/** Remove judge-calibration sections from a memory file before it reaches an execution prompt. */
export function stripJudgeSections(text: string): string {
  const JUDGE_SECTION = /judge\s*(calibration|rules)|per-category judge|判官校准|判官规则/i;
  const out: string[] = [];
  let skip = false, omitted = false;
  for (const line of text.split("\n")) {
    const h = line.match(/^#{1,2}\s+(.+)/);
    if (h) {
      if (/^##\s+/.test(line) && JUDGE_SECTION.test(h[1] ?? "")) {
        skip = true;
        if (!omitted) { out.push("[judge calibration sections omitted; read memory/principles.md if needed]"); omitted = true; }
        continue;
      }
      skip = false;
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
/** memory/ for every task and judge prompt. `forJudge` includes judge.md and the judge sections of principles.md;
 *  execution prompts skip judge.md (named as not inlined) and strip its sections from principles.md. */
export const readMemory = (loaded = "", opts?: { forJudge?: boolean }) => {
  const forJudge = opts?.forJudge === true;
  return readAll(P("memory"), MEMORY_BUDGET, loaded ? [] : MEMORY_KEEP, loaded, forJudge ? {} : {
    skip: JUDGE_ONLY_MEMORY,
    transform: (name, text) => name === "principles.md" ? stripJudgeSections(text) : text,
  });
};

/** policies/ for every task and judge prompt. autonomy.md holds the must-ask list and the hard limits, and it sorts first by
 *  name, so once the folder outgrew the old 12000-character window it was the file cut away whole (15.5k on 2026-12-20,
 *  T-16282): keep it. Every policy is in force for every task, so the budget only guards against a runaway file: raised
 *  just past the folder's size it was outgrown again within days (22.5k on 2026-12-28, 27.8k on 2026-12-31), and each time
 *  whole rules were missing from every prompt. */
export const POLICY_KEEP = ["autonomy.md"];
export const POLICY_BUDGET = 40000;
export const readPolicies = (loaded = "") => readAll(P("policies"), POLICY_BUDGET, POLICY_KEEP, loaded);

/** Append-only logs (merged by line union across hosts) and archives of superseded entries: never inlined into a prompt
 *  or rules.md, only named, so they do not crowd out the files in force. */
export const MEMORY_LOGS = new Set(["lessons.md", "judge-feedback.md"]);
export const isMemoryArchive = (name: string) => /archive/i.test(name);

/** Every .md of a folder, joined, last `tail` characters. The files that fall into the cut part are named, so a folder
 *  that outgrows its budget does not lose whole files (the alphabetically first ones) without a trace. Files named in
 *  `keep` go last, in that order, so the cut takes the other files first instead of whichever sort first by name.
 *  Logs and archives are skipped (named only). A kept file that is cut loses its end, not its start: principles.md opens
 *  with its standing rules, and a tail cut had left every prompt with only its closing statistics (T-12079).
 *  `loaded` is text the reader already has (rules.md, see loadedRules in rules.ts): a file found whole in it is named
 *  instead of repeated, except the kept ones. */
export function readAll(dir: string, tail = 12000, keep: string[] = [], loaded = "",
  opts: { skip?: Set<string>; transform?: (name: string, text: string) => string } = {}): string {
  const rank = (name: string) => keep.indexOf(name); // -1 for the rest: they stay first, in name order
  const skipped: string[] = [];
  const extraSkipped: string[] = [];
  const known: string[] = [];
  const cache = new Map<string, string>();
  const files = list(dir).filter((p) => {
    const name = basename(p);
    if (opts.skip?.has(name)) { extraSkipped.push(name); return false; }
    if (!keep.includes(name) && (MEMORY_LOGS.has(name) || isMemoryArchive(name))) { skipped.push(name); return false; }
    if (loaded && !keep.includes(name)) {
      const text = readFileSync(p, "utf8");
      if (loaded.includes(text.trim())) { known.push(name); return false; }
      cache.set(p, text);
    }
    return true;
  });
  const parts = files.map((p) => {
    const name = basename(p);
    const raw = (cache.get(p) ?? readFileSync(p, "utf8")).trim();
    const text = opts.transform ? opts.transform(name, raw) : raw;
    return { name, text: `### ${name}\n${text}` };
  }).sort((a, b) => rank(a.name) - rank(b.name));
  const skippedAll = [...skipped, ...extraSkipped];
  const skipLabel = !extraSkipped.length ? "logs and archives" : skipped.length ? "logs, archives and judge-only files" : "judge-only files";
  const skipNote = (skippedAll.length ? `[not inlined (${skipLabel}): ${skippedAll.join(", ")}; read them in ${dir}]\n` : "")
    + (known.length ? `[in force, already in your user instructions (~/.claude/CLAUDE.md imports rules.md, where each starts with its path in brackets): ${known.join(", ")}; if you do not see them there, read them in ${dir} before you start]\n` : "");
  const joined = parts.map((x) => x.text).join("\n\n");
  if (joined.length <= tail) return skipNote + joined;
  const cut = joined.length - tail;
  const gone: string[] = [];
  let partly = "";
  let shown = "";
  let at = 0;
  for (const x of parts) {
    const end = at + x.text.length;
    if (end <= cut) gone.push(x.name);
    else if (at < cut) {
      partly = x.name;
      const room = end - cut;
      if (keep.includes(x.name)) {
        const more = `\n[… the rest of ${x.name} is cut; read ${join(dir, x.name)}]`;
        const head = x.text.slice(0, Math.max(0, room - more.length));
        shown = head.slice(0, Math.max(head.lastIndexOf("\n"), 0)) + more; // end on a whole line
      } else shown = x.text.slice(-room);
      shown += joined.slice(end, end + 2) + joined.slice(end + 2);
    }
    at = end + 2; // the blank line between two files
  }
  if (!partly) shown = joined.slice(-tail);
  const note = `[… cut to the last ${tail} of ${joined.length} characters; not shown: ${gone.join(", ") || "none"}${partly ? `; partly shown: ${partly}` : ""}; read them in ${dir}]`;
  return `${skipNote}${note}\n${shown}`;
}

/** The hub's daily journal files; agents may leave other notes in journal/ that sort after them by name. */
export const JOURNAL_DAY = /^\d{4}-\d{2}-\d{2}\.md$/;
/** Scheduler bookkeeping, about a third of the journal's lines and nothing an agent can act on: tasks parked, planned,
 *  requeued or handed between machines, routines queued or skipped, usage limits, daemon restarts, chat reconnects (a wait
 *  of 600 s is a rejected token, which someone must fix). Matched by wording, not by emoji alone: ↩️ also marks a card the judge sent back or an agent withdrew, ↻ a rerun with the owner's follow-up. */
const JOURNAL_NOISE = new RegExp("^- [\\d:]+ `[^`]*` (?:" + [
  "🅿️ \\S+ parked until", "🧭 \\S+ planned:", "♻️ (?:requeued|dropped the stale claim)", "💾 ",
  "↩️ (?:took back|收回|dropped the queued copy|删除 \\S+ 的排队副本|\\S+?[:：] ?(?:dropped this run|本次运行的结果不采用))",
  "⏰ (?:routine `[^`]*`(?: skipped:| →|: \\S+ supersedes)|\\S+ (?:wait over|等待结束))",
  "↻ \\S+ requeued \\(", "⏸ \\d", "🔄 daemon self-update", "🟢 daemon started", "\\S+ hit usage limit", "⚠️ (?:Discord|Slack) connection .*reconnecting in (?!600s)",
].join("|") + ")", "u");
export const recentJournal = (days = 2, tail = 3500) =>
  list(P("journal"), JOURNAL_DAY).slice(-days).map((p) => {
    const text = readFileSync(p, "utf8").split("\n").filter((l) => !JOURNAL_NOISE.test(l)).join("\n");
    if (text.length <= tail) return text;
    const end = text.slice(-tail);
    return end.slice(end.indexOf("\n") + 1) || end; // start on a whole line
  }).join("\n");

/** Compact per-task journal for a prompt: at most `days` days and `tail` chars, preferring lines about this task
 *  (repo / id / parent) plus the newest lines, followed by one pointer to the full journal folder. */
export function taskJournal(meta: Record<string, string>, days = 1, tail = 1500): string {
  const lines: string[] = [];
  for (const p of list(P("journal"), JOURNAL_DAY).slice(-days))
    for (const l of readFileSync(p, "utf8").split("\n")) if (l.trim() && !JOURNAL_NOISE.test(l)) lines.push(l);
  const keys = [meta.repo, meta.id, meta.parent].filter((k): k is string => !!k && k.length > 1);
  const chosen = new Set<number>();
  let used = 0;
  const pick = (i: number) => {
    if (chosen.has(i)) return;
    const cost = lines[i]!.length + 1;
    if (used + cost > tail) return;
    chosen.add(i); used += cost;
  };
  for (let i = 0; i < lines.length; i++) if (keys.some((k) => lines[i]!.includes(k))) pick(i);
  for (let i = lines.length - 1; i >= 0; i--) pick(i);
  const text = [...chosen].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
  return [text, `Full journal: ${P("journal")}`].filter(Boolean).join("\n");
}

const metaCache = new Map<string, { stamp: string; meta: Record<string, string> }>();
/** Front-matter of a decision file, cached by (mtimeMs, size): precedents() only needs the headers. */
function metaCached(p: string): Record<string, string> {
  let stamp = "-";
  try { const st = statSync(p); stamp = `${st.mtimeMs}:${st.size}`; } catch { return {}; }
  const hit = metaCache.get(p);
  if (hit?.stamp === stamp) return hit.meta;
  const meta = readDoc(p).meta;
  metaCache.set(p, { stamp, meta });
  return meta;
}
export function precedents(n = 30): string {
  // the latest answers, not the last file names: by name every P-… batch and D-C… card sorts after every D-0… card
  const at = (m: Record<string, string>) => m.answered ?? m.created ?? "";
  return list(P("decisions", "closed")).map((p) => metaCached(p))
    .filter((m) => !m.superseded_by && m.answered_by !== "system")
    .sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0)).slice(-n)
    .map((meta) => `- ${meta.id} [${meta.agent}] Q: ${meta.question}\n  → **${meta.answer}** (by ${meta.answered_by})`).join("\n");
}

/** The GitHub login `templates/config.toml` ships with. It is a real account, so signing "@your-github" pings a stranger
 *  on every comment an instance posts before its owner edits [owner] github. */
const TEMPLATE_GITHUB = "your-github";

export function signature(agent: string, host: string, cfg: Cfg) {
  const gh = (cfg.owner?.github ?? "").trim().replace(/^@/, "");
  const who = gh && gh !== TEMPLATE_GITHUB ? `@${gh}` : "its owner"; // no login → no mention at all
  return `🤖 [Noop](https://github.com/jinzhongjia/noop) (${agent}) · AI agent acting for ${who}`;
}

export function agentName(agent: string): string {
  const p = P("agents", agent, "profile.md");
  const m = existsSync(p) ? readFileSync(p, "utf8").match(/^Name:\s*(.+)$/m) : null;
  return m ? m[1].trim() : agent;
}

/** A prompt as a child's stdin, through a private file rather than a pipe. Bun writes a `Blob` stdin from the event
 *  loop, so a daemon busy in synchronous work (a sync scan of the data folder) leaves the pipe empty, and Claude's
 *  `-p` gives up after 3s without stdin ("Input must be provided ..."). A file is readable at once. Bun opens it during
 *  `spawn`, so call `done()` right after spawning: the child keeps its descriptor, the path disappears. */
export function promptStdin(text: string): { stdin: ReturnType<typeof Bun.file>; done: () => void } {
  const dir = join(HOME_DIR, "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `prompt-${crypto.randomUUID()}.txt`);
  writeFileSync(file, text, { mode: 0o600 });
  return { stdin: Bun.file(file), done: () => { try { rmSync(file, { force: true }); } catch {} } };
}
