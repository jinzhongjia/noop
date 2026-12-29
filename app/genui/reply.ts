// What the owner's press on a card sends back: one ordinary chat message, readable as typed words, ending with a mark
// naming the card. The mark lets every client show the card as answered, and lets the daemon tell a card's reply from
// a typed one: a card's reply never answers a decision card, approvals stay on those (src/server.ts, src/brain.ts).

/** `[ui:1a2b3c4d · Title]` on the reply's last line. */
const MARK = /\n?\[ui:([0-9a-z]{8})(?: · [^\]\n]{0,80})?\]\s*$/;
/** A decision / proposal / login answer ("D-0012 A"): never sent from a card. */
const CARD_ANSWER = /^\s*[DLP]-[A-Z]?\d{4}\b/;
/** The longest reply a card sends: a card is a quick answer, not a document. */
export const MAX_REPLY = 4000;

/** A card's short id: eight characters of its message's id, which is unique enough within one chat. */
export const cardId = (eventId: string) => eventId.replace(/[^0-9a-z]/gi, "").toLowerCase().slice(-8).padStart(8, "0");

export type Field = { label: string; value: unknown };

const shown = (v: unknown): string => {
  if (v == null) return "";
  if (Array.isArray(v)) return v.map(shown).filter(Boolean).join(", ");
  if (typeof v === "boolean") return v ? "✓" : "✗";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v).trim();
};

/**
 * The reply's text: the pressed button's words, the filled-in fields as "- Label: value" (empty ones left out), any
 * extra lines the card adds (a plan's comments), then the mark. Null when there is nothing to send, or when the words
 * would answer a decision card, which only that card's own buttons may do.
 */
export function composeReply(o: { message: string; fields?: Field[]; notes?: string[]; card: string; title?: string }): { text: string } | { error: "empty" | "decision" } {
  const message = o.message.trim();
  if (CARD_ANSWER.test(message)) return { error: "decision" };
  const fields = (o.fields ?? []).map((f) => [f.label.trim(), shown(f.value)] as const).filter(([l, v]) => l && v);
  const notes = (o.notes ?? []).map((n) => n.trim()).filter(Boolean);
  if (!message && !fields.length && !notes.length) return { error: "empty" };
  const title = (o.title ?? "").replace(/[\]\n]/g, " ").trim().slice(0, 60);
  const body = [message, ...fields.map(([l, v]) => `- ${l}: ${v}`), ...notes].filter(Boolean).join("\n").slice(0, MAX_REPLY);
  return { text: `${body}\n[ui:${o.card}${title ? ` · ${title}` : ""}]` };
}

/** The card a message answers (its short id), if it was sent from one. */
export const replyCard = (text: string): string | null => MARK.exec(text)?.[1] ?? null;
/** The message without its card mark: what an owner bubble shows. */
export const stripMark = (text: string) => text.replace(MARK, "").trimEnd();
export const isCardReply = (text: string) => MARK.test(text);

/** The owner's replies from cards, by card id: the latest one wins (a card can be answered again after an edit). */
export function cardReplies(events: { kind?: string; from?: string; text: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.from !== "owner" && e.kind !== "owner") continue;
    const id = replyCard(e.text);
    if (id) out.set(id, stripMark(e.text));
  }
  return out;
}
