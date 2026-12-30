// Compares the commit an owner approved with a pull request's current head. Ported from upstream huacnlee/noop merge-queue.ts.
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
