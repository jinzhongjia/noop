// Batched GitHub GraphQL fetch, normalization and local PR link extraction (split out of prs.ts).
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type {
  PrActionKind, PrCheck, PrDiscussionItem, PrItem, PrLedgerEntry, PrLinkedTask, PrMergeMethod, PrPrivateReport, PrReviewComment, PrReviewSource, PrReviewStatus, PrRiskFlags, PrStoryItem,
} from "../app/prs";
import { prExcerpt, STALE_RC_DAYS } from "../app/prs";
import { parseTaskBody, prLinks, taskPrs } from "../cloud/src/tools";
import { type Cfg, P, fileId, list, readDoc, validOwnerRepo } from "./core";
import { detectBodyRisks, ledgerPath, parseReviewLedger, shaMatches } from "./pr-ledger";

const repoOk = (r: string) => validOwnerRepo(r);

// ------------------------------------------------------------------ GraphQL fetch & normalization

/** Tier-1 fast index fields: fetches up to 100 open PRs/repo with full `body` (~2.2s, 2 points) so clicking ANY PR renders Description in 0ms; excludes slow commits/mergeable. */
const PR_INDEX_FIELDS = `
  url number state title body isDraft createdAt updatedAt
  baseRefName headRefName headRefOid maintainerCanModify
  additions deletions changedFiles
  reviewDecision
  author { login avatarUrl(size: 64) }
  headRepository { nameWithOwner }
  repository { nameWithOwner squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
  labels(first: 10) { nodes { name } }
  latestOpinionatedReviews(last: 5) { nodes { state submittedAt author { login } commit { oid } } }
`;

/** Tier-2 detail fields: hydrated on-demand for discussions & CI checks (~400ms, excludes slow git test-merge `mergeable` which refreshes in background). */
const PR_DETAIL_FIELDS = `
  state body
  reviewThreads(first: 25) { nodes { isResolved comments(last: 6) { nodes { body createdAt path author { login avatarUrl(size: 64) } } } } }
  reviews(last: 15) { nodes { state submittedAt body author { login avatarUrl(size: 64) } } }
  comments(last: 20) { nodes { body createdAt author { login avatarUrl(size: 64) } } }
  commits(last: 1) {
    nodes {
      commit {
        committedDate
        statusCheckRollup {
          state
          contexts(first: 40) {
            nodes {
              __typename
              ... on CheckRun { name status conclusion detailsUrl }
              ... on StatusContext { context state targetUrl }
            }
          }
        }
      }
    }
  }
`;

export function buildPrGraphqlQueries(repos: string[], includePersonal = true): string[] {
  const queries: string[] = [];
  const valid = repos.filter((r) => repoOk(r));
  // Small chunks of 4 repos run serially (never parallel fan-out) with lightweight Tier-1 index fields + rateLimit telemetry.
  const CHUNK_SIZE = 4;
  const chunks: string[][] = [];
  for (let i = 0; i < valid.length; i += CHUNK_SIZE) chunks.push(valid.slice(i, i + CHUNK_SIZE));
  if (!chunks.length) chunks.push([]);

  chunks.forEach((chunk, idx) => {
    const parts: string[] = ["rateLimit { remaining cost resetAt }"];
    if (idx === 0 && includePersonal) {
      parts.push(`mine: search(query: "is:pr is:open archived:false author:@me", type: ISSUE, first: 30) { nodes { ... on PullRequest { ${PR_INDEX_FIELDS} } } }`);
      parts.push(`reviewRequested: search(query: "is:pr is:open archived:false review-requested:@me", type: ISSUE, first: 30) { nodes { ... on PullRequest { ${PR_INDEX_FIELDS} } } }`);
    }
    chunk.forEach((r, i) => {
      const [owner, name] = r.split("/");
      parts.push(`r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${PR_INDEX_FIELDS} } } }`);
    });
    if (parts.length > 1) queries.push(`query { ${parts.join("\n")} }`);
  });
  return queries;
}

