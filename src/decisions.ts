// Decisions: agent asks → AI judge (owner's precedents & principles) → only unprecedented taste calls reach the owner.
import { existsSync, statSync, unlinkSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  type Cfg, L, P, agentName, journal, list, newTask, nextId, now, precedents, readPolicies, readMemory, readDoc, readTail, roleChain, today, validOwnerRepo, writeDoc,
} from "./core";
import { notify } from "./notify";
import { pendingInbound } from "./server";
import { ask, codexSkillNames, unmentionSkills, type Result } from "./runner";
import { judgeMayDecide, retireParkedCopy } from "./autonomy";
import { isMergeCard, mergeHeadline, mergesPr } from "./waits";

/** A refreshed next-steps menu replaces the older unanswered one: the old card no longer says what the fleet
 *  would ask today (D-0014 and D-0015, same items three hours apart, both waited overnight). Close it by the system
 *  (`superseded_by`: no lesson, not an owner answer, never a precedent) and park its idle task in tasks/rejected
 *  without running it, so the blocked queue does not grow one dead task per refresh. */
function supersedeOlderMenus(newTaskId: string, keep: string) {
  for (const p of list(P("decisions", "open"))) {
    const { meta, body } = readDoc(p);
    if (meta.kind !== "menu" || meta.id === keep) continue;
    writeDoc(P("decisions", "closed", `${meta.id}.md`),
      { ...meta, answer: "superseded (refreshed)", answered_by: "system", answered: now(), superseded_by: keep },
      `${body}\n## Answer (system)\nsuperseded (refreshed): replaced by ${keep}, the menu ${newTaskId} raises; its options are stale.\n`);
    unlinkSync(p);
    for (const old of cardTasks(meta)) {
      const t = P("tasks", "blocked", `${old}.md`);
      if (old === newTaskId || !existsSync(t)) continue;
      const { meta: tm, body: tb } = readDoc(t);
      writeDoc(P("tasks", "rejected", `${old}.md`), { ...tm, approval: `superseded:${newTaskId}`, claimed_by: undefined },
        `${tb}\n\n## Note\nsuperseded by ${newTaskId}: a newer next-steps menu replaced this one.\n`);
      unlinkSync(t);
    }
  }
}

/** The same question text across runs differs only in spacing or the final mark ("…改哪几项？" / "…改哪几项?"). */
const questionKey = (s?: string) => (s ?? "").replace(/\s+/g, "").replace(/[?？!！。.]+$/, "");

/** Where a card's task came from, for cards opened before the card itself recorded it (D-0201, D-0001). */
const taskSource = (task?: string) => {
  if (!task) return "";
  for (const state of ["inbox", "active", "waiting", "blocked", "proposed", "done", "rejected"]) {
    const p = P("tasks", state, `${task}.md`);
    if (existsSync(p)) return readDoc(p).meta.source ?? "";
  }
  return "";
};

export function openDecision(task: Record<string, string>, res: Result, host: string): string {
  const opts = res.options?.length ? res.options : ["A: approve", "B: reject"];
  const open = list(P("decisions", "open")).map((p) => readDoc(p).meta);
  // One task, one card. A task that asks again (a resumed run, a re-plan, a judge send-back) used to open a
  // second card for the same question: T-0008 left both D-0008 and D-0007 open within ten minutes, and the
  // owner's list grew a duplicate nobody could tell apart from the real one. Refresh the open card instead.
  const prior = open.find((m) => m.task && m.task === task.id)
    // One question, one card — from the same routine. A weekly routine runs again long before the owner answers,
    // so its standing question comes from a new task each cycle and the per-task rule above never fires:
    // focus-check left D-0201 (2026-11-16) and D-0212 (2026-11-23) open with identical text, and uptime-watch left
    // D-0001 and D-0004. Refresh that card and list both runs, so one answer resumes both. The routine source must
    // match: two one-off tasks that both ask a generic "Merge?" about different work still get a card each.
    ?? (task.kind || !(task.source ?? "").startsWith("routine:") ? undefined : open.find((m) =>
      !m.kind && m.agent === task.agent && questionKey(m.question) !== "" && questionKey(m.question) === questionKey(res.question)
      && (m.source || taskSource(m.task)) === task.source));
  const id = prior?.id ?? nextId("D", P("decisions"));
  // A menu asks from a new idle task each round, so the per-task refresh above never fires: on 2026-11-19 five
  // menu cards (D-0003…D-0007) sat open at once, all asking "what next?", with five blocked tasks behind them.
  if (task.kind === "menu") supersedeOlderMenus(task.id, id);
  const tasks = prior ? [...new Set([...cardTasks(prior), task.id])] : [];
  const action = parseDirectAction(res.action);
  writeDoc(P("decisions", "open", `${id}.md`), {
    id, task: task.id, tasks: tasks.length > 1 ? tasks.join(",") : undefined, agent: task.agent, host,
    created: prior?.created ?? now(), source: task.source,
    question: res.question ?? "", recommendation: res.recommendation ?? "", options: opts.join(" | "),
    attachments: (res.attachments ?? []).join(" | ") || undefined,
    kind: task.kind === "menu" ? "menu" : undefined, about: Array.isArray(res.about) && res.about.length ? res.about.join(",") : undefined,
    action: action ? JSON.stringify(action) : undefined,
  }, `## Context\n${res.summary}\n\n## Options\n${opts.map((o) => `- ${o}`).join("\n")}\n`);
  return id;
}

export type DirectAction = {
  kind: "pr_merge";
  repo: string;
  pr: number;
  head: string;
  method?: "squash" | "merge" | "rebase";
  option?: string;
  done_after?: boolean;
};

