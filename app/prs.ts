// Pure PR types and client/server shared helpers (zero NSH / Node imports so backend, Worker and client share them).

export type PrReviewStatus = "approved" | "changes_requested" | "needs_decision" | "pending";
export type PrReviewSource = "github" | "ledger" | "owner" | "none";
export type PrMergeMethod = "squash" | "merge" | "rebase";
export type PrActionKind =
  | "resolve_conflict"
  | "resolve_conflict_and_merge"
  | "followup_stale"
  | "review"
  | "fix_ci"
  /** Changing what a review asked for: started with Request Changes, not by a button of its own. */
  | "fix_review"
  /** Telling the author what a Request Changes is about, without changing the PR. */
  | "write_review"
  | "cancel_merge"
  | "custom";

/** The owner pressed Merge and the PR is not merged yet. Noop keeps at it by itself, except in `held`. */
export type PrMergeRequest = {
  /** merging: trying now or again shortly. waiting: GitHub does not allow it yet. resolving: an agent is on the conflicts.
   *  held: Noop stopped, the owner has to look and press Merge again. */
  state: "merging" | "waiting" | "resolving" | "held";
  note: string;
  at: string;
  taskId?: string;
};

export type PrCheck = {
  name: string;
  status: "passed" | "failed" | "pending" | "skipped";
  url?: string;
};

export type PrRiskFlags = {
  apiChange: boolean;
  apiSummary?: string;
  perfRegression: boolean;
  perfSummary?: string;
  security?: string;
};

export type PrLedgerEntry = {
  date: string;
  taskId?: string;
  headSha?: string;
  verdict: "approve" | "changes_requested" | "decision" | "note";
  round?: number;
  summary: string;
  ownerOverride?: boolean;
  matchesHead: boolean;
};

/** Names the ledger's last verdict when it is Request Changes; "" otherwise. Sent with a press of Merge, so that the host
 *  can tell a review the owner merged over from one that came in later. */
export const prLedgerRejection = (e: PrLedgerEntry | undefined): string =>
  e?.verdict === "changes_requested" ? [e.date, e.headSha, e.round, e.taskId].map((x) => x ?? "").join("|") : "";

export type PrReviewComment = {
  author: string;
  state: string;
  body: string;
  at: string;
};

export type PrLinkedTask = {
  id: string;
  title: string;
  state: string;
  agent: string;
  /** What it does for the PR; absent when nobody can tell. */
  action?: PrActionKind;
  updatedAt?: string;
  /** Latest private run conclusion (internal to Noop, not posted externally). */
  summary?: string;
  step?: string;
};

export type PrPrivateReport = {
  /** Data-repo path (`reports/...md`, `reviews/...md`) or media URL (`/media/...md`). */
  path: string;
  name: string;
  kind: "file" | "media";
  subtitle?: string;
};

export type PrDiscussionItem = {
  id: string;
  kind: "review" | "comment" | "inline";
  author: string;
  avatarUrl?: string;
  state?: string;
  path?: string;
  body: string;
  at: string;
};

export type PrStoryItem = {
  at: string;
  agent?: string;
  kind: "review" | "task" | "decision" | "override";
  text: string;
  taskId?: string;
};

export type PrItem = {
  /** Canonical key: "owner/repo#123" */
  id: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  /** Clean 2–3 line summary stripped of boilerplate markdown. */
  excerpt: string;
  author: string;
  authorAvatar?: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  headRepo?: string;
  maintainerCanModify?: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus?: string;
  allowedMethods: PrMergeMethod[];
  /** Authoritative review status from real GitHub reviews + trusted local Noop ledger (never from spoofable labels). */
  reviewStatus: PrReviewStatus;
  reviewSource: PrReviewSource;
  /** True when the latest review in ledger/GitHub was for an older commit SHA. */
  reviewStale: boolean;
  /** True when the PR carries an "Approved" label without authoritative approval (never promotes status). */
  labelUnverified?: boolean;
  reviewedAt?: string;
  /** Whole days spent in Request Changes since last activity/review; >= 7 marks it as Stale RC. */
  staleRcDays: number;
  risks: PrRiskFlags;
  ledger?: PrLedgerEntry;
  /** Full internal review rounds from `reviews/<owner>__<repo>#<n>.md` (newest first, private to Noop). */
  ledgerRounds?: PrLedgerEntry[];
  /** Relative data-repo path to the full internal ledger file, e.g. `reviews/longbridge__nsh#8625.md`. */
  ledgerPath?: string;
  latestReview?: PrReviewComment;
  /** All GitHub reviews, PR comments, and inline review replies from everyone, newest first. */
  discussions?: PrDiscussionItem[];
  /** ISO timestamp when full PR details (body, discussions, CI checks) were last hydrated for this head/updatedAt. */
  detailFetchedAt?: string;
  unresolvedThreads: number;
  ci: {
    state: "passed" | "failed" | "pending" | "none";
    total: number;
    passed: number;
    failed: number;
    pending: number;
    checks: PrCheck[];
  };
  activeTask?: PrLinkedTask;
  /** All related Noop tasks (active + recent completed/failed review & fix runs), newest first. */
  linkedTasks?: PrLinkedTask[];
  /** Private internal reports & review docs (`reports/...md`, `/media/...md`, `reviews/...md`) directly readable in Noop. */
  privateReports?: PrPrivateReport[];
  /** Chronological summary of how Noop reviewed, verified or fixed this PR ("经过"). */
  story?: PrStoryItem[];
  decisionId?: string;
  /** The owner's answer to a decision card that the approval of this very commit rests on. */
  ownerAccepted?: { id: string; at: string };
  involvesMe: boolean;
  merge?: PrMergeRequest;
};

