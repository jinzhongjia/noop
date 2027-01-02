// GitHub PRs workspace engine (runs on primary host):
// - Single batched GraphQL fetch across configured repos + author:@me + review-requested:@me (zero REST loops).
// - Authoritative review status from real GitHub reviews + trusted local `reviews/` ledger (never trusts spoofable labels).
// - Extracts Public API change & zero-regression performance signals from both the ledger and PR body.
// - Owner explicit merge pinned to `--match-head-commit` (never blocked on pending CI) + auto-withdraws pure merge cards.
// - Owner state override (GitHub review/comment + label sync + local ledger entry so sweeps never flip it back).
// - Token-saving agent dispatch for conflicts (zero-token git merge-tree preflight + T-16383 hold-until-merged),
//   stale Request Changes (>7d follow-up / close evaluation), review, and CI fixes.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  PrActionKind,
  PrCheck,
  PrItem,
  PrLedgerEntry,
  PrLinkedTask,
  PrMergeMethod,
  PrOp,
  PrPrivateReport,
  PrReviewComment,
  PrReviewSource,
  PrReviewStatus,
  PrRiskFlags,
  PrSnapshot,
  PrStoryItem,
} from "../app/prs";
import { prExcerpt, sortPrs, STALE_RC_DAYS } from "../app/prs";
import { parseTaskBody } from "../cloud/src/tools";
import { type Cfg, L, P, _commitPush, validOwnerRepo, hostName, journal, list, loadConfig, locked, newTask, now, readDoc, which, writeDoc } from "./core";
import { githubStarved } from "./github";
import { agentMergeRepos } from "./merge";
import { mergeCardPrs } from "./waits";
import { localCheckout, workspaceRoot } from "./workspaces";
import { spawnBounded } from "./spawn";

import { ledgerPath, parseReviewLedger, detectBodyRisks, shaMatches } from "./pr-ledger";
import { buildPrGraphqlQueries, normalizeCi, normalizePrNode, resetPrLinksCache, resolveReviewStatus, scanLocalPrLinks } from "./pr-graphql";
export * from "./pr-ledger";
export * from "./pr-graphql";

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const repoOk = (r: string): boolean => validOwnerRepo(r);
const MERGE_METHODS = new Set<PrMergeMethod>(["squash", "merge", "rebase"]);
const REFRESH_COOLDOWN_MS = 15_000;
const AUTO_REFRESH_MS = 10 * 60_000;
const MAX_OPS = 20;

export type GhRunner = (args: string[]) => Promise<{ code: number; out: string; err: string }>;
export type GitRunner = (cwd: string, args: string[]) => Promise<{ code: number; out: string; err: string }>;

/** Runs a command that may talk to the network. It always answers: one stalled connection must not stop what waits behind it. */
export async function runBounded(cmd: string[], ms: number, cwd?: string): Promise<{ code: number; out: string; err: string }> {
  const p = await spawnBounded(cmd, { cwd, timeoutMs: ms, graceMs: 5000 });
  if (p.timedOut) return { code: 124, out: p.out || "", err: p.err || `${cmd.slice(0, 3).join(" ")} timed out after ${ms / 1000} s` };
  return { code: p.code ?? 0, out: p.out, err: p.err };
}

export async function defaultGh(args: string[]): Promise<{ code: number; out: string; err: string }> {
  if (!which("gh")) return { code: 127, out: "", err: "gh CLI not found" };
  return runBounded(["gh", ...args], args[0] === "repo" ? 15 * 60_000 : 2 * 60_000);
}

async function defaultGit(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = await spawnBounded(["git", ...args], { cwd, timeoutMs: 5 * 60_000 });
  return { code: p.code ?? 0, out: p.out, err: p.err };
}

let ghExec: GhRunner = defaultGh;
let gitExec: GitRunner = defaultGit;
export function setPrRunners(r: { gh?: GhRunner; git?: GitRunner }) {
  ghExec = r.gh ?? defaultGh;
  gitExec = r.git ?? defaultGit;
}

// ------------------------------------------------------------------ repo discovery