/** Parse and validate a direct action stored on a card (meta object or raw action JSON/object). */
export function parseDirectAction(input: unknown): DirectAction | null {
  let raw: any = input;
  if (typeof input === "string") {
    try { raw = JSON.parse(input); } catch { return null; }
  } else if (input && typeof input === "object" && "action" in (input as Record<string, unknown>)) {
    const a = (input as Record<string, unknown>).action;
    if (typeof a === "string") { try { raw = JSON.parse(a); } catch { return null; } } else raw = a;
  }
  if (!raw || typeof raw !== "object" || raw.kind !== "pr_merge") return null;
  const repo = typeof raw.repo === "string" ? raw.repo : "";
  if (!validOwnerRepo(repo)) return null;
  const pr = raw.pr;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return null;
  const head = typeof raw.head === "string" ? raw.head : "";
  if (!/^[0-9a-f]{40}$/i.test(head)) return null;
  const method = raw.method === "squash" || raw.method === "merge" || raw.method === "rebase" ? raw.method : undefined;
  const option = typeof raw.option === "string" && raw.option.trim() ? raw.option.trim() : undefined;
  const done_after = typeof raw.done_after === "boolean" ? raw.done_after : undefined;
  return { kind: "pr_merge", repo, pr, head, ...(method ? { method } : {}), ...(option ? { option } : {}), ...(done_after !== undefined ? { done_after } : {}) };
}

const SLOWER = /变慢|性能代价|剩余代价|slowdown|performance regression|perf regression|\bslower\b/i;
// "main 自比", "main 两次相差" and "误差" are how agents write it
const NOISE = /A\/A|噪声|波动|(?<!各)自比|(?<!像素)误差[^。；\n]{0,6}\d|noise|main (?:against|vs\.?) main|main ?(?:再跑 ?\d|[测跑]两[次遍]|两[次遍](?:是|[测跑]|相?差))|两次 ?main ?相?差|main (?:自身|自己|对 ?main)/i;
const MEMORY = /内存|\bmemory\b|\bRSS\b/i;
const PICTURE = /\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/i;

/** Evidence a card must carry before the judge or the owner reads it. The agent names the kind in `about`; a question that
 *  itself speaks of a slowdown counts too. The rest of the text does not: over 336 cards "slower" stood in 44, most of them
 *  not asking about it. What a visible change is, no word tells: only `about` does. */
export function cardLacks(res: Pick<Result, "question" | "summary" | "options" | "attachments" | "about">): string[] {
  const about = Array.isArray(res.about) ? res.about : [];
  const text = [res.question, res.summary, ...(res.options ?? [])].join("\n");
  const lacks: string[] = [];
  if (about.includes("slower") || SLOWER.test(res.question ?? "")) {
    if (!NOISE.test(text)) lacks.push("how much main varies against itself (an A/A run), so the slowdown can be told from noise");
    if (!MEMORY.test(text)) lacks.push("the peak memory of main and of the change");
  }
  if (about.includes("visible") && new Set((res.attachments ?? []).filter((a) => PICTURE.test(a))).size < 2)
    lacks.push("two pictures of the same scene, before and after, as attachments");
  return lacks;
}

/** Give a new card back to its agent, before anyone reads it, when it lacks evidence. Once per task: the check may be wrong,
 *  and a card must never be lost to it. A refreshed card stays: the owner may be reading it. The task is parked already. */
export function returnIncomplete(id: string, task: Record<string, string>, res: Result, refreshed: boolean): string[] {
  const lacks = refreshed || task.card_returned || task.kind === "menu" || isReplyCard(task) ? [] : cardLacks(res);
  if (!lacks.length) return [];
  const t = P("tasks", "blocked", `${task.id}.md`);
  const { meta, body } = readDoc(t);
  writeDoc(t, { ...meta, card_returned: id }, body);
  closeDecision(id, `SENT BACK by the card check: the card lacks ${lacks.join("; ")}. Add it to the summary and ask again. ` +
    "If it cannot be had or does not apply, say so in the summary: the card goes through the second time.", "system");
  return lacks;
}

export const openCardIds = () => new Set(list(P("decisions", "open")).map((p) => readDoc(p).meta.id));

type Verdict = { verdict: "decided" | "sent_back" | "hold"; answer?: string; reason: string; cite?: string };

/** Cards from the Slack and Discord watches: their answer is posted outside on the owner's behalf, so the judge never picks it. */
export const isReplyCard = (meta: { source?: string }) => /^routine:(slack|discord)-watch$/.test(meta.source ?? "");

export async function judge(id: string, cfg: Cfg): Promise<Verdict | null> {
  if (cfg.judge?.enabled === false) return { verdict: "hold", reason: "judge disabled" };
  const { meta, body } = readDoc(P("decisions", "open", `${id}.md`));
  if (meta.kind === "menu") return { verdict: "hold", reason: "next-steps menu is always the owner's call" };
  if (meta.config_patch) return { verdict: "hold", reason: "a settings change: only the owner approves it" };
  if (isMergeCard(meta)) return { verdict: "hold", reason: "merge card is always the owner's call" };
  if (isReplyCard(meta)) return { verdict: "hold", reason: "reply card is always the owner's call" };
  if (!judgeMayDecide(cfg, meta.agent) && cfg.judge?.shadow === false) return { verdict: "hold", reason: "shadow judge disabled" };
  const shared = `You are the owner's JUDGE. You apply the owner's recorded taste and past rulings to questions raised by their AI agent fleet.
Decide one of:
- "decided": the owner has clearly answered this kind of question before (precedent or principle). Give the answer and cite where.
- "sent_back": the question is malformed, lacks info the agent could get itself, or is covered by policy the agent should just follow. Say what to do.
- "hold": it needs a genuinely new judgment call, is high-stakes/irreversible beyond precedent, or you are not confident. Wait for the human.
Be conservative: when in doubt, "hold". Never decide anything involving money, credentials, production data deletion, or messages committing the owner personally.

# Owner principles & profile
${readMemory("", { forJudge: true })}

# Fleet policy
${readPolicies()}

# Corrections the owner made to past judge rulings (highest priority)
${readTail(P("memory", "judge-feedback.md"), 6000) || "(none)"}

# Past decisions
${precedents(60) || "(none)"}

`;
  const usesCodex = roleChain(cfg, "judge").some((s) => s.cli === "codex");
  const prompt = `${usesCodex ? unmentionSkills(shared, codexSkillNames(P())) : shared}# Question ${id} from agent ${meta.agent} (task ${meta.task})
${meta.question}
Recommendation: ${meta.recommendation}
${body}

Always fill "answer" with the option/answer you would pick yourself, even when the verdict is "hold" (it is recorded to measure your accuracy; the owner still decides).
Reply with only a \`\`\`json block: {"verdict": "...", "answer": "...", "reason": "...", "cite": "D-xxxx or principle"}`;
  return ask(prompt, cfg, P("logs", "runs", `${id}-judge.log`));
}