export type PrOp = {
  id: string;
  prId: string;
  kind: "merge" | "override" | "action";
  state: "running" | "done" | "error";
  message?: string;
  taskId?: string;
  at: string;
};

export type PrSnapshot = {
  items: PrItem[];
  repos: string[];
  updatedAt: string;
  /** Per-repo last successful sync ISO timestamp (enables instant local-first switching + lazy single-repo sync). */
  repoUpdatedAt?: Record<string, string>;
  refreshing?: boolean;
  error?: string;
  defaultMergeMethod?: PrMergeMethod;
  ops?: PrOp[];
  rateLimit?: { remaining: number; resetAt?: string };
};

export type PrFilter = "ready" | "merging" | "conflicts" | "changes" | "pending" | "all" | "stale_rc" | "attention";

export const STALE_RC_DAYS = 7;

/** The owner already pressed Merge and Noop is taking care of the rest: nothing to do here. */
export function isPrMergeRequested(pr: PrItem): boolean {
  return !!pr.merge && pr.merge.state !== "held";
}

const OPEN_TASK = new Set(["active", "inbox", "waiting", "parked", "blocked"]);
/** Both change the PR until its review is met. */
const FIXES_REVIEW = new Set<PrActionKind | undefined>(["followup_stale", "fix_review"]);
/** A task that does `does` covers a press of `action`: another agent for it would only do the work twice. */
export function coversPrAction(does: PrActionKind | undefined, action: PrActionKind): boolean {
  return does === action || (action === "resolve_conflict" && does === "resolve_conflict_and_merge") || ((FIXES_REVIEW.has(action) || action === "write_review") && FIXES_REVIEW.has(does));
}

/** The open task that already does this for the PR. */
export function prTaskFor(pr: PrItem, action: PrActionKind): PrLinkedTask | undefined {
  return [pr.activeTask, ...(pr.linkedTasks ?? [])].find((t) => !!t && OPEN_TASK.has(t.state) && coversPrAction(t.action, action));
}

/** The tasks a press of the PR's star is about: those of its tasks that are starred, or else the one it is mainly for (the
 *  task whose branch it is, then an open one, then the newest). The star itself is kept by the task, never by the PR. */
export function prStarTasks(pr: PrItem, has: (id: string) => boolean): { on: boolean; tasks: PrLinkedTask[] } {
  const all = [...new Map([...(pr.linkedTasks ?? []), ...(pr.activeTask ? [pr.activeTask] : [])].map((t) => [t.id, t])).values()];
  const starred = all.filter((t) => has(t.id));
  if (starred.length) return { on: true, tasks: starred };
  const branch = pr.headRef?.match(/(?:^|[^A-Za-z0-9])(T-[A-Z]?\d{4,})(?![A-Za-z0-9])/)?.[1];
  const main = all.find((t) => t.id === branch) ?? pr.activeTask ?? all[0];
  return { on: false, tasks: main ? [main] : [] };
}

/** Ready to merge right now in the owner's workflow: Approved, open, non-draft, no merge conflict (does not wait for CI). */
export function isPrReadyToMerge(pr: PrItem): boolean {
  return pr.reviewStatus === "approved" && !pr.isDraft && pr.mergeable !== "CONFLICTING";
}

/** Has an API change or performance regression flag that warrants an extra glance before merging. */
export function hasPrRisk(pr: PrItem): boolean {
  return pr.risks.apiChange || pr.risks.perfRegression;
}

/** In Request Changes for 7+ days and waiting for agent follow-up or close evaluation. */
export function isStaleRc(pr: PrItem): boolean {
  return pr.reviewStatus === "changes_requested" && pr.staleRcDays >= STALE_RC_DAYS;
}

/** Every PR held by Request Changes, conflicting and draft ones too: the list to push forward. */
export function isPrChangesRequested(pr: PrItem): boolean {
  return pr.reviewStatus === "changes_requested";
}

/** Needs owner attention beyond quick merge: conflict, stale RC, or needs_decision / risk flag. */
export function needsPrAttention(pr: PrItem): boolean {
  if (isPrMergeRequested(pr)) return false;
  return pr.mergeable === "CONFLICTING" || pr.reviewStatus === "needs_decision" || isStaleRc(pr) || hasPrRisk(pr);
}