/** Extracts owner/repo pairs from memory/projects.md (Core table and explicit GitHub links). */
export function parseProjectRepos(md: string): string[] {
  const out = new Set<string>();
  for (const line of md.split("\n")) {
    // Table rows like: | owner/repo | ~/work/repo | ... |
    const tableCell = line.match(/^\|\s*([\w.-]+\/[\w.-]+)\s*\|/);
    if (tableCell && repoOk(tableCell[1]) && !tableCell[1].startsWith("~/")) out.add(tableCell[1].toLowerCase());
    for (const m of line.matchAll(/github\.com\/([\w.-]+\/[\w.-]+?)(?:[/?#)\s]|$)/gi)) {
      const repo = m[1].replace(/\.git$/i, "").toLowerCase();
      if (repoOk(repo)) out.add(repo);
    }
  }
  return [...out];
}

/** Configured repositories to monitor for open PRs:
 *  settings/config `[github].repos` + `memory/projects.md` Core repos + `[gates].agent_merge`. */
export function configuredPrRepos(cfg: Cfg): string[] {
  const fromCfg = [cfg.github?.repos ?? []].flat().map((r) => String(r).trim().toLowerCase()).filter((r) => repoOk(r));
  const projectsFile = P("memory", "projects.md");
  const fromProjects = existsSync(projectsFile) ? parseProjectRepos(readFileSync(projectsFile, "utf8")) : [];
  const fromGates = agentMergeRepos(cfg);
  return [...new Set([...fromCfg, ...fromProjects, ...fromGates])];
}

export function defaultMergeMethodOf(cfg: Cfg): PrMergeMethod {
  const m = String(cfg.github?.default_merge_method ?? "squash").toLowerCase() as PrMergeMethod;
  return MERGE_METHODS.has(m) ? m : "squash";
}

// ------------------------------------------------------------------ live snapshot cache & listeners

let snapshot: PrSnapshot = { items: [], repos: [], updatedAt: "", ops: [] };
let lastRefreshMs = 0;
let inflightRefresh: Promise<PrSnapshot> | null = null;
const prListeners = new Set<(snap: PrSnapshot) => void>();

export function onPrsChanged(fn: (snap: PrSnapshot) => void): () => void {
  prListeners.add(fn);
  return () => prListeners.delete(fn);
}

function notifyPrListeners() {
  for (const fn of prListeners) {
    try { fn(snapshot); } catch {}
  }
}

export function getPrSnapshot(): PrSnapshot {
  return snapshot;
}

export function resetPrCacheForTest() {
  snapshot = { items: [], repos: [], updatedAt: "", ops: [] };
  lastRefreshMs = 0;
  inflightRefresh = null;
  resetPrLinksCache();
}

function recordOp(op: Omit<PrOp, "at">): PrOp {
  const full: PrOp = { ...op, at: now() };
  const prev = (snapshot.ops ?? []).filter((o) => o.id !== op.id);
  snapshot = { ...snapshot, ops: [full, ...prev].slice(0, MAX_OPS) };
  notifyPrListeners();
  return full;
}

export function shouldAutoRefreshPrs(nowMs = Date.now()): boolean {
  return !lastRefreshMs || nowMs - lastRefreshMs >= AUTO_REFRESH_MS;
}

/** Fetch fresh PR snapshot via batched GraphQL (deduped & cooldown-protected). */
export async function refreshPrSnapshot(cfg = loadConfig(), opts: { force?: boolean } = {}): Promise<PrSnapshot> {
  if (inflightRefresh) return inflightRefresh;
  if (!opts.force && lastRefreshMs && Date.now() - lastRefreshMs < REFRESH_COOLDOWN_MS && snapshot.items.length) {
    return snapshot;
  }

  inflightRefresh = (async () => {
    const repos = configuredPrRepos(cfg);
    const defaultMergeMethod = defaultMergeMethodOf(cfg);
    const starved = ghExec === defaultGh ? await githubStarved(cfg) : { starved: false, note: "" };
    if (starved.starved) {
      snapshot = { ...snapshot, repos, defaultMergeMethod, refreshing: false, error: starved.note };
      notifyPrListeners();
      return snapshot;
    }

    // refreshing: true stays local: pushing it to the cloud caused a double PUT (then the final snapshot again)
    snapshot = { ...snapshot, repos, defaultMergeMethod, refreshing: true, error: undefined };

    const queries = buildPrGraphqlQueries(repos, true);
    const links = await scanLocalPrLinks();
    const ownerGithub = String(cfg.owner?.github ?? "").trim();
    const byId = new Map<string, PrItem>();
    const errors: string[] = [];

    for (const q of queries) {
      const r = await ghExec(["api", "graphql", "-f", `query=${q}`]);
      if (r.code !== 0) {
        errors.push((r.err || r.out || "gh graphql failed").trim().slice(0, 200));
        continue;
      }
      let parsed: any;
      try { parsed = JSON.parse(r.out); } catch { errors.push("invalid GraphQL JSON"); continue; }
      const data = parsed?.data ?? {};
      for (const [alias, val] of Object.entries<any>(data)) {
        const nodes: any[] = val?.pullRequests?.nodes ?? val?.nodes ?? [];
        const personal = alias === "mine" || alias === "reviewRequested";
        for (const n of nodes) {
          const item = normalizePrNode(n, { ownerGithub, involvesMe: personal, links });
          if (!item) continue;
          const prev = byId.get(item.id);
          if (!prev) byId.set(item.id, item);
          else if (personal && !prev.involvesMe) byId.set(item.id, { ...prev, involvesMe: true });
        }
      }
    }

    const items = sortPrs([...byId.values()]);
    const allRepos = [...new Set([...repos, ...items.map((i) => i.repo)])];
    lastRefreshMs = Date.now();
    snapshot = {
      items: items.length || !errors.length ? items : snapshot.items,
      repos: allRepos,
      updatedAt: now(),
      refreshing: false,
      ...(errors.length ? { error: errors.join("; ") } : {}),
      defaultMergeMethod,
      ops: snapshot.ops ?? [],
    };
    notifyPrListeners();
    return snapshot;
  })().finally(() => { inflightRefresh = null; });

  return inflightRefresh;
}

// ------------------------------------------------------------------ Owner explicit merge

export type MergePrInput = {
  repo: string;
  number: number;
  headSha: string;
  method?: PrMergeMethod;
  /** Optional commit subject (e.g. GitHub squash commit title) and extended description. */
  subject?: string;
  body?: string;
  /** Optional updated PR title applied right before merging. */
  title?: string;
  deleteBranch?: boolean;
  opId?: string;
};

/** Withdraw any open pure-merge decision cards that only ask about this PR, so no stale cards stay in chat. */
export function withdrawMergeCardsForPr(repo: string, number: number): string[] {
  const target = `${repo.toLowerCase()}#${number}`;
  const closed: string[] = [];
  for (const p of list(P("decisions", "open"), /^D-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    const prs = mergeCardPrs(meta, body).map((x) => x.toLowerCase());
    if (prs.length === 1 && prs[0] === target) {
      writeDoc(
        P("decisions", "closed", `${meta.id}.md`),
        { ...meta, answer: `merged from PRs (${target})`, answered_by: "owner", answered: now() },
        `${body}\n## Answer (owner)\nMerged ${target} directly from Noop Pull Requests.\n`,
      );
      unlinkSync(p);
      closed.push(meta.id);
      // tasks blocked on this card were waiting for the merge: wake them so they can continue/see it merged
      for (const tp of list(P("tasks", "blocked"), /^T-.*\.md$/)) {
        const tdoc = readDoc(tp);
        if (tdoc.meta.decision !== meta.id) continue;
        writeDoc(P("tasks", "inbox", `${tdoc.meta.id}.md`), { ...tdoc.meta, claimed_by: undefined, status: undefined, finished: undefined, decision: undefined, wake_at: undefined, wait_kind: undefined, resumed: "yes" },
          `${tdoc.body}\n\n## Merge card withdrawn (${meta.id})\nThe PR was merged directly by the owner; check the remaining acceptance criteria and continue if anything is left.\n`);
        unlinkSync(tp);
      }
    }
  }
  return closed;
}

export async function ownerMergePr(
  cfg: Cfg,
  input: MergePrInput,
  hooks: { onNotice?: (text: string) => void } = {},
): Promise<{ ok: true; message: string; withdrawnCards: string[] } | { ok: false; error: string }> {
  const repo = String(input.repo ?? "").trim().toLowerCase();
  const number = Number(input.number);
  const headSha = String(input.headSha ?? "").trim();
  const method: PrMergeMethod = MERGE_METHODS.has(input.method as PrMergeMethod) ? (input.method as PrMergeMethod) : defaultMergeMethodOf(cfg);
  if (!repoOk(repo) || !Number.isInteger(number) || number <= 0 || !/^[0-9a-f]{7,40}$/i.test(headSha)) {
    return { ok: false, error: L("Invalid PR reference or head commit SHA.", "无效的 PR 信息或提交 SHA。") };
  }
  const prId = `${repo}#${number}`;
  const opId = input.opId || `merge:${prId}:${Date.now()}`;
  recordOp({ id: opId, prId, kind: "merge", state: "running", message: L("Merging…", "正在合并…") });

  // Live preflight check (does NOT block on pending/failing CI per owner's workflow; only blocks closed/draft/conflict/SHA drift)
  const view = await ghExec(["pr", "view", String(number), "-R", repo, "--json", "state,isDraft,mergeable,headRefOid,title"]);
  if (view.code !== 0) {
    const error = `gh pr view ${prId} failed: ${(view.err || view.out).trim()}`;
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }
  let live: { state: string; isDraft: boolean; mergeable: string; headRefOid: string; title?: string };
  try { live = JSON.parse(view.out); } catch {
    const error = L("Could not parse PR state from GitHub.", "无法解析 GitHub 返回的 PR 状态。");
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }
  if (live.state !== "OPEN") {
    const error = L(`PR is already ${live.state}.`, `该 PR 当前状态为 ${live.state}，无需合并。`);
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }
  if (live.isDraft) {
    const error = L("PR is still a draft. Mark it ready for review first.", "该 PR 仍是草稿（Draft），请先转为 Ready。");
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }
  if (live.mergeable === "CONFLICTING") {
    const error = L("PR has merge conflicts. Ask an agent to resolve conflicts first.", "该 PR 存在代码冲突，请先派 Agent 解决冲突。");
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }
  if (!shaMatches(headSha, live.headRefOid)) {
    const error = L(
      `New commits arrived (${live.headRefOid.slice(0, 9)} vs ${headSha.slice(0, 9)}). Refresh before merging.`,
      `合并前有新提交推送（${live.headRefOid.slice(0, 9)} ≠ ${headSha.slice(0, 9)}），请刷新后再确认合并。`,
    );
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }

  const subject = typeof input.subject === "string" ? input.subject.trim().slice(0, 256) : "";
  const body = typeof input.body === "string" ? input.body.trim().slice(0, 8000) : "";
  const updatedTitle = (typeof input.title === "string" ? input.title.trim() : "")
    || (subject ? subject.replace(new RegExp(`\\s*\\(#${number}\\)\\s*$`), "").trim() : "");
  if (updatedTitle && updatedTitle !== (live.title ?? "").trim()) {
    const patch = await ghExec(["api", "-X", "PATCH", `repos/${repo}/pulls/${number}`, "-f", `title=${updatedTitle}`]);
    if (patch.code !== 0) {
      const error = `Failed to update PR title before merge: ${(patch.err || patch.out).trim()}`;
      recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
      return { ok: false, error };
    }
    live.title = updatedTitle;
  }

  const args = ["pr", "merge", String(number), "-R", repo, `--${method}`, "--match-head-commit", live.headRefOid];
  if (method !== "rebase") {
    if (subject) args.push("--subject", subject);
    if (typeof input.body === "string") args.push("--body", body);
  }
  if (input.deleteBranch) args.push("--delete-branch");
  const merged = await ghExec(args);
  if (merged.code !== 0) {
    const error = (merged.err || merged.out || "gh pr merge failed").trim();
    recordOp({ id: opId, prId, kind: "merge", state: "error", message: error });
    return { ok: false, error };
  }

  const withdrawnCards = await locked(async () => {
    const cards = withdrawMergeCardsForPr(repo, number);
    journal(hostName(cfg), `🔀 merged ${prId} (--${method}, ${live.headRefOid.slice(0, 9)})`);
    if (cards.length) await _commitPush(`withdraw merged PR cards ${cards.join(",")}`).catch(() => {});
    return cards;
  });

  // Remove immediately from snapshot so UI updates right away
  snapshot = { ...snapshot, items: snapshot.items.filter((x) => x.id !== prId) };
  const message = L(`Merged ${prId} (${method})`, `已合并 ${prId}（${method}）`);
  recordOp({ id: opId, prId, kind: "merge", state: "done", message });
  hooks.onNotice?.(`🔀 ${message}${live.title ? ` — ${live.title}` : ""}`);
  return { ok: true, message, withdrawnCards };
}

// ------------------------------------------------------------------ Owner review state override

export type OverridePrInput = {
  repo: string;
  number: number;
  status: "approved" | "changes_requested";
  reason?: string;
  dispatchFix?: boolean;
  opId?: string;
};

/** Longer than anyone types into the field: what the owner writes reaches the agent whole. */
const MAX_REASON = 4000;

/** What an agent is told when the owner gave no reason; it must not take a guess for the owner's wish. */
const noReasonNote = (accepted: PrItem["ownerAccepted"]) => `**No reason was written.**${accepted ? ` The owner accepted this same commit on ${accepted.id}, so the press may be a mistake.` : ""}

- Points that are already written down and still open (the ledger, a review or a comment on the PR) are what to work on; the summary says that you took them from there.
- With no such point, change nothing and post nothing on the PR. Ask the owner via \`needs_decision\` what to change, in one short card: say that no reason was written, and give "a mistake, restore the approval" as an option${accepted ? ", first" : ""}.`;

export async function ownerOverridePr(
  cfg: Cfg,
  input: OverridePrInput,
): Promise<{ ok: true; message: string; taskId?: string } | { ok: false; error: string }> {
  const repo = String(input.repo ?? "").trim().toLowerCase();
  const number = Number(input.number);
  const targetStatus = input.status;
  const reason = String(input.reason ?? "").trim().slice(0, MAX_REASON);
  if (!repoOk(repo) || !Number.isInteger(number) || number <= 0 || (targetStatus !== "approved" && targetStatus !== "changes_requested")) {
    return { ok: false, error: L("Invalid override request.", "无效的状态改判参数。") };
  }
  const prId = `${repo}#${number}`;
  const opId = input.opId || `override:${prId}:${Date.now()}`;
  recordOp({ id: opId, prId, kind: "override", state: "running", message: L("Updating review state…", "正在更新评审状态…") });

  const view = await ghExec(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,author,title,url,baseRefName,headRefName"]);
  if (view.code !== 0) {
    const error = `gh pr view ${prId} failed: ${(view.err || view.out).trim()}`;
    recordOp({ id: opId, prId, kind: "override", state: "error", message: error });
    return { ok: false, error };
  }
  let live: { headRefOid: string; author?: { login?: string }; title?: string; url?: string; baseRefName?: string; headRefName?: string };
  try { live = JSON.parse(view.out); } catch {
    const error = L("Could not parse PR state from GitHub.", "无法解析 GitHub 返回的 PR 状态。");
    recordOp({ id: opId, prId, kind: "override", state: "error", message: error });
    return { ok: false, error };
  }
  const ownerGh = String(cfg.owner?.github ?? "").trim().toLowerCase();
  const isOwnPr = !!ownerGh && String(live.author?.login ?? "").toLowerCase() === ownerGh;

  // 1. Real GitHub review (when not own PR — GitHub forbids self-approve / self-request-changes)
  if (!isOwnPr) {
    const reviewArgs = ["pr", "review", String(number), "-R", repo, targetStatus === "approved" ? "--approve" : "--request-changes"];
    const body = reason || (targetStatus === "approved" ? "Approved by owner." : "Changes requested by owner.");
    reviewArgs.push("--body", body);
    const rr = await ghExec(reviewArgs);
    if (rr.code !== 0) {
      const error = (rr.err || rr.out || "gh pr review failed").trim();
      recordOp({ id: opId, prId, kind: "override", state: "error", message: error });
      return { ok: false, error };
    }
  } else if (reason) {
    const prefix = targetStatus === "approved" ? "✅" : "❌";
    await ghExec(["pr", "comment", String(number), "-R", repo, "--body", `${prefix} ${reason}`]);
  }

  // 2. Best-effort label sync (so GitHub list reflects the override too; never fail if repo lacks the labels)
  const addLabel = targetStatus === "approved" ? "Approved" : "Request Changes";
  const removeLabel = targetStatus === "approved" ? "Request Changes" : "Approved";
  await ghExec(["pr", "edit", String(number), "-R", repo, "--add-label", addLabel, "--remove-label", removeLabel]).catch(() => {});

  // 3. Record authoritative owner override in local reviews/ ledger
  const day = now().slice(0, 10);
  const shortSha = live.headRefOid.slice(0, 10);
  const verdictLine = targetStatus === "approved" ? "✅ Approved" : "❌ Request Changes";
  const entryText = `\n## ${day} · owner override · head ${shortSha} · ${verdictLine}\n- ${reason || (targetStatus === "approved" ? "Approved by owner from Noop." : "Owner flipped status to Request Changes from Noop.")}\n`;
  await locked(async () => {
    const fp = ledgerPath(repo, number);
    mkdirSync(P("reviews"), { recursive: true });
    if (!existsSync(fp)) writeFileSync(fp, `# ${prId}\n`);
    appendFileSync(fp, entryText);
    journal(hostName(cfg), `🏷️ owner override ${prId} -> ${targetStatus}${reason ? `: ${reason.slice(0, 80)}` : targetStatus === "changes_requested" ? " (no reason written)" : ""}`);
    await _commitPush(`owner override ${prId}`).catch(() => {});
  });

  // Update cached item immediately
  const accepted = snapshot.items.find((x) => x.id === prId && shaMatches(x.headSha, live.headRefOid))?.ownerAccepted;
  let staleCache = false;
  snapshot = {
    ...snapshot,
    items: sortPrs(snapshot.items.map((x) => {
      if (x.id !== prId) return x;
      // cached head differs from the head that was reviewed: don't attach the verdict to the wrong head; refresh below
      if (!shaMatches(x.headSha, live.headRefOid)) { staleCache = true; return x; }
      return {
        ...x,
        ownerAccepted: undefined,
        reviewStatus: targetStatus,
        reviewSource: "owner",
        reviewStale: false,
        labelUnverified: false,
        reviewedAt: day,
        staleRcDays: 0,
        ledger: {
          date: day,
          headSha: shortSha,
          verdict: targetStatus === "approved" ? "approve" : "changes_requested",
          summary: reason.slice(0, 500) || (targetStatus === "approved" ? "Owner override: Approved" : "Owner override: Request Changes"),
          ownerOverride: true,
          matchesHead: true,
        },
      };
    })),
  };
  if (staleCache) void refreshPrSnapshot(cfg, { force: true }).catch(() => {});

  let taskId: string | undefined;
  if (input.dispatchFix && targetStatus === "changes_requested") {
    const act = await dispatchPrAction(cfg, {
      repo,
      number,
      action: "custom",
      note: reason ? `Owner requested changes on ${prId}: ${reason}` : noReasonNote(accepted),
    });
    if (act.ok) taskId = act.taskId;
  }

  const message = targetStatus === "approved"
    ? L(`Marked ${prId} as Approved`, `已将 ${prId} 改为 Approved`)
    : L(`Marked ${prId} as Request Changes`, `已将 ${prId} 改为 Request Changes`);
  recordOp({ id: opId, prId, kind: "override", state: "done", message, taskId });
  return { ok: true, message, taskId };
}

export type EditPrTitleInput = {
  repo: string;
  number: number;
  title: string;
  opId?: string;
};

/** Update a PR's title directly on GitHub and patch the cached snapshot in place. */
export async function ownerEditPrTitle(
  _cfg: Cfg,
  input: EditPrTitleInput,
): Promise<{ ok: true; title: string; message: string } | { ok: false; error: string }> {
  const repo = String(input.repo ?? "").trim().toLowerCase();
  const number = Number(input.number);
  const title = String(input.title ?? "").trim().slice(0, 256);
  if (!repoOk(repo) || !Number.isInteger(number) || number <= 0 || !title) {
    return { ok: false, error: L("PR reference and non-empty title required.", "请填写有效的 PR 标题。") };
  }
  const prId = `${repo}#${number}`;
  const opId = input.opId || `title:${prId}:${Date.now()}`;
  const r = await ghExec(["api", "-X", "PATCH", `repos/${repo}/pulls/${number}`, "-f", `title=${title}`]);
  if (r.code !== 0) {
    const error = `Failed to update title for ${prId}: ${(r.err || r.out).trim()}`;
    recordOp({ id: opId, prId, kind: "action", state: "error", message: error });
    return { ok: false, error };
  }
  const cur = getPrSnapshot();
  snapshot = {
    ...cur,
    updatedAt: now(),
    items: cur.items.map((x) => (x.id === prId ? { ...x, title } : x)),
  };
  const message = L(`Updated title for ${prId}`, `已更新 ${prId} 标题`);
  recordOp({ id: opId, prId, kind: "action", state: "done", message });
  return { ok: true, title, message };
}

// ------------------------------------------------------------------ Zero-token conflict preflight & agent dispatch

export type ConflictPreflight = {
  checked: boolean;
  clean: boolean;
  conflictFiles: string[];
  commitSummary: string;
};

/** Zero-token git merge-tree preflight on the local checkout (touches no working tree, costs 0 LLM tokens). */
export async function preflightConflicts(cfg: Cfg, repo: string, number: number, baseRef: string, headSha: string): Promise<ConflictPreflight> {
  if (!repoOk(repo) || !Number.isInteger(number) || number <= 0 || !/^[A-Za-z0-9._\/-]{1,200}$/.test(baseRef) || baseRef.startsWith("-") || baseRef.includes("..") || (headSha && !/^[0-9a-f]{7,40}$/i.test(headSha))) {
    return { checked: false, clean: false, conflictFiles: [], commitSummary: "" };
  }
  const checkout = localCheckout(repo, cfg);
  if (!existsSync(join(checkout, ".git"))) return { checked: false, clean: false, conflictFiles: [], commitSummary: "" };

  await gitExec(checkout, ["fetch", "--quiet", "--", "origin", baseRef, `pull/${number}/head`]);
  const head = headSha || (await gitExec(checkout, ["rev-parse", "FETCH_HEAD"])).out.trim();
  const base = `origin/${baseRef}`;

  const mt = await gitExec(checkout, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, head]);
  const log = await gitExec(checkout, ["log", "--left-right", "--oneline", "--max-count=12", `${base}...${head}`]);
  const commitSummary = log.code === 0 ? log.out.trim() : "";

  if (mt.code === 0) return { checked: true, clean: true, conflictFiles: [], commitSummary };
  // git merge-tree exits 1 on conflicts: line 1 is tree OID, subsequent non-empty lines are conflicting paths
  const files = mt.out.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !/^[0-9a-f]{40}$/i.test(l));
  return { checked: true, clean: false, conflictFiles: [...new Set(files)], commitSummary };
}

const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Find an existing open task already handling this PR for the same kind of action (prevents duplicate token spend). */
export function findExistingPrTask(prId: string, action: PrActionKind): string | null {
  const target = prId.toLowerCase();
  const [repo, num] = target.split("#");
  // legacy task text: the PR reference must end at a boundary (#123 must not match #1234)
  const refRe = new RegExp(`(?<![\\w/.-])${escRe(target)}(?!\\d)|github\\.com/${escRe(repo)}/pull/${num}(?!\\d)`);
  for (const state of ["active", "inbox", "waiting", "blocked"]) {
    for (const p of list(P("tasks", state), /^T-.*\.md$/)) {
      const { meta, body } = readDoc(p);
      const metaPr = String(meta.pr ?? "").toLowerCase();
      if (metaPr ? metaPr !== target : !refRe.test(`${meta.title ?? ""}\n${body.slice(0, 1200)}`.toLowerCase())) continue;
      const metaAction = String(meta.pr_action ?? "");
      if (metaAction) { if (metaAction === action) return meta.id; continue; } // an explicit, different action is never reused
      if ((action === "resolve_conflict" || action === "resolve_conflict_and_merge") && /conflict|冲突/i.test(meta.title ?? "")) return meta.id;
      if (action === "review" && /review|审查/i.test(meta.title ?? "")) return meta.id;
    }
  }
  return null;
}

/** Bounded cache of pr_op → task id (rebuilt lazily by scanning when a command id is new). */
const opTaskCache = new Map<string, string>();
const rememberOpTask = (opId: string, taskId: string) => {
  if (opTaskCache.size >= 500) { const first = opTaskCache.keys().next().value; if (first !== undefined) opTaskCache.delete(first); }
  opTaskCache.set(opId, taskId);
};
/** A task already created for this command id (any state), so a redelivered command returns the same task. */
function findTaskByOp(opId: string): string | null {
  const hit = opTaskCache.get(opId);
  if (hit) return hit;
  const root = P("tasks");
  if (!existsSync(root)) return null;
  for (const state of readdirSync(root)) {
    for (const p of list(P("tasks", state), /^T-.*\.md$/)) {
      const { meta } = readDoc(p);
      if (meta.pr_op === opId) { rememberOpTask(opId, meta.id); return meta.id; }
    }
  }
  return null;
}

export type DispatchPrActionInput = {
  repo: string;
  number: number;
  action: PrActionKind;
  note?: string;
  opId?: string;
};

export async function dispatchPrAction(
  cfg: Cfg,
  input: DispatchPrActionInput,
): Promise<{ ok: true; taskId: string; reused?: boolean; message: string } | { ok: false; error: string }> {
  const repo = String(input.repo ?? "").trim().toLowerCase();
  const number = Number(input.number);
  const action = input.action;
  const note = String(input.note ?? "").trim().slice(0, MAX_REASON + 200);
  if (!repoOk(repo) || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: L("Invalid PR reference.", "无效的 PR 信息。") };
  }
  const prId = `${repo}#${number}`;
  const prUrl = `https://github.com/${repo}/pull/${number}`;
  const opId = input.opId || `action:${action}:${prId}:${Date.now()}`;

  // Token-saving dedupe: reuse an existing active/queued task for the same PR & action (re-checked under the lock below)
  {
    const existing = (input.opId ? findTaskByOp(opId) : null) ?? (action !== "custom" ? findExistingPrTask(prId, action) : null);
    if (existing) {
      const message = L(`Already tracked by ${existing}`, `已在任务 ${existing} 中处理`);
      recordOp({ id: opId, prId, kind: "action", state: "done", message, taskId: existing });
      return { ok: true, taskId: existing, reused: true, message };
    }
  }

  recordOp({ id: opId, prId, kind: "action", state: "running", message: L("Dispatching agent…", "正在派发 Agent…") });

  const cached = snapshot.items.find((x) => x.id === prId);
  const baseRef = cached?.baseRef ?? "main";
  const headRef = cached?.headRef ?? "";
  const headSha = cached?.headSha ?? "";
  const headRepo = cached?.headRepo ?? repo;
  const titleSuffix = cached?.title ? ` (${cached.title.slice(0, 60)})` : "";
  const agent = "lead";

  let title = "";
  let body = "";
  const extra: Record<string, string> = { origin: "owner", pr: prId, pr_action: action };
  if (headSha) extra.pr_head = headSha.slice(0, 12);
  if (input.opId) extra.pr_op = opId;

  if (action === "resolve_conflict" || action === "resolve_conflict_and_merge") {
    const pre = await preflightConflicts(cfg, repo, number, baseRef, headSha);
    const autoMerge = action === "resolve_conflict_and_merge";
    title = autoMerge
      ? L(`Resolve conflicts & merge ${prId}${titleSuffix}`, `解决冲突并合并 ${prId}${titleSuffix}`)
      : L(`Resolve conflicts on ${prId}${titleSuffix}`, `解决 ${prId} 代码冲突${titleSuffix}`);
    const preflightSection = pre.checked && (pre.clean || pre.conflictFiles.length)
      ? pre.conflictFiles.length
        ? `\n## Zero-token git preflight (exact conflicting files)\n${pre.conflictFiles.map((f) => `- ${f}`).join("\n")}\n${pre.commitSummary ? `\nRecent commits on both sides:\n\`\`\`\n${pre.commitSummary}\n\`\`\`\n` : ""}`
        : `\n## Zero-token git preflight\n\`git merge-tree\` against \`origin/${baseRef}\` merged cleanly with no textual conflict markers; verify the build/tests and push the merge commit.\n`
      : "";
    body = `Owner requested conflict resolution for ${prUrl} (${prId}).
Head branch: \`${headRef || "(check via gh pr view)"}\` (repo: \`${headRepo}\`, base: \`${baseRef}\`, head SHA: \`${headSha.slice(0, 12) || "latest"}\`).
${preflightSection}
## Rules (token-efficient & hold-until-merged, T-16383)
1. Work in this task's detached worktree; fetch \`origin/${baseRef}\` and the PR branch (\`git fetch origin pull/${number}/head\`).
2. Run \`git merge origin/${baseRef}\` (NEVER rebase or force-push).
3. Resolve only the conflicting hunks while preserving both the PR's intent and \`${baseRef}\`'s newer changes; regenerate lockfiles/snapshots if needed.
4. Run targeted build + tests for the affected crates/modules, then push normally to \`${headRepo}\` branch \`${headRef || "<head>"}\` and leave one short signed comment listing the resolved files.
5. ${autoMerge
  ? `Owner explicitly authorized merging ONLY ${prId} right after conflicts are cleanly resolved and targeted tests pass: merge with \`gh pr merge ${number} -R ${repo} --${defaultMergeMethodOf(cfg)} --match-head-commit <new-head>\`.`
  : `After pushing, DO NOT finish yet: return \`waiting\` with \`wait_kind: "event"\` and a zero-token \`wait_check\` (\`test "$(gh pr view ${number} -R ${repo} --json state,mergeable -q '.state+" "+.mergeable')" = "OPEN MERGEABLE"\`, which exits zero only while the PR is OPEN and MERGEABLE) so this task automatically re-merges \`${baseRef}\` if another conflict appears before merge, and exits cleanly once the PR is MERGED or CLOSED.`}
6. If a conflict requires a product or public API decision, stop and ask via \`needs_decision\`.${note ? `\n\n## Owner note\n${note}` : ""}`;
    if (autoMerge) extra.gate_override = `owner-pr-merge:${prId}`;
  } else if (action === "followup_stale") {
    const ledgerNote = cached?.ledger?.summary ? `\n## Latest review ledger (${cached.ledger.date})\n${cached.ledger.summary}\n` : "";
    title = L(`Follow up stale RC ${prId}${titleSuffix}`, `跟进滞留 RC ${prId}${titleSuffix}`);
    body = `Owner requested priority follow-up on stale Request Changes PR ${prUrl} (${prId}, ${cached?.staleRcDays ?? STALE_RC_DAYS}+ days since last update).
${ledgerNote}
## Goal (per reviewer profile & pr-hygiene)
1. Inspect the PR diff, discussion, and \`reviews/${repo.replace("/", "__")}#${number}.md\` against latest \`${baseRef}\`.
2. Decide whether the PR is still feasible and needed:
   - **If obsolete, already superseded on \`${baseRef}\`, or unfeasible**: DO NOT close unilaterally — send a concise \`needs_decision\` recommending Close with a 1-sentence reason.
   - **If feasible**: check \`maintainerCanModify\` and read outside code per security policy first; push small, clean fixes/tests/conflict merges directly to the PR branch (no new/changed public API without owner sign-off), leave one signed English comment summarizing the changes, and move the PR to \`✅ Approve\`.${note ? `\n\n## Owner note\n${note}` : ""}`;
  } else if (action === "review") {
    title = L(`Review ${prId}${titleSuffix}`, `审查 ${prId}${titleSuffix}`);
    body = `Owner requested a thorough review of ${prUrl} (${prId}, head \`${headSha.slice(0, 12) || "latest"}\`).
Follow your reviewer profile and \`policies/review.md\`:
- Check public API changes (API design standard) and zero performance regression first.
- Verify build/tests in a fresh worktree and update \`reviews/${repo.replace("/", "__")}#${number}.md\`.
- Submit a real GitHub verdict (\`--approve\` / \`--request-changes\`, or signed \`✅\`/\`❌\` comment on owner's own PR).${note ? `\n\n## Owner note\n${note}` : ""}`;
  } else if (action === "fix_ci") {
    const failedChecks = (cached?.ci.checks ?? []).filter((c) => c.status === "failed").map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ""}`).join("\n");
    title = L(`Fix CI on ${prId}${titleSuffix}`, `修复 ${prId} 红 CI${titleSuffix}`);
    body = `Owner requested fixing failing CI on ${prUrl} (${prId}, head \`${headSha.slice(0, 12) || "latest"}\`).
${failedChecks ? `## Failing checks\n${failedChecks}\n` : ""}
1. Check whether \`${baseRef}\` has the same failure first (\`gh run list -R ${repo} -b ${baseRef} -L 5\`).
2. Inspect failed logs with \`gh run view <run-id> -R ${repo} --log-failed\`.
3. Fix on the PR branch in a fresh worktree (merge \`origin/${baseRef}\` if drift; never force-push), verify locally, push, and leave a short signed comment.${note ? `\n\n## Owner note\n${note}` : ""}`;
  } else {
    title = L(`Handle ${prId}: ${note.slice(0, 50) || "owner instruction"}`, `处理 ${prId}：${note.slice(0, 50) || "按指令跟进"}`);
    body = `Owner instruction for ${prUrl} (${prId}, head \`${headSha.slice(0, 12) || "latest"}\`):\n\n${note || "Check this PR and take the appropriate next step."}`;
  }

  const { taskId, reused } = await locked(async () => {
    // the duplicate check must be atomic with creation: two concurrent identical requests reach this point together
    const dup = (input.opId ? opTaskCache.get(input.opId) ?? null : null) ?? (action !== "custom" ? findExistingPrTask(prId, action) : null);
    if (dup) return { taskId: dup, reused: true };
    const id = newTask(title, body, { agent, repo, priority: "high", source: "owner", extra });
    if (input.opId) rememberOpTask(input.opId, id);
    journal(hostName(cfg), `🤖 PR action ${action} on ${prId} → ${id}`);
    await _commitPush(`pr action ${action} ${prId} ${id}`).catch(() => {});
    return { taskId: id, reused: false };
  });
  if (reused) {
    const message = L(`Already tracked by ${taskId}`, `已在任务 ${taskId} 中处理`);
    recordOp({ id: opId, prId, kind: "action", state: "done", message, taskId });
    return { ok: true, taskId, reused: true, message };
  }

  // Immediately link activeTask in cached snapshot
  snapshot = {
    ...snapshot,
    items: snapshot.items.map((x) =>
      x.id === prId ? { ...x, activeTask: { id: taskId, title, state: "inbox", agent } } : x,
    ),
  };

  const message = L(`Dispatched ${taskId}`, `已派发任务 ${taskId}`);
  recordOp({ id: opId, prId, kind: "action", state: "done", message, taskId });
  return { ok: true, taskId, message };
}

