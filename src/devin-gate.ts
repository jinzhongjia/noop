// Devin CLI PreToolUse hook (written into a run's config by src/devin-config.ts). Devin runs it before a tool call with
// the call as JSON on stdin; exit 2 blocks the call and stderr tells the agent why. Policies:
//   gates <rules.json>  shell commands (`exec`) that break one of Noop's gates. Devin's own `Exec(prefix)` rules only
//                       match prefixes, so wildcard gates like `git push * main` need this.
//   guest <root>        a guest worker: only reading, searching and editing files inside root, never an agent config file
//   none                no tool at all (one-shot answers)
//   agy-guest <root>    the same guest policy as an Antigravity PreToolUse hook (src/guest.ts agyGuestAgent): its
//                       call is `toolCall: {name, args}`, and it blocks by printing {"decision":"deny"} with exit 0.
//                       Antigravity lets a failing hook through, so anything unexpected here prints a deny.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { AGENT_CONFIG_ENTRIES } from "./devin-config";
import { blockedBy } from "./gate-match";

/** Devin's file tools a guest may use (verified names: read, grep, edit, write). */
const GUEST_READ = new Set(["read", "grep", "glob", "ls", "list", "find"]);
const GUEST_WRITE = new Set(["edit", "write", "multi_edit", "multiedit"]);
const GUEST_FREE = new Set(["todo_write", "todowrite", "todo"]);

/** A path as it really is on disk, through symlinks, for a file that may not exist yet. A dangling symlink (its
 *  target missing, so existsSync says no) is followed too: a write through it lands at its target, wherever that is. */
function real(p: string): string {
  let cur = p, rest: string[] = [], hops = 0;
  while (!existsSync(cur) && dirname(cur) !== cur) {
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (++hops > 40) return "/"; // a link loop: outside any task folder
      cur = resolve(dirname(cur), readlinkSync(cur));
      continue;
    }
    rest.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur);
  }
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
  if (write && AGENT_CONFIG_ENTRIES.some((e) => e.toLowerCase() === rel.split(sep)[0]!.toLowerCase())) return `${raw} is an agent config file, which a guest may not write`;
  return null;
}

/** Antigravity's file tools under the names guestRefusal knows, and the path their arguments name. */
const AGY_TOOLS: Record<string, string> = {
  read_file: "read", view_file: "read", list_dir: "ls", grep_search: "grep", find_by_name: "find",
  write_file: "write", write_to_file: "write", edit_file: "edit", replace_file_content: "edit", multi_replace_file_content: "edit",
};
export function agyGuestRefusal(toolCall: any, root: string): string | null {
  const name = String(toolCall?.name ?? "");
  const tool = AGY_TOOLS[name];
  if (!tool) return `a guest may only read and edit files; ${name || "this tool"} is not allowed`;
  const a = toolCall?.args ?? {};
  const path = a.Path ?? a.AbsolutePath ?? a.TargetFile ?? a.SearchPath ?? a.DirectoryPath ?? a.SearchDirectory;
  return guestRefusal(tool, path === undefined ? {} : { file_path: path }, root);
}

/** Entry for the hidden `devin-gate` subcommand and the script's own `import.meta.main`: same stdin/stdout protocol. */
export async function devinGate(argv: string[]): Promise<void> {
  if (argv[0] === "agy-guest") {
    let why: string | null = "the call could not be read";
    try { why = agyGuestRefusal(JSON.parse(await new Response(Bun.stdin.stream()).text())?.toolCall, argv[1] ?? ""); } catch {}
    if (!argv[1]) why = "the guest folder is missing";
    process.stdout.write(JSON.stringify(why ? { decision: "deny", reason: `Blocked by Noop gate: ${why}.` } : {}));
    process.exit(0);
  }
  const [policy, arg] = argv;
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

if (import.meta.main) await devinGate(process.argv.slice(2));