/** Priority order matching the owner's daily workflow:
 *  0: Green Approved (clean, ready to merge immediately!)
 *  1: Green Approved with API/Perf flag (merge candidate needing a glance)
 *  2: Needs decision (💡)
 *  3: Conflicting (needs agent conflict resolution)
 *  4: Stale Request Changes (>= 7 days)
 *  5: Recent Request Changes
 *  6: Pending review
 *  7: Draft
 */
export function prSortRank(pr: PrItem): number {
  if (pr.isDraft) return 7;
  if (pr.reviewStatus === "approved" && pr.mergeable !== "CONFLICTING") return hasPrRisk(pr) ? 1 : 0;
  if (pr.reviewStatus === "needs_decision") return 2;
  if (pr.mergeable === "CONFLICTING") return 3;
  if (isStaleRc(pr)) return 4;
  if (pr.reviewStatus === "changes_requested") return 5;
  return 6;
}

export function sortPrs(items: PrItem[]): PrItem[] {
  return [...items].sort((a, b) => {
    const d = prSortRank(a) - prSortRank(b);
    if (d !== 0) return d;
    if (isStaleRc(a) && isStaleRc(b) && b.staleRcDays !== a.staleRcDays) return b.staleRcDays - a.staleRcDays;
    return (b.updatedAt || "").localeCompare(a.updatedAt || "");
  });
}

/** The oldest verdict first. */
function sortByWait(items: PrItem[]): PrItem[] {
  const since = (pr: PrItem) => pr.reviewedAt || pr.updatedAt || "";
  return [...items].sort((a, b) => since(a).localeCompare(since(b)));
}

export function filterPrs(
  items: PrItem[],
  opts: { filter?: PrFilter; repo?: string; query?: string } = {},
): PrItem[] {
  const f = opts.filter ?? "all";
  const repo = (opts.repo ?? "").trim().toLowerCase();
  const q = (opts.query ?? "").trim().toLowerCase();
  const sort = f === "changes" ? sortByWait : sortPrs;
  return sort(
    items.filter((pr) => {
      if (repo && pr.repo.toLowerCase() !== repo) return false;
      if (f === "merging") { if (!isPrMergeRequested(pr)) return false; }
      else if (f !== "all" && isPrMergeRequested(pr)) return false;
      if (f === "ready" && !isPrReadyToMerge(pr)) return false;
      if (f === "conflicts" && pr.mergeable !== "CONFLICTING") return false;
      if (f === "changes" && !isPrChangesRequested(pr)) return false;
      if (f === "pending" && (isPrReadyToMerge(pr) || pr.mergeable === "CONFLICTING" || isPrChangesRequested(pr))) return false;
      if (f === "stale_rc" && !isStaleRc(pr)) return false;
      if (f === "attention" && !needsPrAttention(pr)) return false;
      if (q) {
        const hay = `${pr.repo}#${pr.number} ${pr.title} ${pr.author} ${pr.headRef} ${pr.ledger?.summary ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }),
  );
}

export function prCounts(items: PrItem[]) {
  let ready = 0, conflicts = 0, changes = 0, pending = 0, staleRc = 0, attention = 0, approved = 0, rc = 0, merging = 0;
  for (const pr of items) {
    if (pr.reviewStatus === "approved") approved++;
    if (pr.reviewStatus === "changes_requested") rc++;
    if (isPrMergeRequested(pr)) { merging++; continue; }
    const isReady = isPrReadyToMerge(pr);
    const isConflict = pr.mergeable === "CONFLICTING";
    const isChanges = isPrChangesRequested(pr);
    if (isReady) ready++;
    if (isConflict) conflicts++;
    if (isChanges) changes++;
    if (!isReady && !isConflict && !isChanges) pending++;
    if (isStaleRc(pr)) staleRc++;
    if (needsPrAttention(pr)) attention++;
  }
  return { total: items.length, ready, approved, rc, conflicts, changes, pending, staleRc, attention, merging };
}

/** Clean short excerpt from a GitHub PR markdown body (2–3 readable lines, skipping HTML comments & boilerplate headers). */
export function prExcerpt(body: string, maxChars = 220): string {
  const cleaned = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s*(summary|description|what|overview|changes|testing|checklist)\s*$/i.test(l) && !/^[-*]\s*\[[ xX]\]\s*$/.test(l) && !/^---+$/.test(l))
    .map((l) => l.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+(\[[ xX]\]\s*)?/, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, ""))
    .filter(Boolean)
    .slice(0, 3)
    .join(" · ");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Short repo display name: "longbridge/nsh" → "nsh". */
export function shortRepoName(repo: string): string {
  const i = repo.lastIndexOf("/");
  return i >= 0 ? repo.slice(i + 1) : repo;
}
