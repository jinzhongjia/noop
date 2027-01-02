// The owner's merge requests, kept until the PR is merged. One press of Merge is enough: prs.ts retries what GitHub refuses
// for a moment, has an agent resolve conflicts, and asks the owner again only when the PR is no longer what they approved.
// This file is the store and the checks; it talks to neither GitHub nor the task folder.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PrMergeMethod, PrMergeRequest } from "../app/prs";
import { HOME_DIR } from "./core";

export type MergeEntry = {
  id: string; // owner/repo#n
  repo: string;
  number: number;
  /** The commit that may be merged: what the owner saw, or what followed from it by merging the base branch. */
  headSha: string;
  method: PrMergeMethod;
  subject?: string;
  body?: string;
  title?: string;
  deleteBranch?: boolean;
  requestedAt: string;
  state: PrMergeRequest["state"];
  note: string;
  /** Epoch ms of the next try. */
  nextAt: number;
  /** Refusals in a row that look temporary. */
  tries: number;
  /** Refusals in a row that nobody recognised. */
  errors: number;
  /** Agent tasks started for this request. */
  rounds: number;
  taskId?: string;
  /** Commit an agent handed over: it vouches for how the conflicts up to there were resolved, not for other commits. */
  handover?: string;
  /** Why the agent's task ended without a commit to merge: the request stops here, also after a restart. */
  ended?: string;
  /** Times git could not say what changed since `headSha`. */
  unsure?: number;
  /** The branch the owner saw the PR go into. Another one means another diff, and other commits count as "its base". */
  baseRef?: string;
  /** The review ledger's last entry at the press: the owner decided over that one, not over a later one. */
  ledgerSeen?: string;
  /** The PR's title at the press. Only this one is replaced by the title the owner chose: an edit made later stays. */
  oldTitle?: string;
};

const FILE = () => join(HOME_DIR, "merge-queue.json"); // primary-local, like the inbox cursor: no agent task needs it
let entries: Map<string, MergeEntry> | null = null;
let memoryOnly = false;

function all(): Map<string, MergeEntry> {
  if (entries) return entries;
  entries = new Map();
  if (!memoryOnly && existsSync(FILE())) {
    try {
      for (const e of JSON.parse(readFileSync(FILE(), "utf8")) as MergeEntry[]) if (e?.id && e.headSha) entries.set(e.id, e);
    } catch (err) { console.error(`merge queue: ${err}`); }
  }
  return entries;
}

function save() {
  if (memoryOnly) return;
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(`${FILE()}.tmp`, JSON.stringify([...all().values()], null, 1));
  renameSync(`${FILE()}.tmp`, FILE()); // a crash mid-write must not lose the owner's requests
}

export const mergeEntries = (): MergeEntry[] => [...all().values()];
export const mergeEntry = (id: string): MergeEntry | undefined => all().get(id);
export function putMergeEntry(e: MergeEntry) { all().set(e.id, e); save(); }
export function dropMergeEntry(id: string): boolean { const had = all().delete(id); if (had) save(); return had; }
export function resetMergeQueueForTest() { memoryOnly = true; entries = new Map(); }

/** What the app shows on the PR. */
export const mergeRequestView = (e: MergeEntry): PrMergeRequest =>
  ({ state: e.state, note: e.note, at: e.requestedAt, ...(e.taskId ? { taskId: e.taskId } : {}) });

const RETRY_S = [3, 10, 30, 60, 120, 300, 600];
export const retryDelayMs = (tries: number): number => RETRY_S[Math.min(tries, RETRY_S.length - 1)] * 1000;

export type Refusal = "blocked" | "temporary" | "unknown";
/** Why GitHub (or the way to it) refused. "not mergeable" is temporary: the next look at the PR says whether it conflicts. */
export function classifyRefusal(error: string): Refusal {
  if (/base branch policy|required status check|review is required|protected branch|branch protection|repository rule/i.test(error)) return "blocked";
  if (/base branch was modified|try the merge again|not mergeable|merge already in progress|rate limit|timed? ?out|timeout|HTTP 5\d\d|bad gateway|service unavailable|connection|network|\bEOF\b|TLS|no such host|could not resolve host|error connecting/i.test(error)) return "temporary";
  return "unknown";
}

type Git = (args: string[]) => Promise<{ code: number; out: string; err: string }>;
export type HeadChange =
  | "base-only" // only the base branch was merged in, exactly as git does it: still what the owner approved
  | "resolved" // only merges of the base branch, but someone edited the result (a conflict)
  | "new-work" // other commits, or history was rewritten
  | "unknown"; // no local checkout, or git could not answer

/** Compares the approved commit with the current head, by content rather than by who pushed. */
export async function headChange(git: Git, number: number, baseRef: string, approved: string, head: string): Promise<HeadChange> {
  if ((await git(["fetch", "--quiet", "origin", baseRef, `pull/${number}/head`])).code !== 0) return "unknown";
  const base = `origin/${baseRef}`;
  for (const sha of [approved, head, base]) if ((await git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) return "unknown";
  // git answers "no" (or "conflicts") with 1; anything else, such as a time limit or a file it could not fetch, is no answer
  const grown = (await git(["merge-base", "--is-ancestor", approved, head])).code;
  if (grown !== 0) return grown === 1 ? "new-work" : "unknown";
  const added = await git(["rev-list", "--parents", head, `^${approved}`, `^${base}`]);
  if (added.code !== 0) return "unknown";
  let edited = false;
  for (const line of added.out.split("\n").filter(Boolean)) {
    const [sha, ours, theirs, ...more] = line.trim().split(" ");
    if (!theirs || more.length) return "new-work";
    const fromBase = (await git(["merge-base", "--is-ancestor", theirs, base])).code;
    if (fromBase !== 0) return fromBase === 1 ? "new-work" : "unknown";
    const auto = await git(["merge-tree", "--write-tree", ours, theirs]);
    const tree = await git(["rev-parse", `${sha}^{tree}`]);
    if (auto.code > 1 || tree.code !== 0) return "unknown";
    if (auto.code !== 0 || auto.out.split("\n")[0].trim() !== tree.out.trim()) edited = true;
  }
  return edited ? "resolved" : "base-only";
}
