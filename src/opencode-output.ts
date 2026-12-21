/** Read only completed assistant text events; tool output never appears here. */
export function opencodeMessage(event: any): string | undefined {
  if (event?.type === "text" && typeof event.part?.text === "string") return event.part.text;
}

/** OpenCode exits 0 even when a turn fails: the failure is an `error` event, not a non-zero exit. Without it classify
 *  saw an empty run and missed quota walls and auth failures. */
export function opencodeTurnError(event: any): string | undefined {
  if (event?.type !== "error") return undefined;
  const err = event.error;
  if (typeof err === "string") return err.trim() || undefined;
  const message = typeof err?.message === "string" ? err.message.trim() : "";
  if (message) return message;
  const type = typeof err?.type === "string" ? err.type.trim() : "";
  return type || undefined;
}

/** A tool call event as a step for the run activity, plus its input for TodoWrite-style plan updates. */
export function opencodeStep(event: any): { name: string; input: any; id?: string } | undefined {
  if (event?.type !== "tool_use" || typeof event.part?.tool !== "string") return undefined;
  return { name: event.part.tool, input: event.part.state?.input, id: event.part.id };
}

export function opencodeMessages(raw: string): string {
  let seenError = "";
  return raw.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      const text = opencodeMessage(event);
      if (text) return [text];
      const failure = opencodeTurnError(event);
      if (!failure || failure === seenError) return [];
      seenError = failure;
      return [`ERROR: ${failure}`];
    } catch { return []; }
  }).join("\n\n");
}
