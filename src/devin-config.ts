// A Devin CLI run's private config file: `devin --config` replaces the user's config rather than adding to it, so each
// run gets a copy of theirs (model, org) with Noop's policy added as deny rules and a PreToolUse hook
// (src/devin-gate.ts) that Devin runs before every tool call, in ACP bypass mode too (verified with devin 3000.17).
// No hub imports: the guest worker uses it too.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Devin CLI's user config file. */
export const devinConfigPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "devin", "config.json");

export function devinUserConfig(file = devinConfigPath()): any {
  try { const d = JSON.parse(readFileSync(file, "utf8")); return d && typeof d === "object" ? d : {}; } catch { return {}; }
}

/** Project files that load hooks, MCP servers or settings into an agent CLI. Devin reads `.devin/`, `.windsurf/` and
 *  even `.claude/settings.json` from the workspace and runs their hooks and MCP servers in any folder, trusted or not
 *  (verified with devin 3000.17); Antigravity reads `.agents/`. A guest moves them out of an untrusted clone before
 *  the run and never lets the agent write them. */
export const AGENT_CONFIG_ENTRIES = [".devin", ".windsurf", ".claude", ".agents", ".cursor", ".gemini", ".codex", ".opencode",
  ".mcp.json", "opencode.json", "opencode.jsonc", ".vscode", ".git"];

/** What the run's hook enforces: Noop's gates, a guest's read-and-edit-only policy inside `root`, or no tools at all. */
export type DevinPolicy = { kind: "gates"; rules: string[] } | { kind: "guest"; root: string } | { kind: "none" };

/** The gates as Devin `permissions.deny` entries: `Exec(prefix)` for a legacy `prefix:*` shell gate (Devin matches whole
 *  words of a prefix and checks each subcommand) and MCP tools as they are. Devin has no wildcard inside a pattern
 *  (`Exec(git push * main)` blocks nothing), so the hook checks every shell gate as well. */
export function devinDenies(rules: string[]): string[] {
  const out: string[] = [];
  for (const r of rules) {
    const prefix = r.match(/^Bash\(([^*]+):\*\)$/)?.[1];
    if (prefix) out.push(`Exec(${prefix})`);
    else if (/^mcp__[\w-]+(?:__[\w-]+|__\*)?$/.test(r)) out.push(r);
  }
  return [...new Set(out)];
}

const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

import { selfCommand } from "./self";

/** Writes the run's config into `dir` (0700, the caller removes it) and returns Devin's `--config` arguments.
 *  `bun` and `gate` are the hook's interpreter and script, for tests. */
export function devinRunConfig(policy: DevinPolicy, dir: string, userConfig = devinConfigPath(),
  bun = process.execPath, gate?: string): string[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const doc = devinUserConfig(userConfig);
  const perms = doc.permissions && typeof doc.permissions === "object" ? doc.permissions : {};
  const hooks = doc.hooks && typeof doc.hooks === "object" ? doc.hooks : {};
  let hookArgs: string[], deny: string[] = [];
  if (policy.kind === "gates") {
    const gates = join(dir, "gates.json");
    writeFileSync(gates, JSON.stringify(policy.rules), { mode: 0o600 });
    hookArgs = ["gates", gates];
    deny = devinDenies(policy.rules);
  } else hookArgs = policy.kind === "guest" ? ["guest", policy.root] : ["none"];
  const generated = selfCommand("devin-gate", ...hookArgs);
  const hookArgv = gate
    ? [bun, gate, ...hookArgs]
    : bun === process.execPath ? generated : [bun, ...generated.slice(1)];
  const hook = { matcher: policy.kind === "gates" ? "exec" : "*", hooks: [{ type: "command", command: hookArgv.map(shellWord).join(" ") }] };
  const config = {
    ...doc,
    permissions: { ...perms, deny: [...(Array.isArray(perms.deny) ? perms.deny : []), ...deny] },
    // a guest or a no-tools run keeps none of the machine's own hooks: they could run anything the policy refuses
    hooks: { ...(policy.kind === "gates" ? hooks : {}), PreToolUse: [...(policy.kind === "gates" && Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []), hook] },
  };
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return ["--config", file];
}