export function buildPrDetailBatchQuery(batch: { repo: string; number: number }[]): string {
  const parts = ["rateLimit { remaining cost resetAt }"];
  batch.forEach((item, i) => {
    const [owner, name] = item.repo.split("/");
    parts.push(`d${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${item.number}) { number repository { nameWithOwner } ${PR_DETAIL_FIELDS} } }`);
  });
  return `query { ${parts.join("\n")} }`;
}

const GREEN_CHECK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL_CHECK = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED", "STALE"]);

export function normalizeCi(rollup: any): PrItem["ci"] {
  const nodes: any[] = rollup?.contexts?.nodes ?? [];
  const checks: PrCheck[] = [];
  let passed = 0, failed = 0, pending = 0;
  for (const c of nodes) {
    if (!c) continue;
    const isStatus = c.__typename === "StatusContext" || typeof c.context === "string";
    const name = String(isStatus ? c.context : c.name ?? "check");
    const url = isStatus ? c.targetUrl : c.detailsUrl;
    const raw = isStatus
      ? String(c.state ?? "").toUpperCase()
      : String(c.status ?? "").toUpperCase() === "COMPLETED"
        ? String(c.conclusion ?? "").toUpperCase()
        : "PENDING";
    let status: PrCheck["status"] = "pending";
    if (raw === "SKIPPED" || raw === "NEUTRAL") status = "skipped";
    else if (GREEN_CHECK.has(raw)) { status = "passed"; passed++; }
    else if (FAIL_CHECK.has(raw)) { status = "failed"; failed++; }
    else { status = "pending"; pending++; }
    checks.push({ name, status, ...(url ? { url } : {}) });
  }
  const total = checks.length;
  const rollupState = String(rollup?.state ?? "").toUpperCase();
  const state: PrItem["ci"]["state"] =
    !total && !rollupState ? "none"
      : failed > 0 || rollupState === "FAILURE" || rollupState === "ERROR" ? "failed"
        : pending > 0 || rollupState === "PENDING" || rollupState === "EXPECTED" ? "pending"
          : total > 0 || rollupState === "SUCCESS" ? "passed" : "none";
  return { state, total, passed, failed, pending, checks };
}

