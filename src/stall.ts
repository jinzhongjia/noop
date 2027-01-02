/** Quiet-run watchdog with sleep compensation.
 *  When a laptop sleeps, timers stop but the wall clock keeps going; on wake every running agent looked silent for the
 *  whole sleep and was killed at once (huacnlee-macbook, 2026-12-05 16:10 and 23:58: three tasks in the same minute,
 *  T-J0401/T-J0388/T-13374 → T-13510). A tick that arrives far later than its interval means the host was suspended:
 *  that gap is not silence of the agent, so it is credited back to the last-activity time. */
export function stallCheck(state: { lastActivity: number; lastTick: number }, now: number, tickMs: number, stallMs: number): boolean {
  state.lastActivity += suspendedMs(state.lastTick, now, tickMs); // suspended: discount the sleep
  state.lastTick = now;
  return now - state.lastActivity > stallMs;
}

/** Quiet minutes before a run is stopped. Claude ends its turn once it has put a build or a test into the background and
 *  prints nothing until that command finishes, so such a run waits for work that is going on. At 20 minutes all 57 runs
 *  stopped on jason-macmini-sg on 2026-12-30 and 31 were of this kind, and the build died with each of them (T-18088).
 *  5 of 3003 completed background commands ran longer than 45 minutes. A command that never ends is still stopped. */
export function quietLimitMinutes(clis: { stall_minutes?: number; stall_background_minutes?: number } | undefined, backgroundTasks: number): number {
  const quiet = clis?.stall_minutes ?? 20;
  return backgroundTasks > 0 ? Math.max(quiet, clis?.stall_background_minutes ?? 45) : quiet;
}

/** Claude ended its turn because the account is used up ("You've hit your ... limit"). It then stays open for as long as a
 *  background command runs, though every later turn meets the same wall: none of 49 such runs on jason-macmini-sg called a
 *  tool again. 17 of them idled 20 to 45 minutes, and the quiet limit reruns without setting the account aside (T-18318). */
export function accountSpent(e: { type?: string; is_error?: boolean; api_error_status?: number; terminal_reason?: string; result?: unknown }): boolean {
  return e.type === "result" && e.is_error === true && e.api_error_status === 429 && e.terminal_reason === "api_error"
    && /hit your .*limit/i.test(String(e.result ?? "")); // a throttle that passes ("not your usage limit") is a 429 too
}

/** How long the host was suspended between two ticks of a `tickMs` timer; 0 when the tick was on time or merely late. */
export function suspendedMs(lastTick: number, now: number, tickMs: number): number {
  const gap = now - lastTick;
  return gap > tickMs * 3 ? gap - tickMs : 0;
}

/** When this host last woke from sleep. A closed MacBook on battery sleeps whatever Noop holds against it, and wakes for a
 *  few minutes about once an hour to do maintenance. Tasks claimed in such a wake went straight back to sleep with it, and
 *  no other machine could take them meanwhile (huacnlee-macbook, 2026-12-26 21:46 to 2026-12-27 02:40: 9 starts, 0 results).
 *  So a machine that has just woken starts queued work only once it has stayed awake for a while. */
export class WakeWatch {
  wokeAt = -Infinity;
  private timer?: ReturnType<typeof setInterval>;
  /** A two-minute tick: only six minutes without one count as sleep, so a daemon held up by slow commands does not. */
  constructor(private lastTick = Date.now(), private tickMs = 2 * 60_000, private settleMs = 10 * 60_000) {}
  /** Note one tick. Also called on every read: after a wake the daemon loop can run before the timer does. */
  beat(now = Date.now()) {
    if (suspendedMs(this.lastTick, now, this.tickMs)) this.wokeAt = now;
    this.lastTick = now;
  }
  start() { this.timer ??= setInterval(() => this.beat(), this.tickMs); this.timer.unref(); }
  justWoke(now = Date.now()): boolean {
    this.beat(now);
    return now - this.wokeAt < this.settleMs;
  }
  /** May this queued task start now? What the owner asks after the wake may: they are at the machine, or waiting.
   *  `source`, not `origin`: follow-ups the fleet makes from the owner's tasks inherit the latter. */
  mayStart(meta: Record<string, string>, now = Date.now()): boolean {
    return !this.justWoke(now) || (/^owner/.test(meta.source ?? "") && Date.parse(meta.created) >= Math.floor(this.wokeAt / 1000) * 1000); // `created` has whole seconds
  }
}
