import { cleanup, computed, effect, ErrorBoundary, openUrl, signal, Storage, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { type ActionEvent } from "@openuidev/lang-core";
import { createRendererRuntime } from "@openuidev/lang-core/runtime";
import { L } from "../i18n";
import { alpha, Button, colors, focusRing, Icon, radius, seeThrough } from "../ui";
import { cardTitle } from "./blocks";
import { normalize } from "./check";
import { programMarkdown } from "./fallback";
import { library, ROOT } from "./library";
import { cardId, composeReply, stripMark } from "./reply";
import { MONO, quiet, propsOf, str, type Ctx, type FieldEntry, type Props } from "./node";
import { CardBody, NodeView } from "./layout";

// ---------------------------------------------------------------- the card

export type GenUiProps = {
  /** The OpenUI Lang program (a fenced block's content). */
  program: string;
  /** The message it is in: its card id, and where the owner's unsent input is kept. */
  id: string;
  /** Sends the owner's reply as a chat message; without it the card shows but sends nothing. */
  onSend?: (text: string) => Promise<unknown> | unknown;
  /** The owner's reply to this card, when it has one: the card is then a record of it. */
  answered?: string | null;
  /** Draws Markdown the way the chat does (task chips, links). */
  markdown: (text: string) => JSX.Element;
};

/** One card. A program that does not draw falls back to its Markdown, with its source a press away. */
export function GenUi(props: GenUiProps) {
  return (
    <ErrorBoundary fallback={(err) => <Fallback program={props.program} markdown={props.markdown} why={String((err as Error)?.message ?? err)} />}>
      <CardRuntime {...props} />
    </ErrorBoundary>
  );
}

const STATE_KEY = (id: string) => `genui:${id}`;
const DRAFTS_KEY = "genui.__drafts";
const DRAFT_MAX = 50;
const DRAFT_TTL_MS = 30 * 86_400_000;
type DraftMeta = { id: string; at: number };
let draftMeta: DraftMeta[] | null = null;
let draftMetaLoading: Promise<void> | null = null;
async function loadDraftMeta(): Promise<DraftMeta[]> {
  if (draftMeta) return draftMeta;
  if (!draftMetaLoading) {
    draftMetaLoading = Promise.resolve().then(async () => {
      try {
        const raw = await Storage.getItem(DRAFTS_KEY);
        const parsed = JSON.parse(raw ?? "[]");
        draftMeta = Array.isArray(parsed) ? parsed.filter((x: unknown): x is DraftMeta => !!x && typeof (x as DraftMeta).id === "string" && typeof (x as DraftMeta).at === "number") : [];
      } catch {
        draftMeta = [];
      }
    });
  }
  await draftMetaLoading;
  return draftMeta ?? [];
}
/** Remember a live draft and prune old or excess `genui:*` keys (bounded LRU/TTL). */
async function rememberDraft(id: string) {
  try {
    const prev = await loadDraftMeta();
    const now = Date.now();
    const next = [{ id, at: now }, ...prev.filter((x) => x.id !== id)];
    const expired = next.filter((x) => now - x.at > DRAFT_TTL_MS);
    const live = next.filter((x) => now - x.at <= DRAFT_TTL_MS);
    const keep = live.slice(0, DRAFT_MAX);
    for (const x of [...expired, ...live.slice(DRAFT_MAX)]) void Storage.removeItem(STATE_KEY(x.id)).catch(() => {});
    draftMeta = keep;
    await Storage.setItem(DRAFTS_KEY, JSON.stringify(keep)).catch(() => {});
  } catch {}
}
async function forgetDraft(id: string) {
  try {
    const prev = await loadDraftMeta();
    const next = prev.filter((x) => x.id !== id);
    if (next.length === prev.length) return;
    draftMeta = next;
    await Storage.setItem(DRAFTS_KEY, JSON.stringify(next)).catch(() => {});
  } catch {}
}

function CardRuntime(props: GenUiProps) {
  const program = normalize(props.program);
  const version = signal(0);
  const saved = signal<Record<string, unknown> | undefined>(undefined);
  const sending = signal(false);
  const sent = signal<string | null>(null);
  const reopened = signal(false);
  const problem = signal("");
  let saveTimer: number | undefined;
  const rt = createRendererRuntime({
    library,
    initialState: () => untracked(saved),
    callbacks: () => ({
      onAction: (e: ActionEvent) => onAction(e),
      onStateUpdate: (state) => {
        // what the owner set but has not sent yet survives a restart (this device only)
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          void Storage.setItem(STATE_KEY(props.id), JSON.stringify(state)).catch(() => {});
          void rememberDraft(props.id);
        }, 400);
      },
      onError: () => {},
    }),
  });
  const stop = rt.subscribe(() => version.update((v) => v + 1));
  let mounted = false;
  const out = computed(() => {
    version();
    saved();
    return rt.render(program, false);
  });
  effect(() => {
    out();
    untracked(() => {
      if (!mounted) { mounted = true; rt.mount(); } else rt.commit();
    });
  });
  cleanup(() => { stop(); rt.unmount(); clearTimeout(saveTimer); });
  void Storage.getItem(STATE_KEY(props.id)).then((v) => {
    if (!v) return;
    try { saved.set(JSON.parse(v)); } catch {}
  }).catch(() => {});

  const answer = () => sent() ?? props.answered ?? null;
  const frozen = () => !!answer() && !reopened();
  const locked = () => !props.onSend || sending() || frozen();
  const title = () => str(propsOf(() => out().tree.root).title) || cardTitle(program) || "";
  const fields = new Map<string, FieldEntry>();

  function onAction(e: ActionEvent) {
    if (e.type === "open_url") {
      const url = str((e.params as Props)?.url);
      if (/^https:\/\//i.test(url)) void openUrl(url).catch(() => {});
      return;
    }
    if (e.type === "continue_conversation") send(e.humanFriendlyMessage ?? "", { form: e.formName });
  }

  async function send(message: string, scope: { form?: string; notes?: string[]; fields?: boolean } = {}) {
    if (untracked(locked)) return;
    problem.set("");
    const mine = scope.fields === false ? [] : [...fields.values()].filter((f) => f.form === scope.form);
    const bad = mine.map((f) => (f.touch(), f.check())).find(Boolean);
    if (bad) return problem.set(bad);
    const r = composeReply({ message, fields: mine.map((f) => ({ label: f.label, value: f.get() })), notes: scope.notes, card: cardId(props.id), title: untracked(title) });
    if ("error" in r) return problem.set(r.error === "decision" ? L("A decision is answered on its own card, not from here.", "决策请在它自己的卡片上回答，这里不能代答。") : L("Nothing to send yet.", "还没有可发送的内容。"));
    sending.set(true);
    try {
      await props.onSend!(r.text);
      sent.set(stripMark(r.text));
      reopened.set(false);
      clearTimeout(saveTimer);
      saveTimer = undefined;
      void Storage.removeItem(STATE_KEY(props.id)).catch(() => {});
      void forgetDraft(props.id);
    } catch (err) {
      problem.set(String((err as Error)?.message ?? err));
    } finally {
      sending.set(false);
    }
  }

  const ctx: Ctx = { view: () => out().view, locked, frozen, fields, send: (m, s) => void send(m, s), markdown: props.markdown };
  const root = () => out().tree.root;
  return (
    <If when={root()} else={<Fallback program={props.program} markdown={props.markdown} />}>
      <View selectable testID={`genui-${cardId(props.id)}`} style={{ gap: 12, padding: 16, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: seeThrough(colors.surface), borderWidth: 1, borderColor: alpha(colors.text, 0.08) }}>
        <If when={root()?.typeName === ROOT} else={<NodeView node={root} ctx={ctx} />}>
          <CardBody node={root} ctx={ctx} />
        </If>
        <If when={problem()}>
          <Text testID="genui-problem" style={{ ...quiet, color: colors.danger }}>{problem()}</Text>
        </If>
        <If when={answer() && !reopened()}>
          <View testID="genui-answered" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingTop: 10, borderTopWidth: 0.5, borderTopColor: alpha(colors.text, 0.1) }}>
            <View style={{ paddingTop: 2 }}><Icon name="check" size={14} tint={colors.up} /></View>
            <Text style={{ ...quiet, flex: 1, minWidth: 0 }}>{L("You replied: ", "你的回复：")}{(answer() ?? "").split("\n")[0]}</Text>
            <If when={props.onSend}>
              <Button testID="genui-reopen" label={L("Change", "修改")} size="sm" variant="ghost" onPress={() => reopened.set(true)} />
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

/** What shows when a program does not draw: its Markdown, and its source on request. */
function Fallback(props: { program: string; markdown: (t: string) => JSX.Element; why?: string }) {
  const open = signal(false);
  const md = programMarkdown(props.program);
  return (
    <View testID="genui-fallback" style={{ gap: 8, padding: 14, borderRadius: radius.card, borderWidth: 1, borderColor: alpha(colors.text, 0.08) }}>
      <If when={md}>{props.markdown(md)}</If>
      <View role="button" onPress={() => open.update((o) => !o)} focusVisibleStyle={focusRing()} style={{ flexDirection: "row", alignItems: "center", gap: 6, cursor: "pointer" }}>
        <Icon name={open() ? "chevron-up" : "chevron-down"} size={13} tint={colors.faint} />
        <Text style={{ fontSize: 12, color: colors.faint }}>{L("This card couldn’t be drawn: show its source", "这张卡片无法绘制：查看源码")}</Text>
      </View>
      <If when={open()}>
        <Text style={{ fontFamily: MONO, fontSize: 12, lineHeight: 17, color: colors.muted }}>{props.why ? `${props.why}\n\n${props.program}` : props.program}</Text>
      </If>
    </View>
  );
}
