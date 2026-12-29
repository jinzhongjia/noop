// The daemon's side of Generative UI (docs/genui.md): `noop ui` for agents (the component guide, checking a program
// before they hand it in), and the checks a task's card passes before it is added to the owner's message.
import { readFileSync } from "node:fs";
import { check, guide, lastBlock, MAX_PROGRAM, programMarkdown, segments } from "../app/genui";

/** `noop ui guide [Component…]` · `noop ui check <file|->` · `noop ui preview <file|->`. Needs no hub config. */
export async function uiCmd(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const read = async (f?: string) => (!f || f === "-" ? await Bun.stdin.text() : readFileSync(f, "utf8"));
  const strip = (t: string) => lastBlock(t) ?? t; // a whole reply with a fenced block, or the bare program
  switch (sub) {
    case "guide": case undefined:
      return void console.log(guide(rest));
    case "check": {
      const r = check(strip(await read(rest[0])));
      if (r.ok && !r.errors.length) console.log(`ok${r.warnings.length ? `\n${r.warnings.map((w) => `warning: ${w}`).join("\n")}` : ""}`);
      else { console.log([...r.errors.map((e) => `error: ${e}`), ...r.warnings.map((w) => `warning: ${w}`)].join("\n")); process.exitCode = r.ok ? 0 : 1; }
      return;
    }
    case "preview": // the Markdown that Slack, Discord, notifications and old clients show for it
      return void console.log(programMarkdown(strip(await read(rest[0]))));
    default:
      console.error("usage: noop ui guide [Component…] | noop ui check <file|-> | noop ui preview <file|->");
      process.exitCode = 2;
  }
}

/**
 * The card a task's result carries: its `ui` field, else the last ```openui block of the agent's output. Null when
 * there is none or it does not draw (the owner still gets the summary; `problem` says why for the journal).
 */
export function resultCard(res: { ui?: unknown }, output = ""): { program: string | null; problem?: string } {
  const program = typeof res.ui === "string" && res.ui.trim() ? (lastBlock(res.ui) ?? res.ui).trim() : cardBeforeResult(output);
  if (!program) return { program: null };
  const r = check(program);
  if (!r.ok) return { program: null, problem: r.errors[0] ?? "does not draw" };
  return { program };
}

/**
 * A ```openui block written right before the result's ```json block (only blank lines between). One anywhere else in
 * the output (a guide the agent read, a file it printed) is not the agent's card.
 */
export function cardBeforeResult(output: string): string | null {
  const at = [...output.matchAll(/^`{3,}json[ \t]*$/gm)].pop()?.index;
  if (at == null) return null;
  const last = segments(output.slice(Math.max(0, at - MAX_PROGRAM - 200), at)).pop();
  return last?.kind === "ui" && last.drawn ? last.program : null;
}
