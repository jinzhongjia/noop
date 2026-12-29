// Where a message's UI blocks are: fenced ```openui (or ```ui) blocks between its Markdown. Pure string work, shared by
// the client, the daemon and (as a copy of `CARD_TITLE` only) the Worker's notifications.
import { FENCE, MAX_BLOCKS, MAX_PROGRAM } from "./library";

export type Segment = { kind: "md"; text: string } | { kind: "ui"; program: string; index: number; drawn: boolean };

/** An opening fence: three or more backticks, the tag, nothing else on the line. A tag of other words is code. */
const OPEN = new RegExp(`^(\`{3,})[ \\t]*(?:${FENCE}|ui)[ \\t]*$`, "i");

/**
 * The message cut into Markdown and UI blocks, in order. An unterminated block runs to the end. A block past
 * MAX_BLOCKS, or longer than MAX_PROGRAM, is still a UI segment but `drawn: false`: the renderer shows its Markdown.
 */
export function segments(text: string): Segment[] {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let md: string[] = [];
  let index = 0;
  const flush = () => {
    const t = md.join("\n");
    if (t.trim()) out.push({ kind: "md", text: t });
    md = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]);
    if (!open) { md.push(lines[i]); continue; }
    const close = new RegExp(`^${open[1]}\`*[ \\t]*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    flush();
    const program = lines.slice(i + 1, j).join("\n").trim();
    if (program) out.push({ kind: "ui", program, index, drawn: index < MAX_BLOCKS && program.length <= MAX_PROGRAM });
    index++;
    i = j;
  }
  flush();
  return out;
}

/** Whether `text` carries a UI block (a cheap test before `segments`). */
export const hasUi = (text: string) => /^`{3,}[ \t]*(?:openui|ui)[ \t]*$/im.test(text);

/** A card's title from its program without parsing it: the first string of its `Card(…)`. */
export const CARD_TITLE = /\bCard\(\s*"((?:[^"\\\n]|\\.){1,120})"/;
export const cardTitle = (program: string): string | undefined => {
  const m = CARD_TITLE.exec(program);
  if (!m) return undefined;
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
};

/** `text` with one UI block appended as its own fenced block (the daemon adds an agent's card to its summary). */
export const withBlock = (text: string, program: string) => {
  const body = program.trim();
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${text.trimEnd()}\n\n${fence}${FENCE}\n${body}\n${fence}`;
};

/** The last ```openui block of an agent's raw output, if any (a card it wrote next to its result block). */
export function lastBlock(output: string): string | undefined {
  const ui = segments(output).filter((s): s is Extract<Segment, { kind: "ui" }> => s.kind === "ui");
  return ui[ui.length - 1]?.program;
}
