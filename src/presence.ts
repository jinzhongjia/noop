// Whether the owner is using this Mac right now. Agents run at Background priority, but what they start through a system
// service does not: an iOS simulator boots outside the daemon's process tree and competes with the app in front of the
// owner (T-17829: load 9 → 240 within a minute of `simctl boot`). The resource governor holds back while the owner is there.
import type { Cfg } from "./core";

const PRESENT_MS = 10 * 60_000, CACHE_MS = 30_000;

/** Milliseconds since the last keyboard, mouse or trackpad input, from `ioreg` output; null when it is not there. */
export function idleMsFrom(out: string): number | null {
  const ns = out.match(/"HIDIdleTime" = (\d+)/)?.[1];
  return ns ? Math.floor(Number(ns) / 1e6) : null;
}

const ioreg = (): string => {
  try {
    return Bun.spawnSync(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"], { timeout: 5_000 }).stdout.toString();
  } catch { return ""; }
};

let asked = -Infinity, inputAt: number | null = null;
/** When ioreg gives no answer (it can time out in the very spike this is for) the last known input keeps ageing. */
export function idleMs(now = Date.now(), read = ioreg): number | null {
  if (now - asked >= CACHE_MS) {
    asked = now;
    const ms = idleMsFrom(read());
    if (ms != null) inputAt = now - ms;
  }
  return inputAt == null ? null : now - inputAt;
}

/** Input within the last ten minutes; false on a Mac marked `[host] unattended = true`. Undefined where it cannot be told
 *  (Linux, Windows, no answer from ioreg): the governor then holds nothing back, and the heartbeat leaves the field out,
 *  because a `false` there was read as "the owner is away" from a Linux machine nobody had looked at (T-J1240). */
export function ownerActive(cfg: Cfg, platform: string = process.platform, idle: () => number | null = idleMs): boolean | undefined {
  if (platform !== "darwin") return undefined;
  if (cfg.host?.unattended === true) return false;
  const ms = idle();
  return ms == null ? undefined : ms < PRESENT_MS;
}
