// Discussing a task where it is: what still waits for an answer, and the step an answer proposes (backend/src/discuss.ts).
import type { HubEvent } from "../hub";

/** An answer that has not come by then is not shown as coming any more. */
export const ANSWER_MS = 5 * 60_000;

const said = (events: HubEvent[], ref?: string) => events.filter((e) => !ref || e.ref === ref);

/** The owner's newest message in a task's (or PR's) conversation that is still being answered. */
export function awaitingAnswer(events: HubEvent[], now: number, ref?: string): HubEvent | undefined {
  const all = said(events, ref);
  return all.findLast((e) => e.from === "owner" && !!e.thread &&
    !e.id.startsWith("talk:") && // from the task's file (hub.ts), which keeps a question only with its answer
    now - Date.parse(e.ts) < ANSWER_MS &&
    // an answer names the message it is for; one from an older hub only comes after it
    !all.some((x) => x.re === e.id || (x.from !== "owner" && !x.re && x.ts > e.ts)));
}

/** The answer whose proposed step can still be taken: the newest one, until the owner says something else. */
export function openProposal(events: HubEvent[], ref?: string): HubEvent | undefined {
  const last = said(events, ref).filter((e) => !e.thinking && (e.from === "owner" || !!e.proposal || !!e.re)).at(-1);
  return last?.proposal ? last : undefined;
}

/** The main chat without the "thinking" marks that were answered or ran out. */
export function settleThinking(events: HubEvent[], now: number): HubEvent[] {
  if (!events.some((e) => e.thinking)) return events;
  return events.filter((e) => !e.thinking || (now - Date.parse(e.ts) < ANSWER_MS && !events.some((x) => !x.thinking && x.re === e.re)));
}
