// Batched GitHub GraphQL fetch, normalization and local PR link extraction (split out of prs.ts).
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type {
  PrCheck, PrItem, PrLedgerEntry, PrLinkedTask, PrMergeMethod, PrPrivateReport, PrReviewComment, PrReviewSource, PrReviewStatus, PrRiskFlags, PrStoryItem,
} from "../app/prs";
import { prExcerpt, STALE_RC_DAYS } from "../app/prs";
import { parseTaskBody } from "../cloud/src/tools";
import { type Cfg, P, list, readDoc, validOwnerRepo } from "./core";
import { detectBodyRisks, ledgerPath, parseReviewLedger, shaMatches } from "./pr-ledger";

const repoOk = (r: string) => validOwnerRepo(r);

// ------------------------------------------------------------------ GraphQL fetch & normalization

const PR_NODE_FIELDS = `
  url number title body isDraft createdAt updatedAt
  baseRefName headRefName headRefOid maintainerCanModify
  additions deletions changedFiles
  mergeable mergeStateStatus reviewDecision
  author { login }
  headRepository { nameWithOwner }
  repository { nameWithOwner squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
  labels(first: 20) { nodes { name } }
  reviewThreads(first: 50) { nodes { isResolved } }
  latestOpinionatedReviews(last: 10) { nodes { state submittedAt body author { login } } }
  reviews(last: 10) { nodes { state submittedAt body author { login } } }
  comments(last: 12) { nodes { body createdAt author { login } } }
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
  // Batch up to 8 repos per GraphQL request to stay well under GitHub's node/timeout ceiling.
  const CHUNK_SIZE = 8;
  const chunks: string[][] = [];
  for (let i = 0; i < valid.length; i += CHUNK_SIZE) chunks.push(valid.slice(i, i + CHUNK_SIZE));
  if (!chunks.length) chunks.push([]);

  chunks.forEach((chunk, idx) => {
    const parts: string[] = [];
    if (idx === 0 && includePersonal) {
      parts.push(`mine: search(query: "is:pr is:open archived:false author:@me", type: ISSUE, first: 35) { nodes { ... on PullRequest { ${PR_NODE_FIELDS} } } }`);
      parts.push(`reviewRequested: search(query: "is:pr is:open archived:false review-requested:@me", type: ISSUE, first: 35) { nodes { ... on PullRequest { ${PR_NODE_FIELDS} } } }`);
    }
    chunk.forEach((r, i) => {
      const [owner, name] = r.split("/");
      parts.push(`r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequests(states: OPEN, first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${PR_NODE_FIELDS} } } }`);
    });
    if (parts.length) queries.push(`query { ${parts.join("\n")} }`);
  });
  return queries;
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
function pickLatestReview(node: any): PrReviewComment | undefined {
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

/** Authoritative review status:
 *  1. Owner override in trusted local ledger (matching current head)
 *  2. Real GitHub review state (`reviewDecision` or `latestOpinionatedReviews` from non-authors)
 *  3. Trusted local `reviews/` ledger matching current `headSha` (handles owner's own PRs where GitHub forbids self-approve)
 *  Never trusts the spoofable GitHub `Approved` / `Request Changes` label! */
export function resolveReviewStatus(opts: {
  author: string;
  reviewDecision?: string | null;
  opinionatedReviews?: { state?: string; author?: { login?: string }; submittedAt?: string }[];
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

  const stale = Boolean(
    opts.unreviewedHead ||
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
};

/** Scan local tasks (open + recent completed/failed) & open decisions once per refresh so every PR carries
 *  its private Noop task conclusions, internal review reports, and execution story. */
export function scanLocalPrLinks(): LocalPrLinks {
  const tasks = new Map<string, PrLinkedTask[]>();
  const reports = new Map<string, PrPrivateReport[]>();
  const decisions = new Map<string, string>();
  const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;
  const PR_REF_RE = /\b([\w.-]+\/[\w.-]+)#(\d+)\b/g;

  const extractKeys = (text: string): string[] => {
    const out = new Set<string>();
    for (const m of text.matchAll(PR_URL_RE)) out.add(`${m[1].toLowerCase()}#${m[2]}`);
    for (const m of text.matchAll(PR_REF_RE)) out.add(`${m[1].toLowerCase()}#${m[2]}`);
    return [...out];
  };

  const addReport = (key: string, r: PrPrivateReport) => {
    const arr = reports.get(key) ?? [];
    if (!arr.some((x) => x.path === r.path)) {
      arr.push(r);
      reports.set(key, arr);
    }
  };

  // Open tasks: scan all; done/failed: scan the 120 newest files to stay fast and cheap.
  const scanFolder = (state: string, limit?: number) => {
    let paths = list(P("tasks", state), /^T-.*\.md$/);
    if (limit && paths.length > limit) {
      // newest by mtime, not the last names alphabetically (T-10000 sorts before T-9999)
      paths = paths.map((p) => { let m = 0; try { m = statSync(p).mtimeMs; } catch {} return { p, m }; })
        .sort((a, b) => b.m - a.m).slice(0, limit).map((x) => x.p);
    }
    for (const p of paths) {
      const { meta, body } = readDoc(p);
      const explicitPr = meta.pr ? String(meta.pr).toLowerCase() : "";
      const keys = extractKeys(`${explicitPr}\n${meta.title ?? ""}\n${body.slice(0, 2500)}`);
      if (!keys.length) continue;
      const parsed = parseTaskBody(meta.title ?? meta.id, body);
      const lastRun = parsed.runs.at(-1);
      const summary = lastRun?.summary?.trim().slice(0, 400);
      const taskItem: PrLinkedTask = {
        id: meta.id,
        title: meta.title ?? meta.id,
        state: state === "waiting" && (meta.wake_at || meta.wait_kind) ? "parked" : state,
        agent: meta.agent ?? "lead",
        updatedAt: meta.finished ?? meta.started ?? meta.created ?? lastRun?.ts,
        ...(summary ? { summary } : {}),
      };
      // Extract private internal reports referenced in the task body or run summary
      const reportRefs: PrPrivateReport[] = [];
      for (const m of body.matchAll(/\b(reports\/[\w./-]+\.m(?:arkdown|d))\b/gi)) {
        reportRefs.push({ path: m[1], name: basename(m[1]), kind: "file", subtitle: `${meta.id} · ${meta.agent ?? "agent"}` });
      }
      for (const m of body.matchAll(/(\/media\/[\w.-]+\.m(?:arkdown|d))\b/gi)) {
        reportRefs.push({ path: m[1], name: basename(m[1]), kind: "media", subtitle: `${meta.id} · ${meta.agent ?? "agent"}` });
      }
      for (const k of keys) {
        const listForPr = tasks.get(k) ?? [];
        if (!listForPr.some((x) => x.id === taskItem.id)) {
          listForPr.push(taskItem);
          tasks.set(k, listForPr);
        }
        for (const r of reportRefs) addReport(k, r);
      }
    }
  };

  for (const s of ["active", "inbox", "waiting", "blocked"]) scanFolder(s);
  scanFolder("done", 120);
  scanFolder("failed", 40);

  // Sort each PR's tasks: active/queued first, then newest updatedAt
  const rank = (s: string) => (s === "active" ? 0 : s === "inbox" ? 1 : s === "waiting" || s === "parked" ? 2 : s === "blocked" ? 3 : 4);
  for (const [k, arr] of tasks) {
    arr.sort((a, b) => rank(a.state) - rank(b.state) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    tasks.set(k, arr.slice(0, 6));
  }

  for (const p of list(P("decisions", "open"), /^D-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    for (const k of extractKeys(`${meta.question ?? ""}\n${meta.options ?? ""}\n${body.slice(0, 1500)}`)) {
      if (!decisions.has(k)) decisions.set(k, meta.id);
    }
  }
  return { tasks, reports, decisions };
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
    links: { tasks: Map<string, PrLinkedTask[] | PrLinkedTask>; reports?: Map<string, PrPrivateReport[]>; decisions: Map<string, string> };
    readLedger?: (repo: string, number: number) => string | null;
    nowMs?: number;
  },
): PrItem | null {
  const repo = String(node?.repository?.nameWithOwner ?? "").toLowerCase();
  const number = Number(node?.number ?? 0);
  if (!repo || !number) return null;

  const id = `${repo}#${number}`;
  const body = String(node.body ?? "");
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
  const risks = detectBodyRisks(body, parsedLedger.risks, parsedLedger.currentHeadText ?? "");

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
  const linkedTasks: PrLinkedTask[] = Array.isArray(rawTaskEntry)
    ? rawTaskEntry
    : rawTaskEntry
      ? [rawTaskEntry]
      : [];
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
    body: body.slice(0, 4000),
    excerpt: prExcerpt(body),
    author,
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