/** Leading option letter(s)/number(s) of an answer ("B: merge…" → "B"; "1,3" → "1,3"; "A,B" → "A,B"); free text → whole text, lower-cased.
 *  A letter list ("A,B", "A，B") is read only when it is the whole answer: "B, a small fix first", "B，A 不行" and
 *  "A, I agree" are sentences whose pick is the first letter, not a pick of every letter before the first comma. */
export function choice(s: string | undefined): string {
  const t = (s ?? "").trim();
  const letters = t.match(/^([A-Za-z](?:\s*[,，]\s*[A-Za-z])+)\s*[.。!！]?$/);
  if (letters) return letters[1].replace(/\s/g, "").replace(/，/g, ",").toUpperCase();
  const m = t.match(/^([A-Za-z]|\d+(?:\s*[,，]\s*\d+)*)(?=$|[\s:：.)、,，])/);
  return m ? m[1].replace(/\s/g, "").replace(/，/g, ",").toUpperCase() : t.toLowerCase();
}

/** Option labels in the order offered ("A: x | B: y" → ["A","B"]; "1: x | 2: y" → ["1","2"]). Every option keeps its
 *  slot even when its label cannot be read ("A（推荐）：x" → the whole option, lower-cased), so mapping a pick by position
 *  never shifts onto the next option. */
function optionLabels(options: string | undefined): string[] {
  return (options ?? "").split(" | ").filter(Boolean).map((o) => choice(o));
}

/** Map one picked/recommended label onto the offered labels by position (numbers ↔ letters), leaving it alone if unknown. */
function mapLabel(labels: string[], p: string): string {
  if (labels.includes(p)) return p;
  if (/^\d+$/.test(p)) return labels[Number(p) - 1] ?? p; // numbers by position onto letter labels
  if (/^[A-Z]$/.test(p)) return labels[p.charCodeAt(0) - 65] ?? p; // letters by position onto numeric labels
  return p;
}

/** Labels an answer picks. Owners answer multi-item cards by position ("1,2,3") or with "全部"/"all" (every option),
 *  even when the options are labelled A/B/C — and sometimes the other way round. Map by position onto the offered
 *  labels so "1,2,3" against "A: … | B: … | C: …" means A,B,C, not an override of recommendation A. */
export function pickedLabels(options: string | undefined, answer: string | undefined): string[] {
  const t = (answer ?? "").trim();
  const labels = optionLabels(options);
  // only a whole-answer "all" ("全部", "all", "all of them"), not a sentence that happens to start with "all right…"
  if (/^(全部|全都|都做|all|everything)(\s*(of them|of these))?\s*[。.!！吧]*$/i.test(t)) return labels;
  const c = choice(t);
  if (!/^([A-Z](?:,[A-Z])*|\d+(?:,\d+)*)$/.test(c)) return [c]; // free text is one unknown token, not a comma list
  return [...new Set(c.split(",").map((p) => mapLabel(labels, p)))];
}

/** True when the answer picks the recommended option. A multi-select answer that includes it ("1,2,3" or "全部" with
 *  recommendation A/1) is an acceptance with extras, not an override. Both sides are mapped onto the offered labels. */
export function answerAccepts(options: string | undefined, recommendation: string | undefined, answer: string | undefined): boolean {
  const rec = choice(recommendation);
  if (!rec) return false;
  const labels = optionLabels(options);
  const picked = pickedLabels(options, answer);
  // a free-text recommendation is one token, like a free-text answer
  if (!/^([A-Z](?:,[A-Z])*|\d+(?:,\d+)*)$/.test(rec)) return picked.includes(rec);
  return rec.split(",").filter(Boolean).map((r) => mapLabel(labels, r)).every((r) => picked.includes(r));
}

/** True for a plain option pick like "A", "1", "A: merge" or the exact verbatim text of an offered option,
 *  without extra conditional instructions attached. */
export function isSimpleOptionReply(answer: string, options?: string): boolean {
  const t = (answer ?? "").trim();
  if (!t) return false;
  if (options) {
    const offered = options.split(" | ").map((o) => o.trim()).filter(Boolean);
    if (offered.some((o) => o.toLowerCase() === t.toLowerCase())) return true;
  }
  const m = t.match(/^(?:[A-Za-z]|\d+)\s*(?:[:：.)、]\s*(.*))?$/);
  if (!m) return false;
  const rest = (m[1] ?? "").trim();
  if (!rest) return true;
  if (/[,，;；\n]/.test(rest)) return false;
  if (/\b(?:but|also|and|then|first|instead|except|only|after|before|please|update|add|fix|remove|change|keep|wait)\b/i.test(rest)) return false;
  if (/(?:但是|但|并且|而且|然后|先|再|还要|另外|同时|顺便|不要|必须|记得)/.test(rest)) return false;
  return true;
}

export type DirectActionResult = { handled: boolean; completed?: boolean; summary?: string; error?: string };

