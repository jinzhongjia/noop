// Build identity embedded by `bun build --compile` (`--define NOOP_VERSION=... NOOP_REV=... NOOP_BUILT_AT=...`).
// From a source checkout the same values fall back to git, and "dev" when even that is unavailable.
import { resolve } from "node:path";
import { COMPILED } from "./self";

declare const NOOP_VERSION: string | undefined;
declare const NOOP_REV: string | undefined;
declare const NOOP_BUILT_AT: string | undefined;

const DEF_VERSION = typeof NOOP_VERSION !== "undefined" ? NOOP_VERSION : undefined;
const DEF_REV = typeof NOOP_REV !== "undefined" ? NOOP_REV : undefined;
const DEF_BUILT_AT = typeof NOOP_BUILT_AT !== "undefined" ? NOOP_BUILT_AT : undefined;

const CODE = resolve(import.meta.dir, "..");
function git(args: string[]): string {
  if (COMPILED) return "";
  try {
    return Bun.spawnSync(["git", "-C", CODE, ...args], { stdout: "pipe", stderr: "ignore", timeout: 10_000 }).stdout.toString().trim();
  } catch { return ""; }
}

type SourceInfo = { version: string; rev: string; built: string };
let sourceInfo: SourceInfo | undefined;
function fromSource(): SourceInfo {
  if (sourceInfo) return sourceInfo;
  const log = git(["log", "-1", "--format=%H%n%cs"]).split("\n");
  return (sourceInfo = {
    version: git(["describe", "--tags", "--always"]),
    rev: log[0] ?? "",
    built: log[1] ?? "",
  });
}

/** `git describe --tags --always` (or the build's version argument); "dev" without either. */
export const VERSION = DEF_VERSION || fromSource().version || "dev";
/** Full commit hash of the code, or "" when unknown. */
export const REV = DEF_REV || fromSource().rev || "";
/** Build date/time: commit date from a checkout, build timestamp from a compiled binary, "dev" otherwise. */
export const BUILT_AT = DEF_BUILT_AT || fromSource().built || "dev";
/** GitHub repository used for commit links when no checkout's `origin` can be read. */
export const DEFAULT_REPO = "jinzhongjia/noop";

/** One line for `noop --version` / `noop version`. */
export function versionLine(): string {
  const rev = REV ? REV.slice(0, 7) : "unknown";
  return `noop ${VERSION} (${rev}${BUILT_AT ? `, built ${BUILT_AT}` : ""})`;
}
