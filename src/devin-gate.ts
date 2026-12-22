// Devin CLI PreToolUse hook: refuses a shell command that breaks one of Noop's gates. Devin's own `Exec(prefix)` deny
// rules only match prefixes, so wildcard gates like `git push * main` need this. Devin runs it once per `exec` call
// with the call as JSON on stdin; exit 2 blocks the call and stderr tells the agent why.
// Usage (written by src/runner.ts devinLaunch): bun src/devin-gate.ts <rules.json>
import { readFileSync } from "node:fs";
import { blockedBy } from "./gate-match";

if (import.meta.main) {
  let rules: string[] = [];
  try { rules = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")); } catch {
    console.error("noop gate: the gate list is missing, so no command may run");
    process.exit(2);
  }
  let call: any = {};
  try { call = JSON.parse(await new Response(Bun.stdin.stream()).text()); } catch {}
  const command = call?.tool_input?.command;
  const rule = typeof command === "string" ? blockedBy(command, rules) : null;
  if (rule) {
    console.error(`Blocked by Noop gate ${rule}: this action needs the owner's approval. Return needs_decision instead of working around it.`);
    process.exit(2);
  }
}