/** Execute a card's direct PR-merge action when the owner answered with a simple option pick; 0 LLM wakeups. */
export async function tryDirectAction(id: string, answer: string, cfg: Cfg, host: string,
  execGh?: (args: string[]) => Promise<{ code?: number; exitCode?: number; out?: string; stdout?: string; err?: string; stderr?: string }>): Promise<DirectActionResult> {
  const closed = P("decisions", "closed", `${id}.md`);
  if (!existsSync(closed)) return { handled: false };
  const { meta } = readDoc(closed);
  const action = parseDirectAction(meta);
  if (!action) return { handled: false };
  if (!/^owner/.test(meta.answered_by ?? "") || meta.ignored === "yes") return { handled: false };
  if (!isSimpleOptionReply(answer, meta.options)) return { handled: false };
  const option = choice(action.option ?? "A");
  const picked = pickedLabels(meta.options, answer);
  if (picked.length !== 1 || picked[0] !== option) return { handled: false };
  const method = action.method ?? cfg.github?.default_merge_method ?? "squash";
  const args = ["pr", "merge", String(action.pr), "-R", action.repo, `--${method}`, "--match-head-commit", action.head];
  const timeoutMs = Number(cfg.github?.merge_timeout_ms) > 0 ? Number(cfg.github.merge_timeout_ms) : 30_000;
  let r: { code?: number; exitCode?: number; out?: string; stdout?: string; err?: string; stderr?: string };
  try {
    if (execGh) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ code: number; err: string }>((resolve) => {
        timer = setTimeout(() => resolve({ code: 1, err: "gh pr merge timed out" }), timeoutMs);
      });
      try { r = await Promise.race([execGh(args), timeout]); }
      finally { if (timer) clearTimeout(timer); }
    } else {
      const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
      let timedOut = false, timer: ReturnType<typeof setTimeout> | undefined, hardTimer: ReturnType<typeof setTimeout> | undefined;
      const timed = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          try { proc.kill("SIGTERM"); } catch {}
          hardTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000);
          hardTimer.unref?.();
          resolve();
        }, timeoutMs);
      });
      try {
        const [out, err] = await Promise.race([
          Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
          timed.then(() => ["", ""] as [string, string]),
        ]);
        if (!timedOut) await proc.exited;
        r = timedOut ? { code: 1, err: "gh pr merge timed out" } : { code: proc.exitCode ?? (typeof proc.exitCode === "number" ? proc.exitCode : 0), out, err };
      } finally {
        if (timer) clearTimeout(timer);
        if (hardTimer && !timedOut) clearTimeout(hardTimer);
      }
    }
  } catch (e) { r = { code: 1, err: e instanceof Error ? e.message : String(e) }; }
  const code = typeof r?.code === "number" ? r.code : typeof r?.exitCode === "number" ? r.exitCode : 0;
  if (code !== 0) {
    const error = String(r?.err ?? r?.stderr ?? r?.out ?? r?.stdout ?? "gh pr merge failed").trim() || `gh pr merge exited ${code}`;
    for (const tid of cardTasks(meta)) {
      const f = P("tasks", "inbox", `${tid}.md`);
      if (!existsSync(f)) continue;
      const { meta: tm, body: tb } = readDoc(f);
      writeDoc(f, { ...tm, gate_override: id }, `${tb}\n\n## Direct merge failed (${id})\n\`gh pr merge\` failed: ${error}\nThe PR was not merged. Resolve the problem and continue; the owner's approval (${id}) still applies.\n`);
    }
    return { handled: false, error };
  }
  const summary = `merged ${action.repo}#${action.pr} at ${action.head.slice(0, 9)} (--${method})`;
  const tasks = cardTasks(meta);
  const doneAfter = action.done_after !== false;
  for (const tid of tasks) {
    const f = P("tasks", "inbox", `${tid}.md`);
    if (!existsSync(f)) continue;
    const { meta: tm, body: tb } = readDoc(f);
    if (doneAfter) {
      writeDoc(P("tasks", "done", `${tid}.md`), { ...tm, claimed_by: undefined, status: "done", finished: now(), gate_override: undefined },
        `${tb}\n\n## Run ${now()} · ${host} · direct-merge\n**done** — ${summary}\n`);
      unlinkSync(f);
      journal(host, `✅ ${tid} ${summary}`);
    } else {
      writeDoc(f, { ...tm, gate_override: tm.gate_override ?? id },
        `${tb}\n\n## Direct merge (${id})\n${summary}\nThe PR is already merged. Do not merge it again; continue with the post-merge steps.\n`);
      journal(host, `✅ ${tid} ${summary}; continuing with post-merge steps`);
    }
  }
  return { handled: true, completed: doneAfter, summary };
}

/** Owner answered: score the judge's shadow answer and, when the owner overrode the agent's recommendation, keep a lesson. */
function learn(meta: Record<string, string>, answer: string, by: string): Record<string, string | undefined> {
  if (!/^owner/.test(by)) return {};
  const extra: Record<string, string | undefined> = {};
  if (meta.shadow_verdict && meta.shadow_answer) extra.shadow_agree = choice(meta.shadow_answer) === choice(answer) ? "yes" : "no";
  if (meta.recommendation && meta.kind !== "proposals" && !answerAccepts(meta.options, meta.recommendation, answer)) {
    extra.overrode_recommendation = "yes";
    const f = P("memory", "lessons.md");
    if (!existsSync(f)) writeFileSync(f, "# Lessons learned (auto-appended by agents)\n\n");
    appendFileSync(f, `- ${today()} ${meta.id} [${meta.agent}] Q「${meta.question}」: agent recommended「${meta.recommendation}」, owner chose **${answer}**` +
      `${meta.shadow_answer ? ` (judge would have said「${meta.shadow_answer}」)` : ""}\n`);
  }
  return extra;
}

/** The full text of the option(s) the answer picks, so the resumed agent acts on what the option says, not on the
 *  letter read against the question (D-1180: "接受…？" answered "A", where A was "不接受"). Free-text answers add nothing. */
