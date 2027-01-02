// PR review ledger parsing and risk extraction (split out of prs.ts).
import type { PrLedgerEntry, PrRiskFlags } from "../app/prs";
import { P } from "./core";

// ------------------------------------------------------------------ ledger & risk parsing

/** Ledger file path for a PR: `reviews/<owner>__<repo>#<number>.md`. */
export function ledgerPath(repo: string, number: number): string {
  return P("reviews", `${repo.replace("/", "__")}#${number}.md`);
}

export function shaMatches(recorded: string | undefined, current: string): boolean {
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
  /** Decision cards an approval of the current head names. */
  approvedOn: string[];
} {
  const risks: PrRiskFlags = { apiChange: false, perfRegression: false };
  const rawSections = content.split(/^##\s+/m).slice(1);
  if (!rawSections.length) return { rounds: [], reportPaths: [], risks, approvedOn: [] };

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
  const origLatestRaw = latest?.raw ?? "";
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
  if (!latest) return { rounds, reportPaths: [...reportPaths], risks, unreviewedHead, approvedOn: [] };
  // An owner override on the current head outranks later ordinary reviews of the same head
  const ownerLatest = [...entries].reverse().find((e) => e.ownerOverride && e.matchesHead && e.verdict !== "note");
  const chosen = ownerLatest ?? latest;
  const chosenRaw = chosen === latest ? origLatestRaw : chosen.raw;
  const approvedOn = chosen.verdict === "approve" && chosen.matchesHead
    ? [...new Set(chosenRaw.match(/\bD-[A-Z]?\d{3,}\b/g) ?? [])]
    : [];
  const { raw: _, ...entry } = chosen;
  return { entry, rounds, reportPaths: [...reportPaths], risks, unreviewedHead, latestText: latest.raw, approvedOn, ...(chosen.matchesHead ? { currentHeadText: chosen.raw } : {}) };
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