/** Latest meaningful review or Noop verdict comment from GitHub. */
export function pickLatestReview(node: any): PrReviewComment | undefined {
  const candidates: PrReviewComment[] = [];
  for (const r of node.reviews?.nodes ?? []) {
    if (!r) continue;
    const body = String(r.body ?? "").trim();
    const state = String(r.state ?? "");
    if (!body && state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    candidates.push({ author: String(r.author?.login ?? ""), state, body: body.slice(0, 1200), at: String(r.submittedAt ?? "") });
  }
  for (const c of node.comments?.nodes ?? []) {
    const body = String(c?.body ?? "").trim();
    if (!body) continue;
    // Include Noop verdict comments (start with ✅ / ❌ / 💡)
    if (/^[✅❌💡]/.test(body)) {
      const state = body.startsWith("✅") ? "APPROVED_COMMENT" : body.startsWith("❌") ? "CHANGES_REQUESTED_COMMENT" : "DECISION_COMMENT";
      candidates.push({ author: String(c.author?.login ?? ""), state, body: body.slice(0, 1200), at: String(c.createdAt ?? "") });
    }
  }
  candidates.sort((a, b) => b.at.localeCompare(a.at));
  return candidates[0];
}

/** All GitHub reviews, PR comments, and inline review thread replies from everyone, strictly newest-first. */
export function collectDiscussions(node: any): PrDiscussionItem[] {
  const out: PrDiscussionItem[] = [];
  const seen = new Set<string>();
  const add = (item: PrDiscussionItem) => {
    const key = `${item.author}|${item.at}|${item.body.slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  let seq = 0;
  for (const r of node.reviews?.nodes ?? []) {
    if (!r) continue;
    const body = String(r.body ?? "").trim();
    const state = String(r.state ?? "").toUpperCase();
    if (!body && state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    add({
      id: `rev-${++seq}`,
      kind: "review",
      author: String(r.author?.login ?? "unknown"),
      ...(r.author?.avatarUrl ? { avatarUrl: String(r.author.avatarUrl) } : {}),
      state,
      body: body.slice(0, 2000),
      at: String(r.submittedAt ?? ""),
    });
  }
  for (const c of node.comments?.nodes ?? []) {
    if (!c) continue;
    const body = String(c.body ?? "").trim();
    if (!body) continue;
    const state = body.startsWith("✅") ? "APPROVED" : body.startsWith("❌") ? "CHANGES_REQUESTED" : undefined;
    add({
      id: `cmt-${++seq}`,
      kind: "comment",
      author: String(c.author?.login ?? "unknown"),
      ...(c.author?.avatarUrl ? { avatarUrl: String(c.author.avatarUrl) } : {}),
      ...(state ? { state } : {}),
      body: body.slice(0, 2000),
      at: String(c.createdAt ?? ""),
    });
  }
  for (const t of node.reviewThreads?.nodes ?? []) {
    for (const c of t?.comments?.nodes ?? []) {
      if (!c) continue;
      const body = String(c.body ?? "").trim();
      if (!body) continue;
      add({
        id: `inl-${++seq}`,
        kind: "inline",
        author: String(c.author?.login ?? "unknown"),
        ...(c.author?.avatarUrl ? { avatarUrl: String(c.author.avatarUrl) } : {}),
        path: c.path ? String(c.path) : undefined,
        body: body.slice(0, 1500),
        at: String(c.createdAt ?? ""),
      });
    }
  }
  out.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return out.slice(0, 25);
}

/** Authoritative review status:
 *  1. Owner override in trusted local ledger (matching current head)
 *  2. Real GitHub review state (`reviewDecision` or `latestOpinionatedReviews` from non-authors)
 *  3. Trusted local `reviews/` ledger matching current `headSha` (handles owner's own PRs where GitHub forbids self-approve)
 *  Never trusts the spoofable GitHub `Approved` / `Request Changes` label! */
export function resolveReviewStatus(opts: {
  author: string;
  reviewDecision?: string | null;
  opinionatedReviews?: { state?: string; author?: { login?: string }; submittedAt?: string; commit?: { oid?: string } | null }[];
  labels?: string[];
  ledger?: PrLedgerEntry;
  unreviewedHead?: boolean;
  headSha: string;
}): { status: PrReviewStatus; source: PrReviewSource; stale: boolean; labelUnverified: boolean; reviewedAt?: string } {
  const authorLower = opts.author.toLowerCase();
  const realReviews = (opts.opinionatedReviews ?? []).filter((r) => r && String(r.author?.login ?? "").toLowerCase() !== authorLower);
  const states = realReviews.map((r) => String(r.state ?? "").toUpperCase());
  const latestGhAt = realReviews.map((r) => String(r.submittedAt ?? "")).sort().at(-1);
  const ghDec = String(opts.reviewDecision ?? "").toUpperCase();

  let status: PrReviewStatus = "pending";
  let source: PrReviewSource = "none";
  let reviewedAt = latestGhAt;

  // 1. Owner override on current head wins over everything
  if (opts.ledger?.ownerOverride && opts.ledger.matchesHead) {
    status = opts.ledger.verdict === "approve" ? "approved" : opts.ledger.verdict === "changes_requested" ? "changes_requested" : "needs_decision";
    source = "owner";
    reviewedAt = opts.ledger.date || reviewedAt;
  } else {
    // 2. Real GitHub review state
    const ghChanges = ghDec === "CHANGES_REQUESTED" || (!ghDec && states.includes("CHANGES_REQUESTED"));
    const ghApproved = ghDec === "APPROVED" || (!ghDec && states.includes("APPROVED") && !states.includes("CHANGES_REQUESTED"));

    if (ghChanges) {
      status = "changes_requested";
      source = "github";
    } else if (ghApproved) {
      status = "approved";
      source = "github";
    }

    // 3. Trusted local ledger for current head SHA:
    // - Authoritative for owner's own PRs (GitHub forbids self-approve)
    // - Also catches a newer ❌ or 💡 verdict on the current head even if an older Approve review still sits on GitHub
    if (opts.ledger && opts.ledger.matchesHead && !opts.unreviewedHead) {
      if (opts.ledger.verdict === "changes_requested") {
        status = "changes_requested";
        source = "ledger";
        reviewedAt = opts.ledger.date || reviewedAt;
      } else if (opts.ledger.verdict === "decision") {
        status = "needs_decision";
        source = "ledger";
        reviewedAt = opts.ledger.date || reviewedAt;
      } else if (opts.ledger.verdict === "approve" && status === "pending") {
        status = "approved";
        source = "ledger";
        reviewedAt = opts.ledger.date || reviewedAt;
      }
    }
  }

  // Pushed to since every Request Changes on it: the review has the next move.
  const asked = realReviews.filter((r) => String(r.state ?? "").toUpperCase() === "CHANGES_REQUESTED");
  const answered = status === "changes_requested" && source === "github" && asked.length > 0 && asked.every((r) => r.commit?.oid && r.commit.oid !== opts.headSha);
  const stale = Boolean(
    opts.unreviewedHead || answered ||
    (opts.ledger && opts.ledger.verdict !== "note" && !opts.ledger.matchesHead && source !== "github" && source !== "owner"),
  );
  const hasApprovedLabel = (opts.labels ?? []).some((l) => l.toLowerCase() === "approved");
  const labelUnverified = hasApprovedLabel && status !== "approved";

  return { status, source, stale, labelUnverified, reviewedAt };
}

type LocalPrLinks = {
  tasks: Map<string, PrLinkedTask[]>;
  reports: Map<string, PrPrivateReport[]>;
  decisions: Map<string, string>;
  task?: (id: string) => PrLinkedTask | undefined;
};

let cachedLinks: { at: number; value: LocalPrLinks } | null = null;

const PR_REF_RE = /\b([\w.-]+\/[\w.-]+)#(\d+)\b/g;
/** The PRs a text names, as a link or as owner/repo#12. */
const extractKeys = (text: string): string[] =>
  [...new Set([...prLinks(text), ...[...text.matchAll(PR_REF_RE)].map((m) => `${m[1].toLowerCase()}#${m[2]}`)])];

type IndexedTask = { stamp: string; item: PrLinkedTask; keys: string[]; reports: PrPrivateReport[] };
/** Task files as last read, by path: there are thousands of finished ones and they hardly change, so each is read once. */
const taskIndex = new Map<string, IndexedTask>();
/** Finished tasks older than this are not searched for PRs; one that a PR itself names (its branch, its ledger) still is found. */
const LINK_DAYS = 21;

/** What a task was asked to do for its PR; undefined when only its own words can tell. */
export function taskPrAction(meta: Record<string, any>): PrActionKind | undefined {
  const asked = String(meta.pr_action ?? "");
  return asked && asked !== "custom" ? (asked as PrActionKind) : undefined;
}

export function clearPrLinksCache() {
  cachedLinks = null;
}

export function resetPrLinksCache() {
  cachedLinks = null;
  taskIndex.clear();
}

function indexTask(path: string, state: string, st = statSync(path)): IndexedTask {
  const stamp = `${st.mtimeMs}:${st.size}`;
  const known = taskIndex.get(path);
  if (known?.stamp === stamp) return known;
  const { meta, body } = readDoc(path);
  const id = meta.id || fileId(path);
  const parsed = parseTaskBody(meta.title ?? id, body);
  const lastRun = parsed.runs.at(-1);
  // Avoid false links when a task's text mentions another PR in passing: what the task was started for and what its runs
  // reported come first, then the title and the last result, and only then the body.
  let keys = taskPrs(meta, lastRun?.summary);
  if (!meta.pr && !meta.prs) {
    const title = String(meta.title ?? ""), repo = String(meta.repo ?? "").trim().toLowerCase();
    let named = extractKeys(title);
    if (!named.length && repoOk(repo)) named = [...title.matchAll(/(?:^|[\s(])#(\d+)\b/g)].map((m) => `${repo}#${m[1]}`);
    keys = [...new Set([...keys, ...named])];
  }
  if (!keys.length && !meta.prs) keys = extractKeys(body.slice(0, 1800));
  const summary = lastRun?.summary?.trim().slice(0, 400);
  const action = taskPrAction(meta);
  const item: PrLinkedTask = {
    id,
    title: meta.title ?? id,
    state: state === "waiting" && (meta.wake_at || meta.wait_kind) ? "parked" : state,
    agent: meta.agent ?? "lead",
    ...(action ? { action } : {}),
    updatedAt: meta.finished ?? meta.started ?? meta.created ?? lastRun?.ts,
    ...(summary ? { summary } : {}),
  };
  // Private internal reports referenced in the task body or run summary
  const reports: PrPrivateReport[] = [];
  const subtitle = `${id} · ${meta.agent ?? "agent"}`;
  if (keys.length) {
    for (const m of body.matchAll(/\b(reports\/[\w./-]+\.m(?:arkdown|d))\b/gi)) reports.push({ path: m[1], name: basename(m[1]), kind: "file", subtitle });
    for (const m of body.matchAll(/(\/media\/[\w.-]+\.m(?:arkdown|d))\b/gi)) reports.push({ path: m[1], name: basename(m[1]), kind: "media", subtitle });
  }
  const entry = { stamp, item, keys, reports };
  taskIndex.set(path, entry);
  return entry;
}

/** A task by its id, wherever it is. */
function linkedTaskById(id: string): PrLinkedTask | undefined {
  for (const state of ["active", "inbox", "waiting", "blocked", "done", "failed"]) {
    const p = P("tasks", state, `${id}.md`);
    try { if (existsSync(p)) return indexTask(p, state).item; } catch { /* moved meanwhile */ }
  }
}

const TASK_RANK: Record<string, number> = { active: 0, inbox: 1, waiting: 2, parked: 2, blocked: 3 };
/** Running and queued ones first, then the newest. */
const byTaskOrder = (a: PrLinkedTask, b: PrLinkedTask) =>
  (TASK_RANK[a.state] ?? 4) - (TASK_RANK[b.state] ?? 4) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
/** Tasks a PR shows. The whole snapshot goes through the cloud in one piece, so the list stays short. */
const TASKS_PER_PR = 10;

/** Scan local tasks (open, and finished in the last LINK_DAYS) & open decisions (cached 15s so switching repos stays instant). */
export async function scanLocalPrLinks(opts: { noCache?: boolean } = {}): Promise<LocalPrLinks> {
  if (!opts.noCache && cachedLinks && Date.now() - cachedLinks.at < 15_000) {
    return cachedLinks.value;
  }
  const tasks = new Map<string, PrLinkedTask[]>();
  const reports = new Map<string, PrPrivateReport[]>();
  const decisions = new Map<string, string>();
  const there = new Set<string>();
  let read = 0;
  const since = Date.now() - LINK_DAYS * 86_400_000;

  for (const state of ["active", "inbox", "waiting", "blocked", "done", "failed"]) {
    for (const p of list(P("tasks", state), /^T-.*\.md$/)) {
      let t: IndexedTask;
      try {
        const st = statSync(p);
        if ((state === "done" || state === "failed") && st.mtimeMs < since) continue;
        // the first scan after a start reads thousands of files: let the daemon breathe in between
        if (!taskIndex.has(p) && ++read % 100 === 0) await Bun.sleep(0);
        t = indexTask(p, state, st);
      } catch { continue; } // moved to another folder since it was listed
      there.add(p);
      for (const k of t.keys) {
        const forPr = tasks.get(k) ?? [];
        if (!forPr.some((x) => x.id === t.item.id)) tasks.set(k, [...forPr, t.item]);
        const docs = reports.get(k) ?? [];
        for (const r of t.reports) if (!docs.some((x) => x.path === r.path)) docs.push(r);
        if (docs.length) reports.set(k, docs);
      }
    }
  }
  for (const p of taskIndex.keys()) if (!there.has(p)) taskIndex.delete(p);
  for (const arr of tasks.values()) arr.sort(byTaskOrder);

  for (const p of list(P("decisions", "open"), /^D-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    for (const k of extractKeys(`${meta.question ?? ""}\n${meta.options ?? ""}\n${body.slice(0, 1500)}`)) {
      if (!decisions.has(k)) decisions.set(k, meta.id);
    }
  }
  const value: LocalPrLinks = { tasks, reports, decisions, task: linkedTaskById };
  if (!opts.noCache) cachedLinks = { at: Date.now(), value };
  return value;
}

/** The newest of these cards that the owner answered about this PR with its current commit there. An answer from before the
 *  commit may be what the commit was made for ("only if you change X"), so it accepts nothing about it. */
function ownerAnswerOn(repo: string, number: number, cards: string[], committedAt: unknown): PrItem["ownerAccepted"] {
  const names = new RegExp(`${repo.replace(/[.]/g, "\\.")}(?:/pull/|#)${number}(?!\\d)`, "i");
  return cards.flatMap((id) => {
    const p = P("decisions", "closed", `${id}.md`);
    if (!existsSync(p)) return [];
    const { meta, body } = readDoc(p);
    return /^owner/.test(meta.answered_by ?? "") && meta.ignored !== "yes"
      && Date.parse(meta.answered) > Date.parse(String(committedAt ?? ""))
      && names.test(`${meta.question ?? ""}\n${meta.options ?? ""}\n${body}`)
      ? [{ id, at: String(meta.answered ?? "") }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at))[0];
}

export function normalizePrNode(
  node: any,
  opts: {
    ownerGithub: string;
    involvesMe: boolean;
    links: { tasks: Map<string, PrLinkedTask[] | PrLinkedTask>; reports?: Map<string, PrPrivateReport[]>; decisions: Map<string, string>; task?: LocalPrLinks["task"] };
    readLedger?: (repo: string, number: number) => string | null;
    nowMs?: number;
  },
): PrItem | null {
  const repo = String(node?.repository?.nameWithOwner ?? "").toLowerCase();
  const number = Number(node?.number ?? 0);
  if (!repo || !number) return null;
  // Never surface already merged or closed PRs (even if GitHub's search index or cache lagged).
  if (node?.state && String(node.state).toUpperCase() !== "OPEN") return null;

  const id = `${repo}#${number}`;
  const fullBody = String(node.body ?? "");
  const body = fullBody.slice(0, 8000);
  const headSha = String(node.headRefOid ?? "");
  const author = String(node.author?.login ?? "unknown");
  const labels = (node.labels?.nodes ?? []).map((l: any) => String(l?.name ?? "")).filter(Boolean);

  const relLedger = `reviews/${repo.replace("/", "__")}#${number}.md`;
  const ledgerRaw = opts.readLedger
    ? opts.readLedger(repo, number)
    : (() => {
        const fp = ledgerPath(repo, number);
        return existsSync(fp) ? readFileSync(fp, "utf8") : null;
      })();
  const parsedLedger = ledgerRaw
    ? parseReviewLedger(ledgerRaw, headSha)
    : { rounds: [], reportPaths: [], risks: { apiChange: false, perfRegression: false }, approvedOn: [] };
  const risks = detectBodyRisks(fullBody, parsedLedger.risks, parsedLedger.currentHeadText ?? "");

  const resolved = resolveReviewStatus({
    author,
    reviewDecision: node.reviewDecision,
    opinionatedReviews: node.latestOpinionatedReviews?.nodes ?? [],
    labels,
    ledger: parsedLedger.entry,
    unreviewedHead: parsedLedger.unreviewedHead,
    headSha,
  });

  const commitNode = node.commits?.nodes?.[0]?.commit;
  const ownerAccepted = ownerAnswerOn(repo, number, parsedLedger.approvedOn, commitNode?.committedDate);
  const ci = normalizeCi(commitNode?.statusCheckRollup);
  const unresolvedThreads = (node.reviewThreads?.nodes ?? []).filter((t: any) => t && t.isResolved === false).length;

  const allowedMethods: PrMergeMethod[] = [];
  if (node.repository?.squashMergeAllowed !== false) allowedMethods.push("squash");
  if (node.repository?.mergeCommitAllowed !== false) allowedMethods.push("merge");
  if (node.repository?.rebaseMergeAllowed !== false) allowedMethods.push("rebase");
  if (!allowedMethods.length) allowedMethods.push("squash");

  const mergeableRaw = String(node.mergeable ?? "UNKNOWN").toUpperCase();
  const mergeable: PrItem["mergeable"] =
    mergeableRaw === "MERGEABLE" || mergeableRaw === "CONFLICTING" ? mergeableRaw : "UNKNOWN";

  const nowMs = opts.nowMs ?? Date.now();
  // the latest of: head commit, the review that set the status (an owner override resets the clock), PR activity
  const lastTouch = Math.max(
    ...[commitNode?.committedDate, resolved.reviewedAt, commitNode?.committedDate ? undefined : (node.updatedAt ?? node.createdAt)]
      .map((v) => Date.parse(String(v ?? "")))
      .filter(Number.isFinite),
  );
  const staleRcDays =
    resolved.status === "changes_requested" && Number.isFinite(lastTouch)
      ? Math.max(0, Math.floor((nowMs - lastTouch) / 86_400_000))
      : 0;

  // Linked tasks (active + completed)
  const rawTaskEntry = opts.links.tasks.get(id);
  const named: PrLinkedTask[] = Array.isArray(rawTaskEntry)
    ? rawTaskEntry
    : rawTaskEntry
      ? [rawTaskEntry]
      : [];
  // The task whose branch this is, from the moment the PR opens: agents push as the owner, to `agent/<task>-…`. Anyone
  // else can name a branch the same, so only on the owner's PRs. And the tasks that reviewed it, from the ledger.
  const own = !!opts.ownerGithub && author.toLowerCase() === opts.ownerGithub.toLowerCase();
  const branchTask = own ? String(node.headRefName ?? "").match(/(?:^|[^A-Za-z0-9])(T-[A-Z]?\d{4,})(?![A-Za-z0-9])/)?.[1] : undefined;
  const ownTask = branchTask ? named.find((t) => t.id === branchTask) ?? opts.links.task?.(branchTask) : undefined;
  const reviewers = [...new Set(parsedLedger.rounds.map((r) => r.taskId).filter((t): t is string => !!t))]
    .filter((t) => t !== branchTask && !named.some((x) => x.id === t)).map((t) => opts.links.task?.(t)).filter((t): t is PrLinkedTask => !!t);
  const related = [...named.filter((t) => t !== ownTask), ...reviewers].sort(byTaskOrder);
  // the PR's own task always has a place, however many reviews came after it
  const linkedTasks = (ownTask ? [ownTask, ...related.slice(0, TASKS_PER_PR - 1)] : related.slice(0, TASKS_PER_PR)).sort(byTaskOrder)
    .map((t, i) => (i > 2 && (t.summary?.length ?? 0) > 160 ? { ...t, summary: `${t.summary!.slice(0, 159)}…` } : t));
  const activeTask = linkedTasks.find((t) => ["active", "inbox", "waiting", "parked", "blocked"].includes(t.state));

  // Private internal reports: ledger file + reports referenced in ledger + reports referenced in tasks
  const privateReports: PrPrivateReport[] = [];
  const pushReport = (r: PrPrivateReport) => {
    if (!privateReports.some((x) => x.path === r.path)) privateReports.push(r);
  };
  if (ledgerRaw) {
    pushReport({ path: relLedger, name: `${repo.split("/")[1]}#${number} 内部 Review 台账`, kind: "file", subtitle: relLedger });
  }
  for (const rp of parsedLedger.reportPaths) {
    pushReport({ path: rp, name: basename(rp), kind: rp.startsWith("/media/") ? "media" : "file", subtitle: rp });
  }
  for (const tr of opts.links.reports?.get(id) ?? []) pushReport(tr);

  // Build concise execution story ("经过") combining internal review rounds & task runs
  const story: PrStoryItem[] = [];
  for (const rd of parsedLedger.rounds.slice(0, 4)) {
    const tag = rd.ownerOverride ? "Owner 改判" : rd.verdict === "approve" ? "✅ Approve" : rd.verdict === "changes_requested" ? "❌ Request Changes" : rd.verdict === "decision" ? "💡 待拍板" : "Review";
    story.push({
      at: rd.date,
      kind: rd.ownerOverride ? "override" : "review",
      text: `${tag}${rd.round ? ` (第 ${rd.round} 轮)` : ""}：${rd.summary}`,
      taskId: rd.taskId,
    });
  }
  for (const lt of linkedTasks.slice(0, 4)) {
    if (story.some((s) => s.taskId === lt.id)) continue;
    story.push({
      at: lt.updatedAt ?? "",
      agent: lt.agent,
      kind: "task",
      text: lt.summary ? `${lt.title} — ${lt.summary}` : `${lt.title} (${lt.state})`,
      taskId: lt.id,
    });
  }

  return {
    id,
    repo,
    number,
    url: String(node.url ?? `https://github.com/${repo}/pull/${number}`),
    title: String(node.title ?? ""),
    body: body.slice(0, 8000),
    excerpt: prExcerpt(body),
    author,
    ...(node.author?.avatarUrl ? { authorAvatar: String(node.author.avatarUrl) } : {}),
    isDraft: Boolean(node.isDraft),
    createdAt: String(node.createdAt ?? ""),
    updatedAt: String(node.updatedAt ?? ""),
    baseRef: String(node.baseRefName ?? "main"),
    headRef: String(node.headRefName ?? ""),
    headSha,
    headRepo: node.headRepository?.nameWithOwner ? String(node.headRepository.nameWithOwner).toLowerCase() : undefined,
    maintainerCanModify: typeof node.maintainerCanModify === "boolean" ? node.maintainerCanModify : undefined,
    additions: Number(node.additions ?? 0),
    deletions: Number(node.deletions ?? 0),
    changedFiles: Number(node.changedFiles ?? 0),
    mergeable,
    mergeStateStatus: node.mergeStateStatus ? String(node.mergeStateStatus) : undefined,
    allowedMethods,
    reviewStatus: resolved.status,
    reviewSource: resolved.source,
    reviewStale: resolved.stale,
    ...(resolved.labelUnverified ? { labelUnverified: true } : {}),
    reviewedAt: resolved.reviewedAt,
    staleRcDays,
    risks,
    ledger: parsedLedger.entry,
    ...(ownerAccepted ? { ownerAccepted } : {}),
    ...(parsedLedger.rounds.length ? { ledgerRounds: parsedLedger.rounds } : {}),
    ...(ledgerRaw ? { ledgerPath: relLedger } : {}),
    latestReview: pickLatestReview(node),
    discussions: collectDiscussions(node),
    unresolvedThreads,
    ci,
    activeTask,
    ...(linkedTasks.length ? { linkedTasks } : {}),
    ...(privateReports.length ? { privateReports } : {}),
    ...(story.length ? { story: story.slice(0, 6) } : {}),
    decisionId: opts.links.decisions.get(id),
    involvesMe: opts.involvesMe || (!!opts.ownerGithub && author.toLowerCase() === opts.ownerGithub.toLowerCase()),
  };
}
