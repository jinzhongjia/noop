// How Noop invokes itself: a hidden subcommand of the same executable when compiled, or `bun src/cli.ts <sub>`
// from a source checkout. `bun build --compile` puts the bundle under a virtual `/$bunfs/...` (Windows `B:/~BUN/...`),
// so a source path like `src/acp-run.ts` does not exist on disk there.
import { existsSync } from "node:fs";
import { join } from "node:path";

const bunfs = (p: string) => p.startsWith("/$bunfs") || /^[A-Za-z]:[\\/]~BUN(?:[\\/]|$)/.test(p) || p.startsWith("/~BUN");

/** True when this process is a `bun build --compile` executable rather than `bun <script>`. */
export const COMPILED = bunfs(import.meta.dir) || bunfs(import.meta.path) || bunfs(Bun.main);

/** The absolute path of the CLI entry in a source checkout. */
export const CLI_ENTRY = join(import.meta.dir, "cli.ts");

/** A Homebrew install runs from a versioned keg (`<prefix>/Cellar/noop/1.3.0/bin/noop`) that `brew upgrade` deletes;
 * services and child processes take the keg's stable `<prefix>/opt/noop/...` link instead, when it exists. */
export function stableExecPath(exe: string, exists: (p: string) => boolean = existsSync): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(exe);
  if (!m) return exe;
  const opt = `${m[1]}/opt/${m[2]}/${m[3]}`;
  return exists(opt) ? opt : exe;
}

/** Command line that runs one of Noop's hidden subcommands (e.g. `acp-run`, `devin-gate`, `guest`, `start`). */
export function selfCommand(sub: string, ...args: string[]): string[] {
  return COMPILED ? [stableExecPath(process.execPath), sub, ...args] : [process.execPath, CLI_ENTRY, sub, ...args];
}
