// Devin CLI PreToolUse hook (written into a run's config by src/devin-config.ts). Devin runs it before a tool call with
// the call as JSON on stdin; exit 2 blocks the call and stderr tells the agent why. Policies:
//   gates <rules.json>  shell commands (`exec`) that break one of Noop's gates. Devin's own `Exec(prefix)` rules only
//                       match prefixes, so wildcard gates like `git push * main` need this.
//   guest <root>        a guest worker: only reading, searching and editing files inside root, never an agent config file
//   none                no tool at all (one-shot answers)
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { AGENT_CONFIG_ENTRIES } from "./devin-config";
import { blockedBy } from "./gate-match";

/** Devin's file tools a guest may use (verified names: read, grep, edit, write). */
const GUEST_READ = new Set(["read", "grep", "glob", "ls", "list", "find"]);
const GUEST_WRITE = new Set(["edit", "write", "multi_edit", "multiedit"]);
const GUEST_FREE = new Set(["todo_write", "todowrite", "todo"]);

/** A path as it really is on disk, through symlinks, for a file that may not exist yet. */
function real(p: string): string {
  let cur = p, rest: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { rest.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur); }
  try { return resolve(realpathSync(cur), ...rest); } catch { return p; }
}

/** Why a guest may not make this call, or null when it may. */
export function guestRefusal(tool: string, input: any, root: string): string | null {
  const name = tool.toLowerCase();
  if (GUEST_FREE.has(name)) return null;
  const write = GUEST_WRITE.has(name);
  if (!write && !GUEST_READ.has(name)) return `a guest may only read and edit files; ${tool} is not allowed`;
  const raw = input?.file_path ?? input?.path ?? input?.notebook_path;
  if (raw === undefined && !write) return null; // a search of the working folder
  if (typeof raw !== "string" || !raw) return `${tool} names no file`;
  const base = real(resolve(root));
  const target = real(isAbsolute(raw) ? raw : resolve(base, raw));
  const rel = relative(base, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return `${raw} is outside the task folder`;
  if (write && AGENT_CONFIG_ENTRIES.includes(rel.split(sep)[0]!)) return `${raw} is an agent config file, which a guest may not write`;
  return null;
}

if (import.meta.main) {
  const [policy, arg] = process.argv.slice(2);
  let call: any = {};
  try { call = JSON.parse(await new Response(Bun.stdin.stream()).text()); } catch {}
  const tool = String(call?.tool_name ?? "");
  let why: string | null = null;
  if (policy === "gates") {
    let rules: string[] | null = null;
    try { rules = JSON.parse(readFileSync(arg ?? "", "utf8")); } catch {}
    if (!rules) why = "the gate list is missing, so no command may run";
    else if (tool === "exec" && typeof call?.tool_input?.command === "string") {
      const rule = blockedBy(call.tool_input.command, rules);
      if (rule) why = `${rule}: this action needs the owner's approval. Return needs_decision instead of working around it`;
    }
  } else if (policy === "guest") why = arg ? guestRefusal(tool, call?.tool_input, arg) : "the guest folder is missing";
  else why = "this run answers without tools";
  if (why) {
    console.error(`Blocked by Noop gate ${why}.`);
    process.exit(2);
  }
}
