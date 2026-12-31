// The chat assistant may PROPOSE a change to the fallback chains or to which CLIs take part; it never writes settings.
// A proposal becomes a decision card with the before/after chains. Only the owner's own answer "A" applies it: the daemon
// re-validates the patch stored on the card and saves it through saveSettings. B, ignore, or 24 h without an answer change nothing.
import { existsSync } from "node:fs";
import { AGENT_CLIS, type Cfg, type FallbackRole, type FallbackStep, FALLBACK_ROLES, L, P, cleanFallbackSteps, journal, list, loadConfig, nextId, normalizeWorkDirList, now, readDoc, roleChain, sanitizeWorkDirs, writeDoc } from "./core";
import { closeDecision, pickedLabels } from "./decisions";
import { fallbacksPatch, saveSettings } from "./server";

export const PROPOSAL_SOURCE = "brain:propose-model-config";
export const WORK_DIRS_PROPOSAL_SOURCE = "brain:propose-work-dirs";
export const PROPOSALS_PER_DAY = 5;
export const PROPOSAL_TTL_MS = 24 * 3600_000;

export type ProposalOp = { role?: string; steps?: unknown; cli?: string; enabled?: boolean; reason?: string };
export type WorkDirsProposalOp = { dirs?: unknown; host?: string; reason?: string };
type Patch = Partial<Record<FallbackRole, FallbackStep[]>>;

export const isProposalSource = (source?: string) => source === PROPOSAL_SOURCE || source === WORK_DIRS_PROPOSAL_SOURCE;

/** Normalized entries of a raw work_dirs list, or null when it is not an array. */
function rawWorkDirs(v: unknown): string[] | null {
  return Array.isArray(v) ? normalizeWorkDirList(v) : null;
}

const fmt = (c: FallbackStep[]) => c.map((s) => `${s.cli}/${s.model || "default"}`).join(" → ");
const mayRun = (c: FallbackStep[], which: (b: string) => unknown) => c.some((s) => which(s.cli));

/** The patch a proposal means, or why it is refused. Whitelist only: roles, CLIs, model ids, order, on/off. */
export function buildPatch(cfg: Cfg, op: ProposalOp, which: (b: string) => unknown = Bun.which): { patch: Patch } | { error: string } {
  const patch: Patch = {};
  if (op.role !== undefined) {
    if (!(FALLBACK_ROLES as string[]).includes(op.role)) return { error: `role must be one of ${FALLBACK_ROLES.join(", ")}` };
    if (!Array.isArray(op.steps) || op.steps.length > 6) return { error: "steps: 1 to 6 {cli, model} items" };
    for (const s of op.steps) if (!s || typeof s !== "object" || Object.keys(s).some((k) => k !== "cli" && k !== "model")) return { error: "each step takes only cli and model" };
    const clean = cleanFallbackSteps(op.steps, { uniqueCli: op.role === "execution" });
    if (!clean || clean.length !== op.steps.length) return { error: "a step has an unknown cli, an invalid model id, or repeats an earlier one" };
    const missing = clean.find((s) => !which(s.cli));
    if (missing) return { error: `${missing.cli} is not installed on this machine` };
    patch[op.role as FallbackRole] = clean;
  } else if (op.cli !== undefined) {
    if (typeof op.enabled !== "boolean") return { error: "enabled (true/false) required with cli" };
    if (!AGENT_CLIS.includes(op.cli)) return { error: `${op.cli} is not a known CLI` };
    if (op.enabled && !which(op.cli)) return { error: `${op.cli} is not installed on this machine` };
    for (const role of FALLBACK_ROLES) {
      const cur = roleChain(cfg, role);
      const has = cur.some((s) => s.cli === op.cli);
      const next = op.enabled ? (has ? cur : [...cur, { cli: op.cli, model: "" }]) : cur.filter((s) => s.cli !== op.cli);
      if (next.length === cur.length && has === op.enabled) continue;
      const clean = cleanFallbackSteps(next, { uniqueCli: role === "execution" });
      if (!clean) return { error: `${op.cli} is not a known CLI` };
      if (!mayRun(clean, which)) return { error: `turning ${op.cli} off would leave ${role} with no installed CLI` };
      patch[role] = clean;
    }
    if (!Object.keys(patch).length) return { error: `${op.cli} is already ${op.enabled ? "on" : "off"} in every chain` };
  } else return { error: "give role+steps, or cli+enabled" };
  return { patch };
}

