// Noop's Generative UI component library, in OpenUI Lang (@openuidev/lang-core). One definition serves every side:
// the NSH client renders it natively (view.tsx), the daemon checks agents' programs and turns them into Markdown for
// channels that cannot draw them (check.ts, fallback.ts), and the guide agents read is generated from it (prompt.ts).
// No `nsh` import here: the daemon and the tests load this file under Bun.
//
// Arguments are positional, in the key order of each schema: that order is part of the language agents write, so a
// prop is only ever added at the end. Names never reuse a reserved OpenUI word (Query, Mutation, Action, @builtins).
import { createLibrary, defineComponent, action } from "@openuidev/lang-core";
import { reactive } from "@openuidev/lang-core/runtime";
import { z } from "zod/v4";

/** Any component, a string (drawn as text) or an array of them: OpenUI's own libraries type children this loosely. */
const node = z.any();
const nodes = z.array(node);
const tone = z.enum(["neutral", "info", "success", "warning", "danger"]);
/** A choice's option: a bare string, or a value with the words shown for it. */
const option = z.union([z.string(), z.object({ value: z.string(), label: z.string().optional(), detail: z.string().optional() })]);
const rules = z.object({
  required: z.boolean().optional(), email: z.boolean().optional(), url: z.boolean().optional(), numeric: z.boolean().optional(),
  minLength: z.number().optional(), maxLength: z.number().optional(), min: z.number().optional(), max: z.number().optional(), pattern: z.string().optional(),
}).optional();

/** What a group of the guide is for, in the order the guide lists them. */
export const GROUPS = {
  Layout: "Containers. Every block's root is one Card.",
  Content: "Text and small facts.",
  Data: "Numbers, tables and charts.",
  Work: "Plans, steps, comparisons, timelines: what the team proposes or did.",
  Inputs: "Things the owner fills in or picks. Inside a Form they are sent together with its submit button.",
  Actions: "What sends the owner's answer back to you.",
} as const;
export type Group = keyof typeof GROUPS;

type Def = { group: Group; example: string };
const meta = new Map<string, Def>();

/** A component of the library, with its group and one example line for the guide. */
function component<T extends z.ZodObject<any>>(name: string, group: Group, description: string, props: T, example: string) {
  meta.set(name, { group, example });
  return defineComponent({ name, description, props: props as any, component: null });
}