/** Validate settings patch for `[github]` (`repos` & `default_merge_method`). */
export function githubSettingsPatch(v: unknown): Record<string, unknown> {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (Array.isArray(o.repos)) {
    out.repos = [...new Set(o.repos.map((r) => String(r).trim().toLowerCase()).filter((r) => repoOk(r)))].slice(0, 40);
  }
  if (typeof o.default_merge_method === "string" && MERGE_METHODS.has(o.default_merge_method.toLowerCase() as PrMergeMethod)) {
    out.default_merge_method = o.default_merge_method.toLowerCase();
  }
  return out;
}

/** Where the commits of a PR are compared: the owner's checkout, else a clone without file contents kept for this only.
 *  null when neither is there; asked again at the next try. */
export async function compareCheckout(repo: string, cfg: Cfg): Promise<string | null> {
  const own = localCheckout(repo, cfg);
  if (existsSync(join(own, ".git"))) return own;
  const dir = join(workspaceRoot(cfg), "pr-compare", repo.replace(/-/g, "--").replace("/", "-_"));
  if (existsSync(join(dir, ".git"))) return dir;
  const half = `${dir}.part`; // a clone cut off by a restart must not pass for a whole one
  rmSync(half, { recursive: true, force: true });
  mkdirSync(join(dir, ".."), { recursive: true });
  const r = await ghExec(["repo", "clone", repo, half, "--", "--quiet", "--no-checkout", "--filter=blob:none"]);
  if (r.code !== 0 || !existsSync(join(half, ".git"))) { console.error(`merge: clone ${repo}: ${r.err.trim().slice(0, 200)}`); return null; }
  renameSync(half, dir);
  return dir;
}