export function chosenOptions(options: string | undefined, answer: string): string {
  const opts = (options ?? "").split(" | ").filter(Boolean);
  const picks = pickedLabels(options, answer);
  const lines = picks.map(p => opts.find(o => choice(o) === p)).filter((o): o is string => !!o);
  if (!lines.length) return "";
  return `Chosen option (act on this text, not on the letter or the question's wording; re-read it before any ` +
    `approve, request-changes, merge, close or publish):\n${lines.map(l => `> ${l}`).join("\n")}\n`;
}

/** Tasks a card resumes: a supervisor card covers several tasks that share one cause. */
const cardTasks = (meta: Record<string, string>) => (meta.tasks || meta.task || "").split(",").filter(Boolean);

function duplicateSupervisorWaits(card: Record<string, string>) {
  const duplicates = new Map<string, string>();
  if (!card.supervisor_cause || !card.tasks) return duplicates;
  const groups = new Map<string, { id: string; created: string }[]>();
  for (const id of new Set(cardTasks(card))) {
    const path = P("tasks", "blocked", `${id}.md`);
    let doc: ReturnType<typeof readDoc>;
    try { doc = readDoc(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const { meta, body } = doc;
    if (meta.decision !== card.id || !meta.source?.startsWith("routine:") || meta.wait_kind !== "human" ||
        !meta.waiting_on || meta.origin || meta.parent || meta.children || meta.kind ||
        meta.approval || meta.resumes || meta.gate_override ||
        !meta.finished || !meta.claimed_by || !meta.cli_used) continue;

    const runHeader = `\n\n## Run ${meta.finished} · ${meta.claimed_by} · ${meta.cli_used}\n**waiting** — `;
    const runStart = body.lastIndexOf(runHeader);
    if (runStart < 0) continue;

    const key = JSON.stringify([
      meta.source, meta.agent, meta.host, meta.claimed_by, meta.requires || "", meta.prefer, meta.cli, meta.repo,
      meta.waiting_on, meta.wait_check, meta.wait_check_base, body.slice(0, runStart).trim(),
    ]);
    const group = groups.get(key) ?? [];
    group.push({ id, created: meta.created ?? "" });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = group.find(({ id }) => id === card.task) ?? group.sort(
      (a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id),
    )[0];
    for (const task of group) if (task !== keep) duplicates.set(task.id, keep.id);
  }
  return duplicates;
}

function retireDuplicateWait(path: string, keep: string | undefined): boolean {
  if (!keep) return false;
  try { retireParkedCopy(path, keep); return true; }
  catch { return false; }
}

/** Close a decision and put its task back in the inbox with the answer appended. */
export function closeDecision(id: string, answer: string, by: string, note = ""): boolean {
  const src = P("decisions", "open", `${id}.md`);
  if (!existsSync(src)) return false;
  const { meta, body } = readDoc(src);
  const duplicates = duplicateSupervisorWaits(meta);
  writeDoc(P("decisions", "closed", `${id}.md`), { ...meta, answer, answered_by: by, answered: now(), ...learn(meta, answer, by) },
    `${body}\n## Answer (${by})\n${answer}\n${note}`);
  unlinkSync(src);
  for (const task of cardTasks(meta)) {
  const t = P("tasks", "blocked", `${task}.md`);
  if (existsSync(t)) {
    if (retireDuplicateWait(t, duplicates.get(task))) continue;
    const { meta: tm, body: tb } = readDoc(t);
    // the owner answered the question the gate raised: unlock it for that run; the agent reads the answer and
    // only acts if the answer says so (no keyword matching on the owner's words). Supervisor cards never open a gate.
    const gated = /^owner/.test(by) && !meta.supervisor_cause;
    writeDoc(P("tasks", "inbox", `${task}.md`),
      { ...tm, claimed_by: undefined, status: undefined, resumes: id, gate_override: gated ? id : undefined },
      `${tb}\n\n## Decision ${id} (${by})\nQ: ${meta.question}\nA: **${answer}**\n${chosenOptions(meta.options, answer)}Continue the task accordingly.\n`);
    unlinkSync(t);
  }
  }
  return true;
}

/** This run carries out the owner's own answer to a card: when it fails for good, they must hear that nothing happened. */
export function ownerAnswered(task: { resumes?: string }): boolean {
  const f = task.resumes ? P("decisions", "closed", `${task.resumes}.md`) : "";
  if (!f || !existsSync(f)) return false;
  const d = readDoc(f).meta;
  return /^owner/.test(d.answered_by ?? "") && d.ignored !== "yes";
}

/** A menu task resumed by the owner's own pick: its followups are the items the owner chose, not new proposals.
 *  A skipped card (ignored) leaves the choice to the agent, so it does not count. */
export function ownerPickedMenu(task: Record<string, string>): boolean {
  if (task.kind !== "menu" || !task.resumes) return false;
  const f = P("decisions", "closed", `${task.resumes}.md`);
  if (!existsSync(f)) return false;
  const d = readDoc(f).meta;
  return d.kind === "menu" && d.task === task.id && /^owner/.test(d.answered_by ?? "") && d.ignored !== "yes";
}

/** The answer that sets a card aside: the owner skipped it (often just forgot to pick); it is not a rejection. */
export const IGNORE = "忽略";

/** Owner set the card aside: close it (no lesson: not a choice between the options) and hand the call back to the agent.
 * Ignoring never abandons the task (T-0575): the owner often ignores a card because they answered in chat instead. */
export function ignoreDecision(id: string, by: string): boolean {
  const src = P("decisions", "open", `${id}.md`);
  if (!existsSync(src)) return false;
  const { meta, body } = readDoc(src);
  const duplicates = duplicateSupervisorWaits(meta);
  writeDoc(P("decisions", "closed", `${id}.md`), { ...meta, answer: IGNORE, answered_by: by, answered: now(), ignored: "yes" },
    `${body}\n## Answer (${by})\n${IGNORE}: the owner skipped this card without choosing. Not a rejection; the agent decides. Do not ask it again.\n`);
  unlinkSync(src);
  for (const task of cardTasks(meta)) {
  const t = P("tasks", "blocked", `${task}.md`);
  if (existsSync(t)) {
    if (retireDuplicateWait(t, duplicates.get(task))) continue;
    const { meta: tm, body: tb } = readDoc(t);
    // no gate_override: skipping a card never authorises a gated action (merge, release, external message)
    writeDoc(P("tasks", "inbox", `${task}.md`), { ...tm, claimed_by: undefined, status: undefined, resumes: id },
      `${tb}\n\n## Decision ${id} (${by})\nQ: ${meta.question}\nA: **${IGNORE}** — the owner skipped this card without choosing; it is NOT a rejection and NOT a reason to stop. ` +
      `First check the chat after the card: the owner may have answered there in their own words; follow that. Otherwise decide yourself ` +
      `(usually the recommendation) within the autonomy policy. A gated step (merge, release, public API, external message) stays undone: ` +
      `finish everything else and report it as pending, without sending the same card again.\n`);
    unlinkSync(t);
  }
  }
  return true;
}

/** Why an agent may not withdraw this card, or null when it may. Only a plain question an agent asked can be taken back:
 *  a reply card speaks for the owner, a menu is always the owner's call, and a stall card covers other agents' tasks. */
export function withdrawRefusal(id: string, reason: string): string | null {
  if (!/^D-[A-Z]?\d+$/.test(id)) return `${id || "(no id)"} is not a decision card`;
  if (!reason.trim()) return "give a one-line reason: the owner and the task that asked both read it";
  const open = P("decisions", "open", `${id}.md`), closed = P("decisions", "closed", `${id}.md`);
  if (!existsSync(open)) {
    if (!existsSync(closed)) return `no such decision: ${id}`;
    const { answer, answered_by, withdrawn } = readDoc(closed).meta;
    return withdrawn ? `${id} was already withdrawn` : `${id} was already answered by ${answered_by}: ${answer}; follow that answer`;
  }
  if (pendingInbound().some((r) => r.id === id)) return `the owner's answer to ${id} just came in; the task gets it within a minute`;
  const { meta } = readDoc(open);
  if (isReplyCard(meta)) return `${id} is a Slack/Discord reply card: only the owner closes it`;
  if (meta.kind === "menu") return `${id} is a next-steps menu: only the owner closes it`;
  if (meta.supervisor_cause) return `${id} is a stall card for several tasks: only the owner closes it`;
  return null;
}

/** Take back a card nobody needs to answer any more (its PR was merged, closed or replaced): D-H0165 stayed open after its
 *  PR was closed as a duplicate, and the owner answered it with "why was it closed?". Not an answer: closed by the system
 *  (no lesson, no score, never a precedent), and the task wakes with the reason but without `gate_override`, so nothing
 *  the card asked about is approved. Returns why it was refused, or null once withdrawn. */
export function withdrawDecision(id: string, reason: string, by: string): string | null {
  const no = withdrawRefusal(id, reason);
  if (no) return no;
  const why = reason.replace(/\s+/g, " ").trim();
  const src = P("decisions", "open", `${id}.md`);
  const { meta, body } = readDoc(src);
  writeDoc(P("decisions", "closed", `${id}.md`), { ...meta, answer: `withdrawn: ${why}`, answered_by: "system", answered: now(), withdrawn: "yes", withdrawn_by: by },
    `${body}\n## Withdrawn (${by})\n${why}\nThe owner did not answer this card.\n`);
  unlinkSync(src);
  for (const task of cardTasks(meta)) {
    const t = P("tasks", "blocked", `${task}.md`);
    if (!existsSync(t)) continue;
    const { meta: tm, body: tb } = readDoc(t);
    writeDoc(P("tasks", "inbox", `${task}.md`), { ...tm, claimed_by: undefined, status: undefined, resumes: id, gate_override: undefined },
      `${tb}\n\n## Decision ${id} withdrawn (${by})\nQ: ${meta.question}\nWithdrawn before the owner answered: **${why}**\n` +
      `This is not an answer and approves nothing: a gated step (merge, release, external message) stays undone. Check the current state first. ` +
      `Return done if nothing is left to do; ask a new card only for something that still needs the owner.\n`);
    unlinkSync(t);
  }
  return null;
}

/** Withdrawn, and neither answered by the owner nor put back by another host's copy since. */
export const isWithdrawn = (id: string) => {
  const closed = P("decisions", "closed", `${id}.md`);
  return !existsSync(P("decisions", "open", `${id}.md`)) && existsSync(closed) && !!readDoc(closed).meta.withdrawn;
};

/** Send a withdrawal to the hub. `commit` fails on a lost race (the pull inside it took the other version) or an unreachable
 *  hub. Returns why the card is not withdrawn after all, or null. */
export async function commitWithdrawal(id: string, reason: string, by: string, commit: () => Promise<boolean>): Promise<string | null> {
  for (let tries = 0; !(await commit()); tries++) {
    const closed = P("decisions", "closed", `${id}.md`);
    const meta = existsSync(closed) ? readDoc(closed).meta : undefined;
    if (!meta?.withdrawn) return `${id} was answered meanwhile (${meta?.answer ?? "see the card"}); follow that answer`;
    if (isWithdrawn(id)) return null; // unreachable: this machine's daemon sends it with its next commit
    // the other side only touched the card (the stamp of the judge or the notice) and brought it back: withdraw that copy too
    const no = tries < 3 ? withdrawDecision(id, reason, by) : `${id} keeps changing; try again in a minute`;
    if (no) return no;
  }
  return null;
}

/** The line in the chat that closes the card there (`withdrawn`: the apps stop offering its options). No push: there is nothing to do. */
export const tellWithdrawn = (id: string, reason: string, cfg: Cfg) =>
  notify(L(`Withdrew ${id}, no answer needed: ${reason}`, `已撤回 ${id}，不用再回答：${reason}`), cfg, { kind: "system", ref: id, quiet: true, withdrawn: reason });

/** Owner corrected an answer they just gave: update the closed card and put the task back in the queue with the correction on top. */
export function amendDecision(id: string, text: string, by: string): string | null {
  const d = P("decisions", "closed", `${id}.md`);
  if (!existsSync(d)) return null;
  const { meta: dm, body: db } = readDoc(d);
  const tid = dm.task;
  if (!tid) return null;
  for (const dir of ["inbox", "active", "waiting", "blocked", "done"]) {
    const t = P("tasks", dir, `${tid}.md`);
    if (!existsSync(t)) continue;
    const { meta, body } = readDoc(t);
    const note = `\n\n## Owner correction to ${id} (${by}) — overrides the answer above\n${text}\n${chosenOptions(dm.options, text)}Do not act on the earlier answer where this contradicts it.\n`;
    // a parent parked on its followups stays there and reads the correction when they are done
    if (dir === "active" || (dir === "waiting" && meta.children)) writeDoc(t, { ...meta, gate_override: undefined }, body + note);
    else {
      writeDoc(P("tasks", "inbox", `${tid}.md`), { ...meta, claimed_by: undefined, status: undefined, gate_override: undefined, wake_at: undefined, wait_kind: undefined, wait_ready: undefined }, body + note);
      if (dir !== "inbox") unlinkSync(t);
    }
    const nextMeta: Record<string, string | undefined> = {
      ...dm,
      answer: text,
      answered_by: by,
      answered: now(),
      amended: "yes",
      ignored: undefined,
      shadow_agree: undefined,
      overrode_recommendation: undefined,
    };
    if (/^owner/.test(by)) {
      if (dm.shadow_verdict && dm.shadow_answer) nextMeta.shadow_agree = choice(dm.shadow_answer) === choice(text) ? "yes" : "no";
      if (dm.recommendation && dm.kind !== "proposals" && !answerAccepts(dm.options, dm.recommendation, text)) {
        nextMeta.overrode_recommendation = "yes";
      }
    }
    writeDoc(d, nextMeta, `${db}\n## Owner correction (${by})\n${text}\n`);
    return tid;
  }
  return null;
}

/** Send a decided-by-judge question back to the agent. */
export function sendBack(id: string, reason: string) {
  closeDecision(id, `SENT BACK by judge: ${reason}`, "judge");
}

export async function routeDecision(id: string, cfg: Cfg, host: string, judged: Verdict | null | Promise<Verdict | null> = judge(id, cfg)) {
  let v = await judged;
  const f = P("decisions", "open", `${id}.md`);
  if (!existsSync(f)) return; // answered or withdrawn while the judge read it
  let { meta, body } = readDoc(f);
  // Every judge run is recorded (hold included) so closeDecision can score it against the owner's answer, except
  // cards the judge never actually considered (menus, config patches, merge/reply cards, disabled shadow judge).
  const skipped = meta.kind === "menu" || !!meta.config_patch || isMergeCard(meta) || isReplyCard(meta)
    || (!judgeMayDecide(cfg, meta.agent) && cfg.judge?.shadow === false);
  if (!skipped && cfg.judge?.enabled !== false) {
    meta = { ...meta, shadow_verdict: v?.verdict ?? "error", shadow_answer: v?.answer ?? (v?.verdict === "sent_back" ? `SENT BACK: ${v.reason}` : "") };
    writeDoc(f, meta, body); // persisted before any close below reads it back
  }
  if (v && !judgeMayDecide(cfg, meta.agent) && v.verdict !== "hold") { // shadow mode: record, but ask the owner
    journal(host, `👤 shadow-judge on ${id}: would ${v.verdict} "${v.answer ?? v.reason}"`);
    v = { verdict: "hold", reason: L(`Onboarding period, the judge thinks: ${v.verdict === "decided" ? v.answer : "send back: " + v.reason}`, `学习期，judge 认为：${v.verdict === "decided" ? v.answer : "应退回: " + v.reason}`) };
  }
  const merges = v?.verdict === "decided" && mergesPr(`${v.answer}\n${chosenOptions(meta.options, v.answer ?? "")}`);
  if (v && v.verdict !== "hold" && (merges || isMergeCard(meta))) { // the judge's answer cannot click merge: hold for the owner
    journal(host, L(`👤 ${id} is a merge card, the judge does not answer it (the judge thinks: ${v.answer ?? v.reason})`, `👤 ${id} 是合并卡，judge 不代答（judge 认为：${v.answer ?? v.reason}）`));
    v = { verdict: "hold", reason: "merge card" };
  }
  if (v && v.verdict !== "hold" && isReplyCard(meta)) { // the reply goes out for the owner: only the owner picks it (T-13840, T-16683)
    journal(host, L(`👤 ${id} is a Slack/Discord reply card, the judge does not answer it (the judge thinks: ${v.answer ?? v.reason})`, `👤 ${id} 是 Slack/Discord 代答卡，judge 不代答（judge 认为：${v.answer ?? v.reason}）`));
    v = { verdict: "hold", reason: "reply card" };
  }
  if (v && v.verdict !== "hold" && meta.config_patch) v = { verdict: "hold", reason: "settings change" }; // the judge never approves a change to the fleet's own settings
  if (v?.verdict === "decided" && v.answer) {
    closeDecision(id, v.answer, "judge", `Reason: ${v.reason} (cite: ${v.cite ?? "-"})`);
    journal(host, `⚖️ judge decided ${id}: ${v.answer} (${v.cite ?? v.reason})`);
    return;
  }
  if (v?.verdict === "sent_back") {
    sendBack(id, v.reason);
    journal(host, `↩️ judge sent back ${id}: ${v.reason}`);
    return;
  }
  // hold → ask the human
  const opts = (meta.options ?? "").split(" | ").filter(Boolean);
  const menu = meta.kind === "menu";
  const context = body.match(/## Context\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim() ?? "";
  const text = menu ? [
    L(`*${id}* · ${agentName(meta.agent)}: the team is idle, what should come next?`, `*${id}* · ${agentName(meta.agent)}：团队空闲了，下一步做哪些？`),
    ...opts.map((o) => `${o}`),
    L(`Recommended: *${meta.recommendation || "-"}*`, `建议：*${meta.recommendation || "-"}*`),
    L(`Reply \`${id} 1,3\` (several allowed) or \`${id} <other instructions>\``, `回复 \`${id} 1,3\`（可多选）或 \`${id} <其他指示>\``),
  ].join("\n") : [
    // the card already shows the id, the agent and the options as buttons: the question, then the agent's account of
    // what is at stake (what the PR changes, what each choice means). The judge's reason for asking is not news to the owner.
    isMergeCard(meta) ? mergeHeadline([meta.question ?? "", context, ...opts].join("\n")) : "",
    linkRefs(meta.question ?? "", meta.task, [context, ...opts].join("\n")),
    context ? `\n${linkRefs(context, meta.task, [meta.question ?? "", ...opts].join("\n"))}` : "",
    // the app marks this option 推荐 (and drops the line); chat channels show it as written
    meta.recommendation ? L(`\nRecommended: *${meta.recommendation}*`, `\n建议：*${meta.recommendation}*`) : "",
  ].filter(Boolean).join("\n");
  const ids = await notify(text, cfg, { kind: menu ? "menu" : "decision", ref: id, options: opts,
    attachments: (meta.attachments ?? "").split(" | ").filter(Boolean), from: `${agentName(meta.agent)}@${meta.host}`,
    ...(menu ? {} : { brief: { tag: "decide" as const } }) });
  if (!existsSync(f)) return; // answered or withdrawn while the notice went out: do not bring the card back
  writeDoc(f, { ...meta, held: now(), notified: ids.join(",") }, body);
  journal(host, `📨 ${id} held for owner: ${meta.question}`);
}

/** Owner overrides a judge ruling: `D-0007 override <new answer>` → feedback memory + redo task. */
export function overrideJudge(id: string, answer: string, src: string, host: string): boolean {
  const f = P("decisions", "closed", `${id}.md`);
  if (!existsSync(f)) return false;
  const { meta, body } = readDoc(f);
  if (meta.answered_by !== "judge") return false;
  writeDoc(f, { ...meta, answer, answered_by: `owner-override(${src})`, overridden_judge: meta.answer }, body + `\n## Owner override\n${answer}\n`);
  const fb = P("memory", "judge-feedback.md");
  if (!existsSync(fb)) writeFileSync(fb, "# Owner corrections to judge rulings\n\n");
  appendFileSync(fb, `- ${today()} ${id}: Q「${meta.question}」judge said「${meta.answer}」→ owner: **${answer}**\n`);
  newTask(`Redo per owner override of ${id}`, `Judge answered "${meta.answer}" but the owner overrode it:\n\n**${answer}**\n\nOriginal question: ${meta.question}\nRelated task: ${meta.task}. Adjust/revert the earlier work accordingly.`,
    { agent: meta.agent, priority: "high", source: `override:${id}` });
  journal(host, `🔁 owner overrode judge on ${id}: ${answer}`);
  return true;
}

export const recentJudgeIds = () =>
  new Set(list(P("decisions", "closed")).map((p) => { let m = 0; try { m = statSync(p).mtimeMs; } catch {} return { p, m }; })
    .sort((a, b) => b.m - a.m).slice(0, 30).map(({ p }) => readDoc(p).meta)
    .filter((m) => m.answered_by === "judge").map((m) => m.id));

/**
 * "#747" / "nsh #747" → a Markdown link to that PR/issue, so every reference is clickable.
 * The repository comes from GitHub links in the text or `context` (the decision's other text and options),
 * matched by name, else from the task's checkout.
 */
export function linkRefs(text: string, taskId?: string, context = ""): string {
  const seen = new Map<string, string>(); // repo name → owner/repo
  for (const m of `${text}\n${context}`.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/\d+/g))
    seen.set(m[2].toLowerCase(), `${m[1]}/${m[2]}`);
  let fallback: string | null | undefined;
  const slugOf = (name?: string) => (name && seen.get(name.toLowerCase()))
    || (fallback === undefined ? (fallback = repoSlug(taskId) ?? (seen.size === 1 ? [...seen.values()][0] : null)) : fallback);
  return text
    // "owner/repo#12" names its repository outright
    .replace(/(^|[^\w\/\[#])([\w.-]+\/[\w.-]+)#(\d+)\b/g, (_, pre: string, slug: string, n: string) => `${pre}[${slug}#${n}](https://github.com/${slug}/pull/${n})`)
    .replace(/(^|[^\w\/\[#])(?:([\w.-]+)( ?))?#(\d+)\b/g, (all, pre: string, name: string | undefined, sp: string, n: string) => {
      const named = !!name && seen.has(name.toLowerCase());
      // "other-repo#3" for a repository not seen here: unknown, left as is ("PR#3" is not a repository)
      if (name && !named && !sp && !/^(pr|issue)s?$/i.test(name)) return all;
      const slug = slugOf(named ? name : undefined);
      if (!slug) return all;
      return `${pre}${name && !named ? name + sp : ""}[${named ? `${name}#${n}` : `#${n}`}](https://github.com/${slug}/pull/${n})`;
    });
}

function repoSlug(taskId?: string): string | null {
  if (!taskId) return null;
  for (const st of ["active", "waiting", "inbox", "done", "blocked"]) {
    const f = P("tasks", st, `${taskId}.md`);
    if (!existsSync(f)) continue;
    const repo = (readDoc(f).meta.repo ?? "").replace(/^~/, homedir());
    if (!repo || !existsSync(repo)) return null;
    const r = Bun.spawnSync(["git", "-C", repo, "remote", "get-url", "origin"], { stdout: "pipe" });
    return r.stdout.toString().trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?$/)?.[1] ?? null;
  }
  return null;
}
