// Claude Code `Bash(...)` gate rules as plain regular expressions, for agent CLIs that cannot take Claude's rule syntax:
// Devin's PreToolUse hook (src/devin-gate.ts) tests each subcommand itself, Antigravity takes an anchored regex.
// No hub imports: the Devin hook loads this file once per shell command.

const META = /[.*+?^${}()|[\]\\]/g;
const esc = (s: string) => s.replace(META, "\\$&");

/** The command pattern of a `Bash(...)` rule as a regex body matching one whole subcommand: a legacy `prefix:*` is the
 *  prefix followed by anything, a `*` elsewhere is a wildcard, anything else matches exactly. A bare `Bash` denies the
 *  whole shell, so it matches every command. Null for other tools. */
export function bashRulePattern(rule: string, lit: (s: string) => string = esc): string | null {
  if (rule === "Bash") return ".*";
  const m = rule.match(/^Bash\((.+)\)$/s);
  if (!m) return null;
  const arg = m[1]!;
  if (arg.endsWith(":*")) return lit(arg.slice(0, -2)) + ".*";
  return arg.split("*").map(lit).join(".*");
}

/** Literal rule text that also matches when the shell quotes or escapes it: `git push origin 'main'`, `"ma"in` and
 *  `ma\in` all push main. */
const quoted = (s: string) => [...s].map((c) => (/\s/.test(c) ? c : `['"\\\\]*${esc(c)}`)).join("") + `['"]*`;

/** A subcommand as the shell reads its words: quotes and backslash escapes taken out. */
const unquote = (s: string) => s.replace(/\\(.)/gs, "$1").replace(/['"]/g, "");

/** File redirections (`>out`, `2>> log`, `&>x`, `< in`), attached or not: `git push origin main>/dev/null` pushes main.
 *  A file-descriptor number is one only as a word of its own: `main2>/dev/null` pushes main2. Here-documents (`<<`)
 *  and process substitution (`<(`) are left alone. */
const FD = String.raw`(?:(?<![^\s;&|()])\d+)?`;
const REDIRECT = new RegExp(String.raw`(?:${FD}|&)>>?\|?\s*[^\s;&|<>()]+|${FD}(?<!<)<(?![<(])\s*[^\s;&|<>()]+`, "g");
const DUP = new RegExp(String.raw`${FD}>&\d*-?|&>>?|\|&`, "g");

/** A command split where a shell starts the next command: `&&`, `||`, `;`, `|`, `&` and line breaks, with redirections
 *  taken out. Quotes are not parsed, so a separator inside a quoted string splits too: that only ever adds subcommands
 *  to check. */
export function subcommands(command: string): string[] {
  return command.replace(DUP, (m) => (m === "|&" ? "|" : m.startsWith("&>") ? " >" : " ")).replace(REDIRECT, " ").split(/&&|\|\||[;|&\n]/).map((s) => s.trim().replace(/^\(+\s*/, "").replace(/\s*\)+$/, ""))
    .map((s) => unquote(s).replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")) // `FOO=1 git push …` runs git push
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
  const p = bashRulePattern(rule, quoted);
  if (p === null) return null;
  const sep = "(?:&&|\\|\\||[;|&\\n])";
  // a redirection may follow the command, attached or not (`… main>/dev/null`); its fd number is a word of its own
  return `(?s)(?:.*${sep}\\s*)?(?:[A-Za-z_]\\w*=\\S*\\s+)*${p}(?:(?:\\s+\\d+|\\s*&?)[<>].*)?(?:\\s*${sep}.*)?`;
}
