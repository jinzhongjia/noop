// Dumb, hard-coded gates for irreversible / outward-facing actions.
// These are enforced mechanically (Claude Code --disallowedTools), not left to model judgment.
// To run a gated action, an agent must go through `needs_decision`; after owner approval the
// follow-up task is created with `gate_override: <decision id>` and the approvable gates (APPROVABLE_GATES) are
// relaxed until the task ends, including runs after it parks on "waiting" (D-0075); a new needs_decision or a
// finished run clears it. A decision card does not record which action it approves, so everything else stays denied.
import type { Cfg } from "./core";
import { GH_REST_GATES } from "./github";

const PROTECTED_PUSH_BRANCHES = ["main", "master"];
// --all and --mirror can include the protected branches.
const RESTRICTED_PUSH_FLAGS = ["--force", "-f", "--all", "--mirror"];

/** Explicit pushes to main/master: `origin main`, `-u origin main`,
 *  `HEAD:main`, `HEAD:refs/heads/main`, `+main`, `main --tags`, `git -C dir push ...` (T-J0438). A `*` inside a Claude Code
 *  rule is a wildcard over the whole command; rules that use it must not end in the legacy `:*` (it would read the `*`
 *  literally). Each Bash subcommand of `cd x && git push ...` is checked on its own. Branches that only contain the
 *  name (`agent/fix-main`, `main-docs`) still push; `noop push` runs git itself, outside the agent's Bash tool. */
export function defaultBranchPushGates(branches = PROTECTED_PUSH_BRANCHES): string[] {
  const refs = (b: string) => [` ${b}`, ` +${b}`, `:${b}`, ` refs/heads/${b}`, ` +refs/heads/${b}`, `:refs/heads/${b}`];
  return ["git push *", "git -C * push *"].flatMap((push) =>
    branches.flatMap((b) => refs(b).flatMap((r) => [`Bash(${push}${r})`, `Bash(${push}${r} *)`])));
}

/** A push that rewrites history or takes every branch, with the flag anywhere: `git push origin x --force`,
 *  `git -C dir push -f`, `git push origin +x`. ` --force*` also covers --force-with-lease. A `+` names a refspec only
 *  after a space, so `git push origin feat+x` still goes. */
export function restrictedPushGates(flags = RESTRICTED_PUSH_FLAGS): string[] {
  return ["git push", "git -C * push"].flatMap((push) => [
    ...flags.flatMap((f) => f === "--force" ? [`Bash(${push} ${f}*)`, `Bash(${push} * ${f}*)`]
      : f === "-f" ? ["-f", ...[..."uvnq46"].map((c) => `-${c}f`)]  // -f, -fu / -fv, and -uf / -vf: f clustered after another short flag
          .flatMap((x) => [`Bash(${push} ${x}*)`, `Bash(${push} * ${x}*)`])
      : [`Bash(${push} ${f})`, `Bash(${push} ${f} *)`, `Bash(${push} * ${f})`, `Bash(${push} * ${f} *)`]),
    `Bash(${push} * +*)`,
  ]);
}

const OTHER_APPROVABLE_GATES = [
  "Bash(gh pr merge:*)",
  "Bash(gh pr review --approve:*)",
  "Bash(gh release create:*)",
  "Bash(gh repo edit:*)",
  "Bash(cargo publish:*)",
  "Bash(npm publish:*)",
  "Bash(bun publish:*)",
];

/** "Must ask" actions (policies/autonomy.md): an owner decision may approve these for one task. */
export const APPROVABLE_GATES = [
  ...OTHER_APPROVABLE_GATES,
  ...defaultBranchPushGates(),
  ...restrictedPushGates(),
];

/** What a run is told about its own gates before it starts. An approval opens them for one task only, so a followup that
 *  quotes it is still refused: agents took that refusal for a fault of the machine and passed an approved release on to
 *  two more machines (T-H0099, T-J0213), or left it half done (T-J1225).
 *  `gh pr review --approve` is left out: reviewers do submit their verdict as an Approve review (policies/autonomy.md). */
