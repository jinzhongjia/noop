// What agents are told about cards. Every prompt carries only a short brief; the component reference is read on demand
// (`noop ui guide` for task agents, the brain's `ui_guide` tool), as the Paseo Generative UI plugins load theirs, so a
// run that draws no card pays a few dozen tokens for it.
import { COMPONENTS, exampleOf, GROUPS, type Group, groupOf, library } from "./library";

const RULES = `Rules for cards:
- Use one only when structure beats prose: options to compare, a plan to approve, numbers or a trend, a table, a form to fill in, a status overview. Otherwise write plain text.
- The text around the card still says the answer in one or two plain sentences: notifications, Slack and old clients show the text and a Markdown copy of the card.
- Never ask for approval of a gated action (merge, release, publish, deploy, spend, delete, settings) on a card: that is a decision card (needs_decision). A card's reply never answers one.
- Small: one Card, at most about 40 lines. No secrets, tokens or personal data.`;

/** The brief in a task agent's prompt (src/runner.ts). */
export const TASK_BRIEF = `# Interactive cards (optional)
The owner's Noop app draws a fenced \`\`\`openui block (OpenUI Lang) as a native card: tables, charts, metrics, plans, option comparisons, forms. What the owner picks or types on it comes back to this task as the owner's next message.
To add one to your result, put the program in the result's "ui" field (a string; "summary" stays the plain-text answer) or as one \`\`\`openui block just before the json block. Run \`noop ui guide\` (or \`noop ui guide Plan Compare\`) for the components and syntax before writing one, and \`noop ui check <file>\` to validate it.
${RULES}`;

/** The brief in the chat brain's system prompt (src/brain.ts). */
export const BRAIN_BRIEF = `Cards (use them proactively; the owner should never have to ask): a reply may end with one fenced \`\`\`openui block (OpenUI Lang), drawn as a native, display-only card (a chat reply's card cannot send answers yet, so no Choice/Form/buttons; the owner answers by typing). Add a card whenever the content has structure: 3+ tasks/PRs/hosts with state (Table), options to weigh (Compare), a multi-step plan (Plan), numbers (Metric). Keep the whole reply under 1800 characters: a longer one is cut and loses the card's closing fence, so trim rows. Skip it only for chit-chat or an answer one sentence fully carries. The sentence stays; the card adds the detail, so the "one or two sentences" rule applies to the text, not the card. Never for approvals (those are decision cards; a "[ui:…]" message never answers one). Syntax: \`root = Card("Title", [Table(["A","B"], [["x","y"]])])\`; call ui_guide only for components you have not used.`;

const SYNTAX = `OpenUI Lang, one statement per line: \`name = Expression\`; the entry is \`root = Card("Title", [children])\`.
- Arguments are positional, in the order of the signature; \`null\` skips an optional one. No named arguments.
- Values: "strings", numbers, true/false, null, [arrays], {objects: "with keys"}, Component(...) calls, references to other statements (defined before or after use).
- State: \`$name = default\` declares a variable; pass it to an input's value to bind it, use it in expressions (\`"$" + $seats * 9\`, \`$tab == "a" ? X : Y\`) and the card recomputes as the owner changes it, with no message.
- Built-ins: @Count @Sum @Avg @Min @Max @Round @Sort @Filter @Each(list, "x", Template(x)).
- Actions on Button: no action sends the label; @ToAssistant("text") sends that text; @Set($x, value) / @Reset($x) change state; @OpenUrl("https://…") opens a link; Action([step, …]) runs several. A Form's submit sends its fields' values too; inputs outside a Form are sent with any button press.
- A Plan with \`submit\` and \`comments: true\` lets the owner comment on steps and drop optional ones before approving; Compare with \`choose\` gives each option a button.`;

const signatures = (): Map<string, string> => {
  const spec = library.toSpec() as unknown as { components: Record<string, { signature: string; description: string }> };
  return new Map(Object.entries(spec.components).map(([name, c]) => [name, `${c.signature} — ${c.description}`]));
};

const EXAMPLE = `\`\`\`openui
$env = "staging"
root = Card("Deploy v1.4", [summary, Form("deploy", [Choice("env", ["staging", "production"], $env)], "Deploy to " + $env)], "3 PRs since v1.3")
summary = Stack([Metric("Tests", "412 passed", null, "up"), Metric("Bundle", "1.2 MB", "+3%", "down")], "row")
\`\`\``;

/**
 * The reference: syntax, every component's signature grouped, one example. Given component names, only those, each
 * with its example (unknown names are listed so a misspelling is caught).
 */
export function guide(only: string[] = []): string {
  const sig = signatures();
  const want = only.map((n) => COMPONENTS.find((c) => c.toLowerCase() === n.toLowerCase()) ?? n);
  if (want.length) {
    const unknown = want.filter((n) => !sig.has(n));
    return [
      ...want.filter((n) => sig.has(n)).map((n) => `${sig.get(n)}\n  e.g. ${exampleOf(n)?.replace(/\n/g, "\n       ")}`),
      unknown.length ? `Unknown: ${unknown.join(", ")}. Components: ${COMPONENTS.join(", ")}` : "",
    ].filter(Boolean).join("\n\n");
  }
  const groups = Object.keys(GROUPS) as Group[];
  return [
    SYNTAX,
    ...groups.map((g) => `## ${g}: ${GROUPS[g]}\n${COMPONENTS.filter((c) => groupOf(c) === g).map((c) => `- ${sig.get(c)}`).join("\n")}`),
    `## Example\n${EXAMPLE}`,
    RULES,
  ].join("\n\n");
}
