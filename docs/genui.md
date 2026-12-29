# Interactive cards (Generative UI)

Agents can add an interactive card to what they say: a table, a chart, metrics, a plan to approve, a comparison of
options, a small form. The Noop app draws it natively, between the message's Markdown, and what the owner picks or
types on it goes back to the agent as the owner's next message. Everywhere else (Slack, Discord, ntfy, phone
notifications, older clients) the card is plain Markdown.

The design borrows from [OpenUI](https://github.com/thesysdev/openui) (the language and its parser, used as is) and
from two Paseo plugins ([paseo-plugin-genui](https://github.com/anh-chu/paseo-plugin-genui),
[paseo-plugin-gen-ui-plus](https://github.com/eliottcrancee/paseo-plugin-gen-ui-plus)): their component set, the
"answer goes back as a chat message" interaction, and loading the component guide only when an agent asks for it.
Neither plugin is ported: there is no React, no WebView, no iframe and no extra service.

## How a card travels

```
agent (any CLI)            daemon                         Worker                   app (NSH)
 ```openui block  ──▶  check() · attach to the  ──▶  event text, as is  ──▶  segments() → <GenUi>
 or result "ui"        summary (withBlock)            (no parsing)             native views
                                                                                  │ press / fill
 brain / task  ◀──  handleOwnerMessage: never  ◀──  POST /api/messages  ◀──  composeReply():
 reads the reply     a decision answer               (one owner message)      "…\n[ui:1a2b3c4d · Title]"
```

- **The format** is an [OpenUI Lang](https://github.com/thesysdev/openui) program in a fenced block tagged `openui`
  (or `ui`). It is plain text inside the event, so the Worker, the D1/SQLite schema and the sync protocol do not
  change; a card is stored and synced like any other message text.
- **Parsing and state** are `@openuidev/lang-core`: its parser, its reactive `$state`, its built-in functions and its
  actions (`@ToAssistant`, `@Set`, `@Reset`, `@OpenUrl`). The component library (`app/genui/library.ts`) is
  defined with lang-core's `defineComponent` and zod schemas; the same definitions produce the agents' guide
  (`library.toSpec()`), the checker and the renderer's props.
- **Drawing** is `app/genui/view.tsx`: NSH views styled with the app's own tokens (`app/ui`), charts with
  `nsh/base/plot`. The runtime evaluates the program again when state changes; views are kept by position, so a field
  being typed in, an open section or the chosen tab survive.

## Components

`noop ui guide` prints the full reference; `noop ui guide Plan Compare` only those.

| Group | Components |
|---|---|
| Layout | `Card` (the root), `Stack`, `Section`, `Tabs`, `Divider` |
| Content | `Text`, `Markdown`, `Callout`, `Badge`, `KeyValue`, `Code`, `Link` |
| Data | `Metric`, `Table`, `Chart` (bar, hbar, line, area, pie, donut), `Progress`, `List` |
| Work | `Steps`, `Plan` (comment on steps, skip optional ones, approve), `Compare` (pick an option), `Timeline` |
| Inputs | `Form`, `Input`, `TextArea`, `Select`, `Choice`, `Checkbox`, `Slider` (with validation rules) |
| Actions | `Button`, `Buttons`, `FollowUps` |

```openui
$env = "staging"
root = Card("Deploy v1.4", [
  Table(["PR", "Risk"], [["#12 parser", "low"], ["#15 sync", "high"]]),
  Form("deploy", [
    Choice("env", ["staging", "production"], $env, false, "Environment"),
    TextArea("why", "Reason", "", null, {required: true})
  ], "Deploy to " + $env)
], "3 PRs merged since v1.3")
```

To add a component: define it in `app/genui/library.ts` (signature, description, one example), draw it in
`view.tsx` (`draw()`), say what it is in Markdown in `fallback.ts`. The guide, the checker and the tests pick it up.

## Where cards come from

- **Tasks (every CLI).** The task prompt carries a short brief (`TASK_BRIEF`, about 300 tokens). An agent puts a
  program in its result's `ui` field, or writes a ` ```openui ` block right before its ` ```json ` result block, and can
  run `noop ui check <file>` first. The daemon (`src/genui.ts` `resultCard`) checks it; one that does not parse,
  names an unknown component or has a wrong argument is left out (the journal says why) and the owner gets the
  summary alone. A block anywhere else in the output, such as the guide's example the agent read, is ignored. Done and
  waiting results carry the card; decision cards never do.
- **Chat.** The chat brain's system prompt has a two-line brief (`BRAIN_BRIEF`). Its reply may end with one
  ` ```openui ` block; it reads the component reference through the brain-only read tool `ui_guide` only when it
  wants to write one. In the brain's own context, earlier cards are shrunk to their compact Markdown.

## Replying from a card

A press sends one ordinary owner message, composed by `app/genui/reply.ts`:

```
Deploy to production
- Environment: production
- Reason: hotfix for the sync bug
[ui:1a2b3c4d · Deploy v1.4]
```

The pressed button's words, the fields of its form (empty ones left out), any lines the card adds (a plan's step
comments and skipped steps), then a mark naming the card. In the main chat it replies to the card's task when the
message is about one; on a task's page it is said on that page, like typing it there. The owner's bubble shows the text
without the mark, with a small "sent from a card" note. The card itself then shows "You replied: …" and its inputs go
read-only; "Change" reopens it for another answer. What the owner set but has not sent is kept on the device
(`Storage`, per card) and cleared once sent.

## Security

- **A card never approves anything.** Decision, proposal and login cards are answered only on their own cards. A card
  reply that starts with a card id (`D-0012 A`) is refused in the app; on the daemon, `handleOwnerMessage` never
  treats a message with a `[ui:…]` mark as a decision answer, whatever its words or `reply_to`, and the brain's
  `answer_decision` refuses while handling one. The agent wrote the card, so it could word a button as an approval.
- **Links** open only for `https://`. `@OpenUrl` and `Link` with any other scheme do nothing.
- **No code runs.** OpenUI Lang has no function definitions and no access to anything outside the card's own state;
  lang-core's `Query`/`Mutation` tools are not wired (no tool provider is given to the runtime), so a card cannot call
  the Worker, the daemon or an MCP server.
- **Size limits.** 12,000 characters per program and four drawn cards per message; past that the Markdown shows.
- **Privacy.** lang-core's install telemetry (`postinstall`) is blocked by Bun and its runtime telemetry is opt-in and
  off; the app bundle contains neither the MCP SDK nor any analytics code.

## Cost

Tokens:

- Task prompts: `TASK_BRIEF` plus one line in the result spec, about 320 tokens, on every task run.
- Chat: `BRAIN_BRIEF` in the system prompt, about 130 tokens, cached with the rest of it. The full reference
  (`ui_guide`, about 2,000 tokens; one component about 100) is read only when the brain writes a card.
- Earlier cards in the brain's chat context are compacted to Markdown, usually shorter than the program.

Cloudflare (the [budget rule](../AGENTS.md)): a card is part of a message's text, so it adds **no requests and no rows**.
Its bytes ride the event row that the message writes anyway (at most 12 KB a card, typically 0.5–2 KB). A reply from a
card is one owner message, the same `POST /api/messages` as typing. Nothing is polled and nothing is on a timer; unsent
input stays on the device. The Worker never parses a card: its push notifications use the card's title (a regex in
`app/notify.ts`), so lang-core is not in the Worker bundle.

## Markdown fallback

`app/genui/fallback.ts` turns an evaluated card into Markdown: the title in bold, tables as tables, a chart as a
table of its values, steps with ✓ ● ○, a plan as a numbered list with its risks, inputs as `- Label: value`, buttons as
`[Label]`. It is what Slack, Discord and ntfy get (`src/notify.ts`), what `noop ui preview` prints, and what the app shows
for a card it cannot draw (with its source a press away). An older app shows the fenced block as code.

## Files

| Path | What |
|---|---|
| `app/genui/library.ts` | components (lang-core `defineComponent` + zod), groups, examples, limits |
| `app/genui/blocks.ts` | finding ` ```openui ` blocks in a message; card titles |
| `app/genui/check.ts` | parse + headless evaluation; the checker agents and the daemon use |
| `app/genui/fallback.ts` | Markdown of a card |
| `app/genui/reply.ts` | the reply format and its mark; which card a reply answers |
| `app/genui/prompt.ts` | `TASK_BRIEF`, `BRAIN_BRIEF`, the `noop ui guide` text |
| `app/genui/view.tsx` | the native renderer |
| `src/genui.ts` | `noop ui guide · check · preview`; picking and checking a task's card |
| `test/genui.test.ts`, `app/genui/genui.test.tsx` | core and guards; the renderer, headless |

## What a press shows and does

A button whose `@ToAssistant` text differs from its label shows that text under it ("Sends: …"), a `@OpenUrl` button shows the host it opens, and a `Link` shows its host after the label, so a card cannot send words the owner never saw or hide where a link leads. In the Markdown fallback, code is fenced with more backticks than it contains (it cannot close its fence and write Markdown after it), and `withBlock` does the same for a program.
