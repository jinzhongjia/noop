// Claude Code `Bash(...)` gate rules as plain regular expressions, for agent CLIs that cannot take Claude's rule syntax:
// Devin's PreToolUse hook (src/devin-gate.ts) tests each subcommand itself, Antigravity takes an anchored regex.
// No hub imports: the Devin hook loads this file once per shell command.

const META = /[.*+?^${}()|[\]\\]/g;
const esc = (s: string) => s.replace(META, "\\$&");

/** The command pattern of a `Bash(...)` rule as a regex body matching one whole subcommand: a legacy `prefix:*` is the
 *  prefix followed by anything, a `*` elsewhere is a wildcard, anything else matches exactly. Null for other tools. */
export function bashRulePattern(rule: string): string | null {
  const m = rule.match(/^Bash\((.+)\)$/s);
  if (!m) return null;
  const arg = m[1]!;
  if (arg.endsWith(":*")) return esc(arg.slice(0, -2)) + ".*";
  return arg.split("*").map(esc).join(".*");
}

/** A command split where a shell starts the next command: `&&`, `||`, `;`, `|`, `&` and line breaks. Quotes are not
 *  parsed, so a separator inside a quoted string splits too: that only ever adds subcommands to check. */
export function subcommands(command: string): string[] {
  return command.replace(/\d*>&\d*-?|&>>?|\|&/g, (m) => (m === "|&" ? "|" : " ")).split(/&&|\|\||[;|&\n]/).map((s) => s.trim().replace(/^\(+\s*/, "").replace(/\s*\)+$/, ""))
    .map((s) => s.replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")) // `FOO=1 git push …` runs git push
    .filter(Boolean);
}

/** The first rule a shell command breaks, checking each subcommand on its own as Claude does; null when none. */
export function blockedBy(command: string, rules: string[]): string | null {
  const tests = rules.flatMap((r) => { const p = bashRulePattern(r); return p ? [{ r, re: new RegExp(`^${p}$`, "s") }] : []; });
  for (const sub of subcommands(command)) for (const t of tests) if (t.re.test(sub)) return t.r;
  return null;
}

/** A `Bash(...)` rule as one regex over a whole command line, for a CLI that matches its deny regex against the full
 *  command (anchored) and does not split it: the rule may match the start or any part after a separator. */
export function wholeCommandRegex(rule: string): string | null {
  const p = bashRulePattern(rule);
  if (p === null) return null;
  const sep = "(?:&&|\\|\\||[;|&\\n])";
  return `(?s)(?:.*${sep}\\s*)?(?:[A-Za-z_]\\w*=\\S*\\s+)*${p}(?:\\s*${sep}.*)?`;
}
