// A card as Markdown, for everything that cannot draw one: Slack, Discord and ntfy notifications, clients older than
// Generative UI, the chat brain's view of the channel (shorter and cheaper than the program), and the client itself
// when a program does not render. Interactive parts become what they would ask ("Choose: A / B").
import type { ElementNode } from "@openuidev/lang-core";
import { cardTitle, segments } from "./blocks";
import { evaluate } from "./check";

type Props = Record<string, any>;
const isEl = (v: unknown): v is ElementNode => !!v && typeof v === "object" && (v as ElementNode).type === "element";
const STATUS: Record<string, string> = { done: "✓", current: "●", todo: "○", blocked: "✕", skipped: "–" };
const optValue = (o: unknown) => (typeof o === "string" ? o : String((o as { value?: unknown })?.value ?? ""));
const optLabel = (o: unknown) => (typeof o === "string" ? o : (o as { label?: string; value?: string })?.label ?? (o as { value?: string })?.value ?? "");
const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const table = (cols: string[], rows: unknown[][]) =>
  [`| ${cols.map(cell).join(" | ")} |`, `|${cols.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${cols.map((_, i) => cell(r[i])).join(" | ")} |`)].join("\n");

/** A code fence longer than any backtick run inside `code`, so the code cannot close it and write Markdown after it. */
const fenceFor = (code: string) => "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
const hostOf = (url: string): string => { try { return /^https:\/\//i.test(url) ? new URL(url).host : ""; } catch { return ""; } };

/** Markdown of an evaluated tree. `state` resolves bound values to what they hold. `compact` drops what only a reader of
 *  the drawn card needs (details of plans, every option's pros and cons) for the brain's context. */
export function toMarkdown(root: unknown, state: Record<string, unknown> = {}, compact = false): string {
  const val = (v: unknown): unknown => (v && typeof v === "object" && (v as { __reactive?: string }).__reactive === "assign" ? state[(v as { target: string }).target] : v);
  const out = (n: unknown, depth = 0): string => {
    if (n == null || n === false) return "";
    if (Array.isArray(n)) return n.map((x) => out(x, depth)).filter(Boolean).join("\n\n");
    if (!isEl(n)) return typeof n === "object" ? "" : String(n);
    const p = n.props as Props;
    switch (n.typeName) {
      case "Card": return [`**${p.title ?? ""}**${p.note ? ` · ${p.note}` : ""}`, out(p.children, depth + 1)].filter(Boolean).join("\n\n");
      case "Stack": case "Buttons": return out(p.children ?? p.buttons, depth);
      case "Section": return [`**${p.title}**`, out(p.children, depth)].filter(Boolean).join("\n\n");
      case "Tabs": return (p.tabs ?? []).map((t: Props) => [`**${t.label}**`, out(t.children, depth)].filter(Boolean).join("\n\n")).join("\n\n");
      case "Divider": return "---";
      case "Text": case "Markdown": return String(p.text ?? "");
      case "Callout": return `> ${p.title ? `**${p.title}** ` : ""}${String(p.text ?? "").replace(/\n/g, "\n> ")}`;
      case "Badge": return `\`${p.label}\``;
      case "KeyValue": {
        const items: unknown[][] = Array.isArray(p.items) ? p.items : Object.entries(p.items ?? {});
        return items.map((r) => `- ${r[0]}: ${r[1] ?? ""}`).join("\n");
      }
      case "Code": { const code = String(p.code ?? ""); const f = fenceFor(code); return `${f}${String(p.language ?? "").replace(/[^\w+#.-]/g, "")}\n${code}\n${f}`; }
      case "Link": return `[${String(p.label ?? "").replace(/[\[\]]/g, "")}](${p.url})${hostOf(String(p.url ?? "")) ? ` (${hostOf(String(p.url))})` : ""}`;
      case "Metric": return `**${p.label}**: ${p.value}${p.note ? ` (${p.note})` : ""}`;
      case "Table": return [table(p.columns ?? [], compact ? (p.rows ?? []).slice(0, 8) : p.rows ?? []), compact && (p.rows?.length ?? 0) > 8 ? `…${p.rows.length - 8} more rows` : "", p.caption ? `_${p.caption}_` : ""].filter(Boolean).join("\n");
      case "Chart": {
        const s: { name: string; values: number[] }[] = p.series ?? [];
        const head = `${p.title ? `**${p.title}**${p.unit ? ` (${p.unit})` : ""}\n` : ""}`;
        return head + table(["", ...s.map((x) => x.name)], (p.labels ?? []).map((l: string, i: number) => [l, ...s.map((x) => x.values?.[i])]));
      }
      case "Progress": return `${p.label}: ${p.value}/${p.max ?? 100}`;
      case "List": return (p.items ?? []).map((it: any, i: number) => `${p.ordered ? `${i + 1}.` : "-"} ${typeof it === "string" ? it : `${it.status ? `${STATUS[it.status] ?? ""} ` : ""}${it.title}${it.detail && !compact ? ` — ${it.detail}` : ""}`}`).join("\n");
      case "Steps": return (p.items ?? []).map((s: Props) => `- ${STATUS[s.status ?? "todo"] ?? "○"} ${s.title}${s.detail && !compact ? ` — ${s.detail}` : ""}`).join("\n");
      case "Timeline": return (p.items ?? []).map((s: Props) => `- ${s.time} ${s.title}${s.detail && !compact ? ` — ${s.detail}` : ""}`).join("\n");
      case "Plan": return [(p.steps ?? []).map((s: Props, i: number) => `${i + 1}. ${s.title}${s.optional ? " (optional)" : ""}${[s.risk && `risk ${s.risk}`, s.estimate].filter(Boolean).length ? ` [${[s.risk && `risk ${s.risk}`, s.estimate].filter(Boolean).join(", ")}]` : ""}${s.detail && !compact ? ` — ${s.detail}` : ""}`).join("\n"), p.submit ? `→ ${p.submit}` : ""].filter(Boolean).join("\n");
      case "Compare": return (p.options ?? []).map((o: Props) => compact
        ? `- ${o.title}${o.recommended ? " (recommended)" : ""}${o.summary ? `: ${o.summary}` : ""}`
        : [`**${o.title}**${o.recommended ? " (recommended)" : ""}${o.summary ? ` — ${o.summary}` : ""}`, ...(o.pros ?? []).map((x: string) => `+ ${x}`), ...(o.cons ?? []).map((x: string) => `− ${x}`),
          [o.cost && `cost: ${o.cost}`, o.risk && `risk: ${o.risk}`].filter(Boolean).join(", ")].filter(Boolean).join("\n")).join(compact ? "\n" : "\n\n");
      case "Form": return [out(p.children, depth), `→ ${p.submit ?? "Submit"}`].filter(Boolean).join("\n");
      case "Input": case "TextArea": return `- ${p.label}: ${val(p.value) ?? "____"}`;
      case "Checkbox": return `- [${val(p.value) ? "x" : " "}] ${p.label}`;
      case "Slider": return `- ${p.label}: ${val(p.value) ?? p.min} (${p.min}–${p.max})`;
      case "Select": case "Choice": {
        // the chosen value(s) when there are any, else the options to choose from
        const v = val(p.value);
        const picked = (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]).map((x: unknown) => {
          const o = (p.options ?? []).find((o: unknown) => optValue(o) === String(x));
          return o ? optLabel(o) : String(x);
        });
        return `- ${p.label ?? p.name}: ${picked.length ? picked.join(", ") : (p.options ?? []).map(optLabel).join(" / ")}`;
      }
      case "Button": return `[${p.label}]`;
      case "FollowUps": return (p.items ?? []).map((x: string) => `[${x}]`).join(" ");
      default: return out(Object.values(p).filter((v) => isEl(v) || Array.isArray(v)), depth);
    }
  };
  // buttons next to each other read as one line of choices
  return out(root).replace(/(\[[^\]\n]+\])\n\n(?=\[)/g, "$1 ");
}

/** A program as Markdown; a program that does not evaluate keeps its title, so the reader still knows a card was there. */
export function programMarkdown(program: string, compact = false): string {
  try {
    const { root, state } = evaluate(program);
    if (root) return toMarkdown(root, state, compact);
  } catch {}
  const title = cardTitle(program);
  return title ? `**${title}**` : "";
}

/** `text` with every UI block replaced by its Markdown: what a channel that cannot draw cards shows. */
export function markdownFallback(text: string, compact = false): string {
  if (!/```/.test(text)) return text;
  return segments(text).map((s) => (s.kind === "md" ? s.text : programMarkdown(s.program, compact))).filter((t) => t.trim()).join("\n\n");
}