export function approvalPrompt(approval?: string): string {
  const commands = `${OTHER_APPROVABLE_GATES.filter((g) => !g.includes("--approve")).map((g) => `\`${g.slice("Bash(".length, -":*)".length)}\``).join(", ")}, a force push, and \`git push\` to main or master`;
  if (!approval) return `# Owner approval
This task holds no owner approval, so these commands are refused before they run, on every machine: ${commands}. An approval the task text quotes from another task does not count: it stays with the task that asked. A refusal is this gate, not a fault of the machine or its login: do not retry it, work around it or hand the step to another task. When a step needs one of them and nothing above gives you another command for it, do everything else first, then return "needs_decision" with an option that says you run it ("A: I publish foo 1.2.0 to crates.io now"): the owner's answer opens the gate for this task. A pull request that only waits to be merged needs no card.`;
  return `# Owner approval
This task holds the owner's approval ${approval}. It covers what the chosen option says and nothing more; that may be none of the commands here. It stays with this task: a followup does not get it, and is refused ${commands}. So run an approved step that needs one of them yourself; everything else can go to followups as usual. If this machine lacks what a step needs (a registry login, a signing key), save what the next run needs (push the branch, notes under reports/), then return "waiting" with an extra field "move_to": "<host>", a name from fleet/hosts/: this task then continues on that machine, still approved. The approval ends when you return "delegated", "needs_decision" or "done"; while approved steps are left, return "waiting" (its followups are created too).`;
}

/** Never a legitimate outcome of a decision card: denied even under gate_override. */
export const ALWAYS_GATES = [
  "Bash(gh repo delete:*)",
  "Bash(gh secret:*)",
  "Bash(rm -rf /:*)",
  "Bash(rm -rf ~:*)",
  // Kill by pattern hits other tasks' processes on a shared machine. On macOS, pkill stops reading options at the
  // pattern, so `pkill -f "cargo build" -U jason` also matches "jason" and killed every running agent (T-J0030).
  // Agents kill their own processes by PID instead.
  "Bash(pkill:*)",
  "Bash(killall:*)",
];

export const DEFAULT_GATES = [...APPROVABLE_GATES, ...ALWAYS_GATES];

function denied(cfg: Cfg, override: boolean, defaults = DEFAULT_GATES): string[] {
  // `extra` is the owner's hard-block list and a card cannot say which entry it approved, so it stays denied.
  // REST-loop gates are quota etiquette and relax as before: an approved settings change may need one `gh api repos/...`.
  if (override) return [...ALWAYS_GATES, ...(cfg.gates?.extra ?? [])];
  return [...defaults, ...(cfg.gates?.github_rest === false ? [] : GH_REST_GATES), ...(cfg.gates?.extra ?? [])];
}

export function claudeDisallowed(cfg: Cfg, override = false): string[] {
  return denied(cfg, override);
}

/** Claude Code tool names as OpenCode v2 names them (its tools in 2.5.1: shell, read, write, edit, glob, grep,
 *  webfetch, websearch, subagent, skill, question). A name missing here is lower-cased, which is OpenCode's own style. */
const OPENCODE_TOOLS: Record<string, string> = {
  Bash: "shell", Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Glob: "glob", Grep: "grep",
  WebFetch: "webfetch", WebSearch: "websearch", Task: "subagent", Agent: "subagent", Skill: "skill",
};
export type OpencodeDenies = Record<string, "deny" | Record<string, "deny">>;

/** The gates as OpenCode `permission` entries. OpenCode has no --disallowedTools; a `deny` in its config refuses the
 *  call even under `--auto`, and like Claude it checks each subcommand of `cd x && git push …` on its own (verified
 *  with opencode 2.5.1). A bare tool (`Bash`, `WebFetch`) denies the whole tool; `Tool(pattern)` denies matching calls,
 *  a legacy `prefix:*` being the glob `prefix*`. MCP tools are `<server>_<tool>` there, so `mcp__srv` and
 *  `mcp__srv__*` are `srv_*`.
 *  Only denies: an `allow` here would also lift the owner's own OpenCode rules. */
export function opencodeDenies(rules: string[]): OpencodeDenies {
  const out: OpencodeDenies = {};
  for (const r of rules) {
    const m = r.match(/^(mcp__[\w-]+(?:__(?:[\w-]+|\*))?|mcp__\*|[A-Za-z]\w*)(?:\((.+)\))?$/s);
    if (!m) continue;
    const [, name, arg] = m as unknown as [string, string, string | undefined];
    const mcp = name.startsWith("mcp__") ? name.slice(5).split("__") : null;
    // `mcp__srv` and `mcp__srv__*` are every tool of srv; a bare `mcp__*` every MCP tool, which OpenCode names
    // `<server>_<tool>`: `*_*` (it also covers a built-in tool with `_` in its name, so it errs towards refusing)
    const tool = mcp ? (mcp[0] === "*" ? "*_*" : mcp.length > 1 ? mcp.join("_") : `${mcp[0]}_*`) : OPENCODE_TOOLS[name] ?? name.toLowerCase();
    const cur = out[tool];
    if (cur === "deny") continue;
    if (arg === undefined) { out[tool] = "deny"; continue; }
    out[tool] = { ...(cur ?? {}), [arg.replace(/:\*$/, "*")]: "deny" };
  }
  return out;
}


export { devinDenies } from "./devin-config";