/** Open (or refresh) the card for a proposal. Settings.json is not touched. */
export function proposeModelConfig(op: ProposalOp, host: string, cfg: Cfg = loadConfig(), which: (b: string) => unknown = Bun.which): Record<string, unknown> {
  const built = buildPatch(cfg, op, which);
  if ("error" in built) return { ok: false, error: built.error };
  const { patch } = built;
  const roles = Object.keys(patch).sort();
  const cards = list(P("decisions", "open")).map((p) => readDoc(p).meta);
  // an open card is never rewritten under the owner's finger: what they see is what an A applies
  const waiting = cards.find((m) => m.source === PROPOSAL_SOURCE && m.config_roles === roles.join(","));
  if (waiting) return { ok: false, error: `${waiting.id} already asks the owner about this; wait for their answer instead of proposing again` };
  const day = now().slice(0, 10);
  const today = [...cards, ...list(P("decisions", "closed")).map((p) => readDoc(p).meta)].filter((m) => isProposalSource(m.source) && (m.created ?? "").startsWith(day));
  if (today.length >= PROPOSALS_PER_DAY) return { ok: false, error: `at most ${PROPOSALS_PER_DAY} config proposals a day` };
  const id = nextId("D", P("decisions"));
  const before: Patch = Object.fromEntries(roles.map((r) => [r, roleChain(cfg, r as FallbackRole)]));
  const reason = String(op.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const lines = roles.map((r) => `- ${r}: ${fmt(roleChain(cfg, r as FallbackRole))}  ⇒  ${fmt(patch[r as FallbackRole]!)}`);
  const scope = L(
    `chat changes apply to the next message; execution (tasks, routines, PR review, reports), planner and judge apply to runs that start after this; runs in progress keep their chain.`,
    `chat 从下一条消息起生效；execution（任务、routine、PR 审查、报告）、planner、judge 只影响此后新启动的运行，运行中的不变。`);
  const body = `## Context\n${L("Chat assistant proposes", "聊天助手提议修改")}: ${op.cli ? `${op.enabled ? "turn on" : "turn off"} ${op.cli} (add/remove it in every chain)` : `${roles[0]} chain`}\n` +
    `${reason ? `${L("Reason", "理由")}: ${reason}\n` : ""}\n${lines.join("\n")}\n\n${L("Scope", "影响范围")}: ${scope}\n${L("Declining, ignoring or no answer in 24 h changes nothing.", "拒绝、忽略或 24 小时无回应都不会改动。")}\n`;
  const options = [L("A: apply this change", "A: 按此修改"), L("B: keep the current setup", "B: 保持现状")];
  writeDoc(P("decisions", "open", `${id}.md`), {
    id, agent: "chat", host, created: now(), source: PROPOSAL_SOURCE, question: L("Change fallback settings?", "修改 fallback 设置？"),
    recommendation: "", options: options.join(" | "), config_roles: roles.join(","), config_patch: JSON.stringify(patch), config_before: JSON.stringify(before), expires: new Date(Date.now() + PROPOSAL_TTL_MS).toISOString(),
  }, body);
  journal(host, `⚙️ ${id} config proposal opened (${roles.join(",")}); nothing changed until the owner answers A`);
  return { ok: true, card: id, note: "A decision card was opened for the owner. Nothing is changed until they approve it." };
}

/** Open a decision card proposing repo work_dirs (global or one host). Settings.json is not touched. */
export function proposeWorkDirs(op: WorkDirsProposalOp, host: string, cfg: Cfg = loadConfig(), knownHosts?: string[]): Record<string, unknown> {
  let targetHost: string | undefined;
  if (op.host !== undefined) {
    if (typeof op.host !== "string") return { ok: false, error: "host must be a machine name" };
    const h = op.host.trim();
    if (!/^[\w.-]{1,64}$/.test(h)) return { ok: false, error: "host must be a machine name" };
    if (knownHosts && knownHosts.length > 0 && !knownHosts.includes(h)) return { ok: false, error: `unknown host ${h} (${knownHosts.join(", ")})` };
    targetHost = h;
  }
  const scope = targetHost ? `host:${targetHost}` : "global";
  const clean = sanitizeWorkDirs(op.dirs, { allowEmpty: Boolean(targetHost) });
  if (!clean) return { ok: false, error: "invalid dirs: must be absolute or ~/... paths (max 8, no .., no system/sensitive/home-root directories); an empty array is allowed only to clear a host override" };
  let before: string[] | null;
  let hasOverride = false;
  if (targetHost) {
    hasOverride = Array.isArray(cfg.fleet?.host_work_dirs?.[targetHost]);
    before = hasOverride ? rawWorkDirs(cfg.fleet.host_work_dirs[targetHost]) : null;
    if (clean.length === 0 && !hasOverride) return { ok: false, error: `${targetHost} has no host-specific work_dirs override to clear` };
    if (hasOverride && JSON.stringify(clean) === JSON.stringify(before)) return { ok: false, error: `${targetHost} work_dirs already matches that list` };
  } else {
    before = rawWorkDirs(cfg.resources?.work_dirs) ?? [];
    if (JSON.stringify(clean) === JSON.stringify(before)) return { ok: false, error: "work_dirs already matches that list" };
  }
  const cards = list(P("decisions", "open")).map((p) => readDoc(p).meta);
  const waiting = cards.find((m) => m.source === WORK_DIRS_PROPOSAL_SOURCE && m.config_scope === scope);
  if (waiting) return { ok: false, error: `${waiting.id} already asks the owner about this; wait for their answer instead of proposing again` };
  const day = now().slice(0, 10);
  const today = [...cards, ...list(P("decisions", "closed")).map((p) => readDoc(p).meta)].filter((m) => isProposalSource(m.source) && (m.created ?? "").startsWith(day));
  if (today.length >= PROPOSALS_PER_DAY) return { ok: false, error: `at most ${PROPOSALS_PER_DAY} config proposals a day` };
  const id = nextId("D", P("decisions"));
  const patch = { kind: "work_dirs", ...(targetHost ? { host: targetHost } : {}), dirs: clean };
  const reason = String(op.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const beforeText = targetHost
    ? (hasOverride && before?.length ? before.join(", ") : L("(inherit global)", "(继承全局)"))
    : (before?.length ? before.join(", ") : L("(default ~/work)", "(默认 ~/work)"));
  const afterText = targetHost
    ? (clean.length ? clean.join(", ") : L("(inherit global)", "(继承全局)"))
    : clean.join(", ");
  const line = `- ${targetHost ?? "global"}: ${beforeText}  ⇒  ${afterText}`;
  const scopeText = L(
    "takes effect on new tasks/worktrees/terminal sessions/cleanup runs; does not move existing repos or delete directories",
    "对新任务/worktree/终端会话/清理任务生效；不会移动已有仓库或删除目录");
  const body = `## Context\n${L("Chat assistant proposes", "聊天助手提议修改")}: work_dirs\n` +
    `${reason ? `${L("Reason", "理由")}: ${reason}\n` : ""}\n${line}\n\n${L("Scope", "影响范围")}: ${scopeText}\n${L("Declining, ignoring or no answer in 24 h changes nothing.", "拒绝、忽略或 24 小时无回应都不会改动。")}\n`;
  const options = [L("A: apply this change", "A: 按此修改"), L("B: keep the current setup", "B: 保持现状")];
  writeDoc(P("decisions", "open", `${id}.md`), {
    id, agent: "chat", host, created: now(), source: WORK_DIRS_PROPOSAL_SOURCE, question: L("Change work_dirs settings?", "修改代码目录 (work_dirs)？"),
    recommendation: "", options: options.join(" | "), config_scope: scope, config_patch: JSON.stringify(patch),
    config_before: JSON.stringify(before), expires: new Date(Date.now() + PROPOSAL_TTL_MS).toISOString(),
  }, body);
  journal(host, `⚙️ ${id} work_dirs proposal opened (${scope}); nothing changed until the owner answers A`);
  return { ok: true, card: id, note: "A decision card was opened for the owner. Nothing is changed until they approve it." };
}

/** After the owner answered `id`: if it was a config proposal and they picked A, apply it. Returns what happened, or null for other cards. */
export async function applyApprovedConfig(id: string, host: string, which: (b: string) => unknown = Bun.which, cfg: Cfg = loadConfig(), at = Date.now()): Promise<string | null> {
  const f = P("decisions", "closed", `${id}.md`);
  if (!existsSync(f)) return null;
  const { meta } = readDoc(f);
  if (!isProposalSource(meta.source) || !meta.config_patch) return null;
  if (!/^owner/.test(meta.answered_by ?? "") || meta.config_applied) return null;
  const picks = pickedLabels(meta.options, meta.answer);
  if (picks.length !== 1 || picks[0] !== "A") return "not applied";
  if (meta.expires && Date.parse(meta.expires) <= at) return "not applied: the card expired";
  if (meta.source === WORK_DIRS_PROPOSAL_SOURCE) {
    let parsed: unknown;
    try { parsed = JSON.parse(meta.config_patch); } catch { return "not applied: card patch unreadable"; }
    if (!parsed || typeof parsed !== "object" || (parsed as any).kind !== "work_dirs") return "not applied: nothing valid in the patch";
    const patch = parsed as { kind?: unknown; host?: unknown; dirs?: unknown };
    let targetHost: string | undefined;
    if (patch.host !== undefined) {
      if (typeof patch.host !== "string" || !/^[\w.-]{1,64}$/.test(patch.host)) return "not applied: nothing valid in the patch";
      targetHost = patch.host;
    }
    const clean = sanitizeWorkDirs(patch.dirs, { allowEmpty: Boolean(targetHost) });
    if (!clean) return "not applied: nothing valid in the patch";
    let before: unknown;
    try { before = JSON.parse(meta.config_before ?? ""); } catch { return "not applied: card baseline unreadable"; }
    const cur = targetHost
      ? (Array.isArray(cfg.fleet?.host_work_dirs?.[targetHost]) ? rawWorkDirs(cfg.fleet.host_work_dirs[targetHost]) : null)
      : (rawWorkDirs(cfg.resources?.work_dirs) ?? []);
    if (JSON.stringify(cur) !== JSON.stringify(before)) return "not applied: work_dirs changed since this card was opened; ask again";
    await saveSettings(targetHost
      ? { fleet: { host_work_dirs: { [targetHost]: clean.length ? clean : null } } }
      : { resources: { work_dirs: clean } });
    const { body } = readDoc(f);
    writeDoc(f, { ...meta, config_applied: now() }, body);
    journal(host, `⚙️ ${id} owner approved: work_dirs ${targetHost ? `${targetHost}=${clean.join(", ") || "(inherits global)"}` : clean.join(", ")}`);
    return `applied work_dirs${targetHost ? ` (${targetHost})` : " (global)"}`;
  }
  let raw: unknown;
  try { raw = JSON.parse(meta.config_patch); } catch { return "not applied: card patch unreadable"; }
  const clean = fallbacksPatch(raw); // whitelist again: only known roles with valid CLIs and model ids
  const roles = Object.keys(clean);
  if (!roles.length || roles.some((r) => !clean[r])) return "not applied: nothing valid in the patch";
  // the world may have moved while the card was open: re-check what the proposal assumed
  const unusable = roles.find((r) => !mayRun(clean[r]!, which));
  if (unusable) return `not applied: no installed CLI left in the ${unusable} chain`;
  if (meta.config_before) {
    let before: Record<string, unknown> = {};
    try { before = JSON.parse(meta.config_before); } catch { return "not applied: card baseline unreadable"; }
    const changed = roles.find((r) => JSON.stringify(roleChain(cfg, r as FallbackRole)) !== JSON.stringify(before[r]));
    if (changed) return `not applied: the ${changed} chain changed since this card was opened; ask again`;
  }
  await saveSettings({ fallbacks: clean });
  const { body } = readDoc(f);
  writeDoc(f, { ...meta, config_applied: now() }, body);
  journal(host, `⚙️ ${id} owner approved: fallbacks ${roles.map((r) => `${r}=${fmt(clean[r]!)}`).join("; ")}`);
  return `applied ${roles.join(",")}`;
}

/** Proposals nobody answered within 24 h are closed by the system; nothing changes. */
export function expireConfigCards(at = Date.now()): string[] {
  const out: string[] = [];
  for (const p of list(P("decisions", "open"))) {
    const { meta } = readDoc(p);
    if (!isProposalSource(meta.source) || !meta.expires || Date.parse(meta.expires) > at) continue;
    if (closeDecision(meta.id, "expired (24 h without an answer, nothing changed)", "system")) out.push(meta.id);
  }
  return out;
}

/** True for an open or closed config proposal card: nobody but the owner may answer it. */
export const isConfigCard = (id: string) => ["open", "closed"].some((d) => existsSync(P("decisions", d, `${id}.md`)) && isProposalSource(readDoc(P("decisions", d, `${id}.md`)).meta.source));
