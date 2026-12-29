// Parsing, checking and evaluating a program with @openuidev/lang-core: what the daemon uses to validate an agent's card
// and to build its Markdown, and what `noop ui check` prints. The client draws through the same runtime (view.tsx).
import { createParser, type ElementNode, type OpenUIError, type ParseResult } from "@openuidev/lang-core";
import { createRendererRuntime } from "@openuidev/lang-core/runtime";
import { COMPONENTS, library, MAX_PROGRAM, ROOT } from "./library";


let parser: ReturnType<typeof createParser> | null = null;
const parse = (program: string): ParseResult => (parser ??= createParser(library.toJSONSchema(), ROOT)).parse(program);

export type Check = {
  /** Something renders: a root Card was found and evaluated. */
  ok: boolean;
  /** The evaluated tree (default state), or null. */
  root: ElementNode | null;
  /** Problems, one line each, with the statement they are in and a hint when lang-core has one. */
  errors: string[];
  /** Warnings that do not stop it rendering: unresolved and unused names. */
  warnings: string[];
};

/** One error as a line: lang-core's message, its hint when it adds something, the full component list said once. */
const line = (e: Pick<OpenUIError, "message" | "hint" | "statementId">) => {
  const hint = e.hint && !e.message.includes(e.hint) ? ` (${e.hint})` : "";
  return `${e.statementId ? `${e.statementId}: ` : ""}${e.message}${hint}`.replace(/ ?\(?Available components: [^)]*\)?/g, "");
};

/** A program written as a bare `Card(...)` (no `root =`) is still a card: what a model writes first when it forgets. */
export function normalize(program: string): string {
  const p = program.trim();
  return /^[A-Z]\w*\(/.test(p) ? `root = ${p}` : p;
}

/** Evaluates `program` once with its declared defaults (and `state` over them), as a renderer would show it first. */
export function evaluate(source: string, state?: Record<string, unknown>): { root: ElementNode | null; errors: OpenUIError[]; state: Record<string, unknown> } {
  const program = normalize(source);
  let errors: OpenUIError[] = [];
  const rt = createRendererRuntime({ library, initialState: () => state, callbacks: () => ({ onError: (e) => { errors = e; } }) });
  try {
    rt.render(program, false);
    rt.mount();
    const out = rt.render(program, false);
    rt.commit();
    return { root: out.tree.root, errors, state: out.view.store.getSnapshot() };
  } finally {
    rt.unmount();
  }
}

/** Checks a program the way the client will draw it. */
export function check(source: string): Check {
  const program = normalize(source);
  if (!program.trim()) return { ok: false, root: null, errors: ["empty program"], warnings: [] };
  if (program.length > MAX_PROGRAM) return { ok: false, root: null, errors: [`program is ${program.length} characters; the limit is ${MAX_PROGRAM}: show less, link the rest`], warnings: [] };
  let result: ParseResult;
  try { result = parse(program); } catch (e) { return { ok: false, root: null, errors: [`parse failed: ${(e as Error).message}`], warnings: [] }; }
  const errors = [...new Set(result.meta.errors.map(line))];
  if (errors.some((e) => /Unknown component/.test(e))) errors.push(`components: ${COMPONENTS.join(", ")}`);
  const warnings: string[] = [];
  if (result.meta.unresolved.length) warnings.push(`unresolved names (render as nothing): ${result.meta.unresolved.join(", ")}`);
  if (result.meta.orphaned.length) warnings.push(`statements nothing uses (not drawn): ${result.meta.orphaned.join(", ")}`);
  let root: ElementNode | null = null;
  try {
    const ev = evaluate(program);
    root = ev.root;
    for (const e of ev.errors) { const l = line(e); if (!errors.includes(l)) errors.push(l); }
  } catch (e) { errors.push(`evaluation failed: ${(e as Error).message}`); }
  if (root && root.typeName !== ROOT) warnings.push(`the root is ${root.typeName}; wrap it in Card("Title", [...])`);
  if (!root) errors.push(`nothing to draw: write root = ${ROOT}("Title", [...])`);
  // a card with an unknown component or a wrong argument would draw with holes: the agent fixes it first
  return { ok: !!root && !errors.length, root, errors, warnings };
}
