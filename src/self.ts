// How Noop invokes itself: a hidden subcommand of the same executable when compiled, or `bun src/cli.ts <sub>`
// from a source checkout. `bun build --compile` puts the bundle under a virtual `/$bunfs/...` (Windows `B:/~BUN/...`),
// so a source path like `src/acp-run.ts` does not exist on disk there.
import { join } from "node:path";

const bunfs = (p: string) => p.startsWith("/$bunfs") || /^[A-Za-z]:[\\/]~BUN(?:[\\/]|$)/.test(p) || p.startsWith("/~BUN");

/** True when this process is a `bun build --compile` executable rather than `bun <script>`. */
export const COMPILED = bunfs(import.meta.dir) || bunfs(import.meta.path) || bunfs(Bun.main);

/** The absolute path of the CLI entry in a source checkout. */
export const CLI_ENTRY = join(import.meta.dir, "cli.ts");

/** Command line that runs one of Noop's hidden subcommands (e.g. `acp-run`, `devin-gate`, `guest`, `start`). */
export function selfCommand(sub: string, ...args: string[]): string[] {
  return COMPILED ? [process.execPath, sub, ...args] : [process.execPath, CLI_ENTRY, sub, ...args];
}