const C = [
  // ---- Layout
  component("Card", "Layout", "The root of every block: a titled surface. `note` is a faint line under the title.",
    z.object({ title: z.string(), children: nodes, note: z.string().optional() }),
    `root = Card("Release 1.4", [Text("Ready to ship."), Button("Ship it", null, "primary")], "3 PRs merged")`),
  component("Stack", "Layout", "Lays children out in a column (default) or a row; rows wrap on narrow screens.",
    z.object({ children: nodes, direction: z.enum(["column", "row"]).optional(), gap: z.enum(["s", "m", "l"]).optional() }),
    `Stack([Metric("Open", 12), Metric("Done", 40)], "row")`),
  component("Section", "Layout", "A titled group inside a card; `collapsed: true` starts it folded (details the owner may skip).",
    z.object({ title: z.string(), children: nodes, collapsed: z.boolean().optional() }),
    `Section("Details", [Markdown("…")], true)`),
  component("Tabs", "Layout", "Switchable panes; each tab is {label, children}.",
    z.object({ tabs: z.array(z.object({ label: z.string(), children: nodes })) }),
    `Tabs([{label: "macOS", children: [Text("…")]}, {label: "Linux", children: [Text("…")]}])`),
  component("Divider", "Layout", "A hairline between parts.", z.object({}), `Divider()`),
  // ---- Content
  component("Text", "Content", "A paragraph of plain text.",
    z.object({ text: z.string(), tone: z.enum(["normal", "muted", "strong", "success", "warning", "danger"]).optional(), size: z.enum(["s", "m", "l"]).optional() }),
    `Text("All checks passed.", "success")`),
  component("Markdown", "Content", "Rich text: GitHub Markdown with links, lists, inline code.",
    z.object({ text: z.string() }), `Markdown("See **#123** and \`src/core.ts\`")`),
  component("Callout", "Content", "A highlighted note: a risk, a caveat, a success.",
    z.object({ text: z.string(), tone: tone.optional(), title: z.string().optional() }),
    `Callout("The migration is not reversible.", "warning", "Heads up")`),
  component("Badge", "Content", "A short status tag.", z.object({ label: z.string(), tone: tone.optional() }), `Badge("CI green", "success")`),
  component("KeyValue", "Content", "Facts as label/value rows: an array of [label, value] pairs, or an object.",
    z.object({ items: z.union([z.array(z.array(z.any())), z.record(z.string(), z.any())]) }),
    `KeyValue([["Branch", "main"], ["Commit", "a545d7b"]])`),
  component("Code", "Content", "A block of code or command output, monospaced.",
    z.object({ code: z.string(), language: z.string().optional() }), `Code("bun test", "sh")`),
  component("Link", "Content", "A link the owner can open (https only).",
    z.object({ label: z.string(), url: z.string() }), `Link("PR #42", "https://github.com/o/r/pull/42")`),
  // ---- Data
  component("Metric", "Data", "One number with its label; trend up/down/flat colors the note.",
    z.object({ label: z.string(), value: z.union([z.string(), z.number()]), note: z.string().optional(), trend: z.enum(["up", "down", "flat"]).optional() }),
    `Metric("p95 latency", "182 ms", "-12% vs last week", "up")`),
  component("Table", "Data", "Rows under column headers. Cells are strings or numbers.",
    z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.any())), caption: z.string().optional() }),
    `Table(["Host", "State"], [["mac", "online"], ["linux", "busy"]])`),
  component("Chart", "Data", "A chart of one or more series over shared labels. type: bar, hbar (bars across), line, area, pie, donut (pie and donut read the first series).",
    z.object({ type: z.enum(["bar", "hbar", "line", "area", "pie", "donut"]), labels: z.array(z.string()), series: z.array(z.object({ name: z.string(), values: z.array(z.number()) })),
      title: z.string().optional(), unit: z.string().optional(), stacked: z.boolean().optional() }),
    `Chart("bar", ["Mon", "Tue", "Wed"], [{name: "Runs", values: [12, 18, 9]}], "Runs per day")`),
  component("Progress", "Data", "A labelled bar from 0 to max (100 by default).",
    z.object({ label: z.string(), value: z.number(), max: z.number().optional(), tone: tone.optional() }),
    `Progress("Coverage", 82)`),
  component("List", "Data", "A list of strings, or of {title, detail?, status?} with status done|current|todo|blocked|skipped.",
    z.object({ items: z.array(z.union([z.string(), z.object({ title: z.string(), detail: z.string().optional(), status: z.string().optional() })])), ordered: z.boolean().optional() }),
    `List(["Bump version", "Tag", "Publish"], true)`),
  // ---- Work
  component("Steps", "Work", "Progress through stages. status: done | current | todo | blocked | skipped.",
    z.object({ items: z.array(z.object({ title: z.string(), detail: z.string().optional(), status: z.enum(["done", "current", "todo", "blocked", "skipped"]).optional() })) }),
    `Steps([{title: "Build", status: "done"}, {title: "Test", status: "current"}, {title: "Ship"}])`),
  component("Plan", "Work", "A plan for the owner to approve. The owner can comment on each step and drop optional ones; `submit` (button text) sends the approval with the comments. Leave submit out for a plan that is only shown.",
    z.object({ steps: z.array(z.object({ title: z.string(), detail: z.string().optional(), files: z.array(z.string()).optional(), risk: z.enum(["low", "medium", "high"]).optional(),
      estimate: z.string().optional(), optional: z.boolean().optional() })), submit: z.string().optional(), comments: z.boolean().optional() }),
    `Plan([{title: "Add the parser", risk: "low", estimate: "1h"}, {title: "Docs", optional: true}], "Approve plan", true)`),
  component("Compare", "Work", "Options side by side: pros, cons, cost, risk. `choose` (a verb such as \"Go with\") gives each option a button that sends \"<choose> <title>\". Mark the one you recommend.",
    z.object({ options: z.array(z.object({ title: z.string(), summary: z.string().optional(), pros: z.array(z.string()).optional(), cons: z.array(z.string()).optional(),
      cost: z.string().optional(), risk: z.enum(["low", "medium", "high"]).optional(), recommended: z.boolean().optional() })), choose: z.string().optional() }),
    `Compare([{title: "SQLite", pros: ["no server"], cons: ["one writer"], recommended: true}, {title: "Postgres", pros: ["scales"], cost: "$15/mo"}], "Go with")`),
  component("Timeline", "Work", "Events in order: {time, title, detail?, tone?}.",
    z.object({ items: z.array(z.object({ time: z.string(), title: z.string(), detail: z.string().optional(), tone: tone.optional() })) }),
    `Timeline([{time: "09:12", title: "Deploy started"}, {time: "09:20", title: "Rolled back", tone: "danger"}])`),
  // ---- Inputs
  component("Form", "Inputs", "Groups fields; its submit button (text `submit`, default Submit) sends every field's value with that text.",
    z.object({ name: z.string(), children: nodes, submit: z.string().optional() }),
    `Form("deploy", [Select("env", "Environment", ["staging", "production"]), TextArea("note", "Notes")], "Deploy")`),
  component("Input", "Inputs", "A one-line text field. `value` may bind a $variable.",
    z.object({ name: z.string(), label: z.string(), placeholder: z.string().optional(), value: reactive(z.string().optional()), rules }),
    `Input("title", "Title", "Short and specific", null, {required: true})`),
  component("TextArea", "Inputs", "A multi-line text field.",
    z.object({ name: z.string(), label: z.string(), placeholder: z.string().optional(), value: reactive(z.string().optional()), rules }),
    `TextArea("why", "Why?")`),
  component("Select", "Inputs", "Pick one of many options from a drop-down.",
    z.object({ name: z.string(), label: z.string(), options: z.array(option), value: reactive(z.string().optional()) }),
    `Select("region", "Region", ["us-east", "eu-west"])`),
  component("Choice", "Inputs", "Options shown at once: chips, or cards when options have a detail. `multi: true` picks several.",
    z.object({ name: z.string(), options: z.array(option), value: reactive(z.union([z.string(), z.array(z.string())]).optional()), multi: z.boolean().optional(), label: z.string().optional() }),
    `$plan = "pro"\nChoice("plan", [{value: "free", label: "Free"}, {value: "pro", label: "Pro", detail: "$9/mo"}], $plan)`),
  component("Checkbox", "Inputs", "A yes/no box.",
    z.object({ name: z.string(), label: z.string(), value: reactive(z.boolean().optional()) }), `Checkbox("tests", "Also add tests")`),
  component("Slider", "Inputs", "A number between min and max. Bind a $variable to recompute other parts live, with no message.",
    z.object({ name: z.string(), label: z.string(), min: z.number(), max: z.number(), value: reactive(z.number().optional()), step: z.number().optional() }),
    `$seats = 5\nSlider("seats", "Seats", 1, 50, $seats)`),
  // ---- Actions
  component("Button", "Actions", "Sends its label to you, or runs `action`: @ToAssistant(\"text\") sends that text, @Set($x, v) changes state, @OpenUrl(url) opens a link; Action([...]) runs several.",
    z.object({ label: z.string(), action: action().optional(), variant: z.enum(["primary", "secondary", "danger", "ghost"]).optional() }),
    `Button("Use " + $plan, @ToAssistant("Use the " + $plan + " plan"), "primary")`),
  component("Buttons", "Actions", "A row of buttons.", z.object({ buttons: nodes }), `Buttons([Button("Yes", null, "primary"), Button("No")])`),
  component("FollowUps", "Actions", "Suggested next questions or replies, one tap each.",
    z.object({ items: z.array(z.string()) }), `FollowUps(["Show the diff", "Run it on Linux too"])`),
];

export const library = createLibrary({ components: C, root: "Card" });
export const ROOT = "Card";
export const COMPONENTS = C.map((c) => c.name);
export const groupOf = (name: string): Group | undefined => meta.get(name)?.group;
export const exampleOf = (name: string): string | undefined => meta.get(name)?.example;

/** The fence agents write a program in. `ui` is accepted too, as the Paseo plugins write it. */
export const FENCE = "openui";
/** A program longer than this is not drawn (its Markdown is shown instead): a card is a summary, not a report. */
export const MAX_PROGRAM = 12_000;
/** At most this many blocks in one message are drawn; the rest show as Markdown. */
export const MAX_BLOCKS = 4;
