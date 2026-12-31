// Priority of agent runs on macOS. launchd runs the daemon as ProcessType=Background so that compiles never slow down
// the person at the Mac, and every child inherits it: efficiency cores only, about an eighth of the instructions
// per CPU second, and timers held back. On a Mac nobody sits at, that only wastes the machine: jason-macmini-lb had half its CPU idle while one
// `cargo check` of nsh-core took 146 to 346 s instead of 5 to 8 s (T-J1015, 2026-12-28). Lifting runs to utility by
// default uses all cores and normal disk I/O while still staying below interactive foreground apps.
import { existsSync } from "node:fs";
import type { Cfg } from "./core";

const TASKPOLICY = "/usr/sbin/taskpolicy";
/** `-a` leaves the daemon's Background policy, `-c utility` then caps the run below anything in the foreground: all
 *  cores, but someone who does open this Mac still goes first. */
const UTILITY = [TASKPOLICY, "-a", "-c", "utility"];

/** The command that runs `cmd` on all cores on macOS, unless the owner opts out with `[host] background = true` or
 *  `[host] unattended = false` (kept compatible with the old opt-in `[host] unattended = true`). taskpolicy execs the
 *  command, so pid, stdin, stdout and exit code stay the agent's and `noop bench` pauses it like before. */
export const prioritized = (cmd: string[], cfg: Cfg, platform: string = process.platform, has: (p: string) => boolean = existsSync): string[] =>
  platform === "darwin" && cfg.host?.background !== true && cfg.host?.unattended !== false && cfg.host?.unattended !== "false" && has(TASKPOLICY)
    ? [...UTILITY, ...cmd] : cmd;
