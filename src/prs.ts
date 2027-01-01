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

// ------------------------------------------------------------------ ledger & risk parsing

/** Ledger file path for a PR: `reviews/<owner>__<repo>#<number>.md`. */
export function ledgerPath(repo: string, number: number): string {
  return P("reviews", `${repo.replace("/", "__")}#${number}.md`);
}

function shaMatches(recorded: string | undefined, current: string): boolean {
  if (!recorded || !current) return false;
  const a = recorded.toLowerCase(), b = current.toLowerCase();
  return a.length >= 7 && (b.startsWith(a) || a.startsWith(b));
}

/** Ways a review says the public API stays as it is: "No new public API", "Public API: none", "no source/API change", "无公开 API 变化", "公开 API 不变". */
export const NO_API_RE = new RegExp([
  String.raw`\b(?:no|without)\s+(?:(?:any|new|added|other|further|additional|app-facing)\s+)*(?:[\w-]+\s*\/\s*)*(?:public\s+api|api|pub\s+(?:name|item)s?)\b`,
  String.raw`\bapi\b[^\n:：]{0,24}[:：]\s*\**\s*(?:none\b(?!\s+of)|no(?=\s*(?:$|[\n.,;(—-]|changes?\b|new\b|additions?\b))|n\/a|unchanged|无|没有)`,
  String.raw`\bapi\s+(?:is\s+|stays\s+)?unchanged\b|\bapi\s+does\s+not\s+change\b`,
  String.raw`(?:无|没有|未)(?:新增|新的|新|变更|改动|改变|增加|引入|涉及|任何|公开|对外|public|[\s/、或])*api`,
  String.raw`不(?:涉及|改变|影响)(?:任何|公开|对外|public|\s)*api`,
  String.raw`api\s*(?:不变|没变|没有变|无变|未变)`,
].join("|"), "i");
const API_CHANGE_RE = /\bpublic\s+api\b|\bnew\s+pub\b|\bapi\s+(?:card|shape|change|addition|breaking)\b|新增\s*(?:public\s*)?api|公开\s*api/i;
const PERF_REGRESSION_RE = /(?:important\s*\(perf|important:[^\n]*\+\d+(?:\.\d+)?\s*%|regression|slower|性能回退|变慢|zero\s+regression|not\s+accepted|costs?\s*\+|peak\s+memory|instructions\s*\+|could\s+not\s+measure|未实测)/i;
/** Words that match PERF_REGRESSION_RE and report no slowdown: a "regression test", "not a regression", "没有变慢". */
const PERF_HARMLESS_RE = /\bregression[\s-]+(?:pixel\s+)?(?:tests?|fixtures?|coverage)\b|\bnot\s+a\s+regression\b|\bzero[\s-]+regression\s+rule\b|\b(?:not|no(?:\s+(?:case|row|shape|file)s?)?)\s+slower\b|\bpeak\s+memory\s+(?:is\s+)?(?:equal|unchanged|the\s+same|level|at\s+or\s+below)\b|(?:无|没有|未见?)(?:任何|场景|性能|\s)*(?:变慢|回退)/gi;
const PERF_CLEAN_RE = /\b0\s+of\s+\d+\s+files?\s+slower\b|\ball\s+shapes\s*[≤<=]\s*main\b|无性能回退|no\s+(?:perf(?:ormance)?\s+)?regression/i;

/** Parse `reviews/<owner>__<repo>#<n>.md` into the latest entry, all rounds, private report paths, and API/perf/security signals. */
export function parseReviewLedger(content: string, currentHeadSha: string): {
  entry?: PrLedgerEntry;
  rounds: PrLedgerEntry[];
  reportPaths: string[];
  risks: PrRiskFlags;
  unreviewedHead?: boolean;
  /** Raw text of the entry that is authoritative for the current head (absent when no entry covers this head). */
  currentHeadText?: string;
  /** Raw text of the latest decisive entry, whatever head it covers. */
  latestText?: string;
} {
  const risks: PrRiskFlags = { apiChange: false, perfRegression: false };
  const rawSections = content.split(/^##\s+/m).slice(1);
  if (!rawSections.length) return { rounds: [], reportPaths: [], risks };

  const entries: (PrLedgerEntry & { raw: string })[] = [];
  const reportPaths = new Set<string>();
  let unreviewedHead = false;

  for (const m of content.matchAll(/\b(reports\/[\w./-]+\.m(?:arkdown|d))\b/gi)) reportPaths.add(m[1]);
  for (const m of content.matchAll(/(\/media\/[\w.-]+\.m(?:arkdown|d))\b/gi)) reportPaths.add(m[1]);

  for (const sec of rawSections) {
    const lines = sec.split("\n");
    const head = lines[0]?.trim() ?? "";
    const bodyLines = lines.slice(1).map((l) => l.trim()).filter(Boolean);
    const raw = `${head}\n${bodyLines.join("\n")}`;

    if (/NOT REVIEWED YET/i.test(raw)) unreviewedHead = true;

    const date = head.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    const taskId = head.match(/\b(T-[A-Z]?\d{3,})\b/)?.[1];
    const headSha = head.match(/\bhead\s+([0-9a-f]{7,40})\b/i)?.[1];
    const roundMatch = head.match(/\bround\s+(\d+)\b/i);
    const round = roundMatch ? Number(roundMatch[1]) : undefined;
    const ownerOverride = /\bowner\s+override\b/i.test(head) || /owner:/i.test(head);

    let verdict: PrLedgerEntry["verdict"] = "note";
    if (/✅|\bApprove(?:d)?\b/i.test(head) && !/replaces the ✅|Request Changes|❌/i.test(head)) verdict = "approve";
    if (/❌|\bRequest Changes\b/i.test(head)) verdict = "changes_requested";
    if (/💡/.test(head)) verdict = "decision";
    // Handle heads like "✅ Approve (replaces Request Changes)" where ✅ is the new verdict
    if (/✅\s*Approve/i.test(head) && !/replaces the ✅/i.test(head)) verdict = "approve";
    if (/❌\s*Request Changes/i.test(head)) verdict = "changes_requested";

    // Prioritize Important / Public API / Scope bullets in the concise summary
    const bullets = bodyLines
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim())
      .filter((l) => !/^security:/i.test(l) && !/^(?:Probes?|Bench|Script):/i.test(l));
    const important = bullets.filter((b) => /^(?:Important|Public API|Scope|Fix ready)/i.test(b));
    const picked = (important.length ? important : bullets).slice(0, 3);
    const summary = (picked.join(" ") || head).slice(0, 500);

    const securityLine = bodyLines.find((l) => /security:/i.test(l));
    if (securityLine) {
      const m = securityLine.match(/security:\s*(.+)$/i);
      if (m) risks.security = m[1].trim().slice(0, 120);
    }

    entries.push({
      date,
      taskId,
      headSha,
      verdict,
      round,
      summary,
      ownerOverride,
      matchesHead: shaMatches(headSha, currentHeadSha),
      raw,
    });
  }

  // Latest decisive entry (or latest entry if none decisive)
  const latest = [...entries].reverse().find((e) => e.verdict !== "note") ?? entries.at(-1);
  if (latest) {
    // The heading names the task, head and verdict, so it can raise a flag but is never the text shown for it.
    const [heading = "", ...lines] = latest.raw.split("\n");
    const saysApi = (l: string) => API_CHANGE_RE.test(l);
    const saysSlower = (l: string) => PERF_REGRESSION_RE.test(l.replace(PERF_HARMLESS_RE, ""));
    const shown = (l?: string) => l?.replace(/^-\s*/, "").trim().slice(0, 140);
    const fixed = lines.some((l) => l.startsWith("- check: ")); // written by `noop pr review`: fixed lines, no guessing from words
    if (fixed) {
      const api = lines.find((l) => l.startsWith("- Public API: ")), lost = lines.find((l) => /^- perf: .* · slower\b/.test(l));
      if (api) { risks.apiChange = true; risks.apiSummary = shown(api); }
      if (lost) { risks.perfRegression = true; risks.perfSummary = shown(lost); }
      latest.raw = `${heading}\n${api ?? "- api: none"}`; // all that `detectBodyRisks` may read out of it
    }
    if (!fixed && !NO_API_RE.test(latest.raw) && [heading, ...lines].some(saysApi)) {
      risks.apiChange = true;
      risks.apiSummary = shown(lines.find(saysApi));
    }
    if (!fixed && !PERF_CLEAN_RE.test(latest.raw) && [heading, ...lines].some(saysSlower)) {
      risks.perfRegression = true;
      risks.perfSummary = shown(lines.find(saysSlower));
    }
    if (latest.matchesHead && !/NOT REVIEWED YET/i.test(latest.raw)) unreviewedHead = false;
  }

  const rounds = entries.map(({ raw: _, ...e }) => e).reverse().slice(0, 6);
  if (!latest) return { rounds, reportPaths: [...reportPaths], risks, unreviewedHead };
  // An owner override on the current head outranks later ordinary reviews of the same head
  const ownerLatest = [...entries].reverse().find((e) => e.ownerOverride && e.matchesHead && e.verdict !== "note");
  const chosen = ownerLatest ?? latest;
  const { raw: _, ...entry } = chosen;
  return { entry, rounds, reportPaths: [...reportPaths], risks, unreviewedHead, latestText: latest.raw, ...(chosen.matchesHead ? { currentHeadText: chosen.raw } : {}) };
}

/** Text of the `## Public API` section of a PR description, up to the next heading of its level or above, "" without one. */
export function apiSectionOf(body: string): string {
  const text = body.replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/^```[\s\S]*?^```/gm, (code) => code.replace(/^#/gm, " #"));
  const heading = text.match(/^(#{1,3})\s*Public API[^\n]*\n/im);
  if (!heading) return "";
  const rest = text.slice(heading.index! + heading[0].length);
  const end = rest.search(new RegExp(`^#{1,${heading[1].length}}\\s`, "m"));
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}
const saysSomething = (text: string) => /[\p{L}\p{N}]/u.test(text);
/**
 * What a section says: the text before its first subheading, or without one the text under each ("### Rust", "### TSX").
 * A subheading with nothing under it counts when it is itself a name: "### `Tree::on_press`", not "### `workspace-lib`".
 */
function statementsOf(section: string): string[] {
  const [intro, ...groups] = section.split(/^(?=#{2,6}\s)/m);
  if (saysSomething(intro) && !/^#{2,6}\s/.test(intro)) return [intro];
  return (/^#{2,6}\s/.test(intro) ? [intro, ...groups] : groups).flatMap((group) => {
    const [heading, ...lines] = group.split("\n"), text = lines.join("\n");
    return saysSomething(text) ? [text] : /`[^`]*(?:::|[(<.A-Z])[^`]*`/.test(heading) ? [heading.replace(/^#+\s*/, "")] : [];
  });
}
/**
 * The section opens with "None" or the like, and names nothing hidden after it: "None for apps. `x` is new and hidden from the docs".
 * One that goes straight into headings ("### Rust", "### TSX") changes nothing only when that holds under each of them.
 */
export function changesNothing(section: string): boolean {
  if (/doc\(hidden\)|hidden from the docs/i.test(section)) return false;
  return statementsOf(section).every((text) => {
    const first = text.trim().split("\n")[0].replace(/^[-*_`\s]+/, "").trim();
    return NO_API_RE.test(first) || /^(?:none(?:\b|_)(?!\s+of)|n\/a|not applicable|unchanged|no(?:\s+(?:new\s+(?:public\s+)?names?|changes?))?\W*$|无|没有)/i.test(first);
  });
}

/** Also flag a `## Public API` section of the PR body that lists a change, unless the review says there is none. */
export function detectBodyRisks(body: string, base: PrRiskFlags, ledgerText = ""): PrRiskFlags {
  const risks: PrRiskFlags = { ...base };
  const section = apiSectionOf(body);
  // the first line that says something: no subheading, empty bullet, table rule, code fence, or "None" of an earlier group
  const said = statementsOf(section);
  const first = (said.find((text) => !changesNothing(text)) ?? said[0])?.split("\n").find((l) => saysSomething(l) && !/^\s*```/.test(l));
  if (!risks.apiChange && first && !changesNothing(section) && !NO_API_RE.test(ledgerText)) {
    risks.apiChange = true;
    risks.apiSummary = first.replace(/^\s*[-*]\s+/, "").trim().slice(0, 140);
  }
  return risks;
}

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
function scanLocalPrLinks(): LocalPrLinks {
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
    : { rounds: [], reportPaths: [], risks: { apiChange: false, perfRegression: false } };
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
    const links = scanLocalPrLinks();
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

export async function ownerOverridePr(
  cfg: Cfg,
  input: OverridePrInput,
): Promise<{ ok: true; message: string; taskId?: string } | { ok: false; error: string }> {
  const repo = String(input.repo ?? "").trim().toLowerCase();
  const number = Number(input.number);
  const targetStatus = input.status;
  const reason = String(input.reason ?? "").trim().slice(0, 800);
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
    journal(hostName(cfg), `🏷️ owner override ${prId} -> ${targetStatus}${reason ? `: ${reason.slice(0, 80)}` : ""}`);
    await _commitPush(`owner override ${prId}`).catch(() => {});
  });

  // Update cached item immediately
  let staleCache = false;
  snapshot = {
    ...snapshot,
    items: sortPrs(snapshot.items.map((x) => {
      if (x.id !== prId) return x;
      // cached head differs from the head that was reviewed: don't attach the verdict to the wrong head; refresh below
      if (!shaMatches(x.headSha, live.headRefOid)) { staleCache = true; return x; }
      return {
        ...x,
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
          summary: reason || (targetStatus === "approved" ? "Owner override: Approved" : "Owner override: Request Changes"),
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
      note: reason ? `Owner requested changes on ${prId}: ${reason}` : `Follow up on owner's Request Changes for ${prId}.`,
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
  const note = String(input.note ?? "").trim().slice(0, 1200);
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
