// The native renderer of Generative UI cards: OpenUI Lang programs (library.ts) drawn with NSH views in the app's own
// look. lang-core's renderer runtime does the language (parsing, $state, @actions, forms); this file only draws the tree
// it evaluates and turns the owner's presses into one chat message (reply.ts). No WebView, no React.
//
// The tree is evaluated again whenever state changes. Views are kept by position (`Each key="index"`) and read their
// node through an accessor, so a field being typed in, an open section or a chosen tab survive every evaluation.
import { cleanup, computed, effect, ErrorBoundary, openUrl, Scroll, signal, Storage, Text, token, untracked, View, type JSX, type TextStyle, type ViewStyle } from "nsh";
import { Input as BaseInput, Select, Slider } from "nsh/base";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { isElementNode, resolveStateField, type ActionEvent, type ElementNode } from "@openuidev/lang-core";
import { createRendererRuntime } from "@openuidev/lang-core/runtime";
import { L } from "../i18n";
import { alpha, Badge, Button, chart, colors, corner, focusRing, Icon, Input as TextField, radius, seeThrough, size, sliderFill, sliderLook, sliderValueClass, sliderValueStyle, space, tints, touch, type BadgeVariant, type ButtonVariant } from "../ui";
import { cardTitle } from "./blocks";
import { normalize } from "./check";
import { programMarkdown } from "./fallback";
import { library, ROOT } from "./library";
import { cardId, composeReply, stripMark } from "./reply";

type Props = Record<string, any>;
type Get = () => unknown;
type RendererView = ReturnType<ReturnType<typeof createRendererRuntime>["render"]>["view"];

/** A field the card would send: its label, its form (none: the card's page), its value now and its check. */
type FieldEntry = { label: string; form?: string; get: () => unknown; check: () => string | null; touch: () => void };

type Ctx = {
  view: () => RendererView;
  /** The Form a view is in. */
  form?: string;
  /** No presses that send: answered, sending, or a card shown where nothing can be sent (a reply's preview). */
  locked: () => boolean;
  /** Answered: the card is a record of the reply, its fields read-only until the owner changes the answer. */
  frozen: () => boolean;
  fields: Map<string, FieldEntry>;
  /** Per-tree counter for positional keys of unnamed input fields. */
  seq?: number;
  send: (message: string, scope?: { form?: string; notes?: string[]; fields?: boolean }) => void;
  markdown: (text: string) => JSX.Element;
};

const MONO = "monospace";
const TONE: Record<string, () => string> = { info: () => colors.info, success: () => colors.up, warning: () => colors.warn, danger: () => colors.danger, neutral: () => colors.muted };
const TINT: Record<string, () => string> = { info: () => tints.info, success: () => tints.up, warning: () => tints.warn, danger: () => tints.danger, neutral: () => alpha(colors.text, 0.05) };
const BADGE: Record<string, BadgeVariant> = { neutral: "neutral", info: "info", success: "up", warning: "warn", danger: "danger" };
const SERIES = () => [chart.s1, chart.s2, chart.s3, chart.s4, chart.s5];
const str = (v: unknown) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
const propsOf = (n: Get): Props => ((n() as ElementNode)?.props ?? {}) as Props;
const optValue = (o: unknown) => (typeof o === "string" ? o : str((o as Props)?.value));
const optLabel = (o: unknown) => (typeof o === "string" ? o : str((o as Props)?.label ?? (o as Props)?.value));
const quiet: TextStyle = { fontSize: 13, lineHeight: 19, color: colors.muted };
const label = (): TextStyle => ({ fontSize: 13, lineHeight: 18, fontWeight: "500", color: colors.muted });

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

function CardBody(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  return (
    <>
      <View style={{ gap: 2 }}>
        <Text style={{ fontSize: 15.5, lineHeight: 22, fontWeight: "600", color: colors.text }}>{str(p().title)}</Text>
        <If when={p().note}><Text style={quiet}>{str(p().note)}</Text></If>
      </View>
      <Children items={() => p().children} ctx={props.ctx} />
    </>
  );
}

// ---------------------------------------------------------------- nodes

/** The children of a container, kept by position. */
function Children(props: { items: Get; ctx: Ctx; row?: boolean; gap?: number }) {
  const list = () => { const v = props.items(); return Array.isArray(v) ? v.filter((x) => x != null && x !== false && x !== "") : v == null ? [] : [v]; };
  return (
    <View style={{ flexDirection: props.row ? "row" : "column", flexWrap: props.row ? "wrap" : "nowrap", gap: props.gap ?? 12, alignItems: props.row ? "flex-start" : "stretch" }}>
      <Each of={list()} key="index">{(item) => <NodeView node={item} ctx={props.ctx} />}</Each>
    </View>
  );
}

/** One node: a component, a string (text), or an array (a column). Its view is made again only when its kind changes. */
function NodeView(props: { node: Get; ctx: Ctx }): JSX.Element {
  const kind = computed(() => {
    const n = props.node();
    if (Array.isArray(n)) return "@list";
    if (isElementNode(n)) return n.typeName;
    return n == null || typeof n === "object" ? "@none" : "@text";
  });
  return <>{((k) => untracked(() => draw(k, props.node, props.ctx)))(kind())}</>;
}

function draw(kind: string, node: Get, ctx: Ctx): JSX.Element {
  switch (kind) {
    case "@none": return null as unknown as JSX.Element;
    case "@text": return <Text style={{ fontSize: size.small, lineHeight: 22, color: colors.text }}>{str(node())}</Text>;
    case "@list": return <Children items={node} ctx={ctx} />;
    case "Card": return <View style={{ gap: 10, padding: 14, borderRadius: radius.inset, backgroundColor: alpha(colors.text, 0.03) }}><CardBody node={node} ctx={ctx} /></View>;
    case "Stack": return <StackView node={node} ctx={ctx} />;
    case "Section": return <SectionView node={node} ctx={ctx} />;
    case "Tabs": return <TabsView node={node} ctx={ctx} />;
    case "Divider": return <View style={{ height: 0.5, backgroundColor: alpha(colors.text, 0.12) }} />;
    case "Text": return <TextNode node={node} />;
    case "Markdown": return <View selectable>{ctx.markdown(str(propsOf(node).text))}</View>;
    case "Callout": return <CalloutView node={node} />;
    case "Badge": return <View style={{ alignSelf: "flex-start" }}><Badge label={str(propsOf(node).label)} variant={BADGE[propsOf(node).tone ?? "neutral"] ?? "neutral"} /></View>;
    case "KeyValue": return <KeyValueView node={node} />;
    case "Code": return <CodeView node={node} />;
    case "Link": return <LinkView node={node} />;
    case "Metric": return <MetricView node={node} />;
    case "Table": return <TableView node={node} />;
    case "Chart": return <ChartView node={node} />;
    case "Progress": return <ProgressView node={node} />;
    case "List": return <ListView node={node} />;
    case "Steps": return <StepsView node={node} />;
    case "Timeline": return <TimelineView node={node} />;
    case "Plan": return <PlanView node={node} ctx={ctx} />;
    case "Compare": return <CompareView node={node} ctx={ctx} />;
    case "Form": return <FormView node={node} ctx={ctx} />;
    case "Input": case "TextArea": return <TextInputView node={node} ctx={ctx} multiline={kind === "TextArea"} />;
    case "Select": return <SelectView node={node} ctx={ctx} />;
    case "Choice": return <ChoiceView node={node} ctx={ctx} />;
    case "Checkbox": return <CheckboxView node={node} ctx={ctx} />;
    case "Slider": return <SliderView node={node} ctx={ctx} />;
    case "Button": return <ButtonView node={node} ctx={ctx} />;
    case "Buttons": return <Children items={() => propsOf(node).buttons} ctx={ctx} row gap={8} />;
    case "FollowUps": return <FollowUpsView node={node} ctx={ctx} />;
    default: return <Text style={quiet}>{L(`(${kind} is not available)`, `（不支持 ${kind}）`)}</Text>;
  }
}

// ---------------------------------------------------------------- layout

function StackView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  const gap = () => ({ s: 6, m: 12, l: 20 } as Record<string, number>)[p().gap ?? "m"] ?? 12;
  const row = () => p().direction === "row";
  return row()
    ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gap(), alignItems: "stretch" }}>
        <Each of={(Array.isArray(p().children) ? p().children : []) as unknown[]} key="index">
          {(item) => <View style={{ flexGrow: 1, flexBasis: touch ? 140 : 160, minWidth: 0 }}><NodeView node={item} ctx={props.ctx} /></View>}
        </Each>
      </View>
    : <Children items={() => p().children} ctx={props.ctx} gap={gap()} />;
}

function SectionView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  const open = signal(!untracked(p).collapsed);
  return (
    <View style={{ gap: 10 }}>
      <View role="button" accessibilityLabel={str(p().title)} onPress={() => open.update((o) => !o)} focusVisibleStyle={focusRing()} style={{ flexDirection: "row", alignItems: "center", gap: 6, cursor: "pointer" }}>
        <Icon name={open() ? "chevron-down" : "chevron"} size={14} tint={colors.muted} />
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{str(p().title)}</Text>
      </View>
      <If when={open()}><View style={{ paddingLeft: 20 }}><Children items={() => p().children} ctx={props.ctx} /></View></If>
    </View>
  );
}

function TabsView(props: { node: Get; ctx: Ctx }) {
  const tabs = () => (Array.isArray(propsOf(props.node).tabs) ? propsOf(props.node).tabs : []) as Props[];
  const at = signal(0);
  const current = () => tabs()[Math.min(at(), Math.max(0, tabs().length - 1))];
  return (
    <View style={{ gap: 12 }}>
      <View role="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, borderBottomWidth: 0.5, borderBottomColor: alpha(colors.text, 0.12) }}>
        <Each of={tabs()} key="index">
          {(t, i) => (
            <View role="tab" testID={`genui-tab-${i()}`} accessibilityLabel={str(t().label)} onPress={() => at.set(i())} focusVisibleStyle={focusRing()}
              style={{ cursor: "pointer", paddingHorizontal: 10, paddingVertical: 7, marginBottom: -0.5, borderBottomWidth: 2, borderBottomColor: at() === i() ? colors.accent : "transparent" }}>
              <Text style={{ fontSize: 13.5, fontWeight: at() === i() ? "600" : "400", color: at() === i() ? colors.text : colors.muted }}>{str(t().label)}</Text>
            </View>
          )}
        </Each>
      </View>
      <Children items={() => current()?.children} ctx={props.ctx} />
    </View>
  );
}

// ---------------------------------------------------------------- content

function TextNode(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const color = () => ({ muted: colors.muted, success: colors.up, warning: colors.warn, danger: colors.danger } as Record<string, string>)[p().tone] ?? colors.text;
  const fs = () => ({ s: 13, m: 15, l: 17 } as Record<string, number>)[p().size ?? "m"] ?? 15;
  return <Text style={{ fontSize: fs(), lineHeight: fs() * 1.45, fontWeight: p().tone === "strong" ? "600" : "400", color: color() }}>{str(p().text)}</Text>;
}

function CalloutView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const tone = () => (p().tone && TONE[p().tone] ? p().tone : "info") as string;
  return (
    <View style={{ flexDirection: "row", gap: 10, padding: 12, borderRadius: radius.inset, backgroundColor: TINT[tone()]() }}>
      <View style={{ width: 3, borderRadius: 2, backgroundColor: TONE[tone()]() }} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <If when={p().title}><Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{str(p().title)}</Text></If>
        <Text style={{ fontSize: 14, lineHeight: 20, color: colors.text }}>{str(p().text)}</Text>
      </View>
    </View>
  );
}

function KeyValueView(props: { node: Get }) {
  const rows = () => { const v = propsOf(props.node).items; return (Array.isArray(v) ? v : Object.entries(v ?? {})) as unknown[][]; };
  return (
    <View style={{ gap: 6 }}>
      <Each of={rows()} key="index">
        {(r) => (
          <View style={{ flexDirection: "row", gap: 12 }}>
            <Text style={{ ...quiet, width: touch ? 110 : 140, flexShrink: 0 }}>{str(r()?.[0])}</Text>
            <Text style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, color: colors.text }}>{str(r()?.[1])}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function CodeView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  return (
    <Scroll horizontal style={{ borderRadius: radius.inset, backgroundColor: alpha(colors.text, 0.05) }}>
      <View style={{ padding: 10 }}>
        <Text style={{ fontFamily: MONO, fontSize: 12.5, lineHeight: 18, color: colors.text }}>{str(p().code)}</Text>
      </View>
    </Scroll>
  );
}

/** The host a link really goes to: shown beside any label so a friendly label cannot hide where a tap leads. */
const hostOf = (url: string): string => { try { return /^https:\/\//i.test(url) ? new URL(url).host : ""; } catch { return ""; } };

function LinkView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const ok = () => /^https:\/\//i.test(str(p().url));
  return (
    <View role="link" accessibilityLabel={str(p().label)} onPress={() => ok() && void openUrl(str(p().url)).catch(() => {})} focusVisibleStyle={ok() ? focusRing() : undefined} style={{ alignSelf: "flex-start", cursor: ok() ? "pointer" : "default" }}>
      <Text style={{ fontSize: 14, color: ok() ? token("link") : colors.muted, textDecorationLine: "underline", textDecorationColor: token("link-underline") }}>{`${str(p().label)}${hostOf(str(p().url)) ? ` (${hostOf(str(p().url))})` : ""}`}</Text>
    </View>
  );
}

// ---------------------------------------------------------------- data

function MetricView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const trend = () => (p().trend === "up" ? colors.up : p().trend === "down" ? colors.danger : colors.muted);
  return (
    <View style={{ gap: 2, padding: 12, borderRadius: radius.inset, backgroundColor: alpha(colors.text, 0.035), minWidth: 120 }}>
      <Text style={{ ...quiet, fontSize: 12 }}>{str(p().label)}</Text>
      <Text style={{ fontSize: 22, lineHeight: 28, fontWeight: "600", color: colors.text, fontVariant: ["tabular-nums"] }}>{str(p().value)}</Text>
      <If when={p().note}><Text style={{ fontSize: 12, lineHeight: 16, color: trend() }}>{`${p().trend === "up" ? "↑ " : p().trend === "down" ? "↓ " : ""}${str(p().note)}`}</Text></If>
    </View>
  );
}

function TableView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const cols = () => (Array.isArray(p().columns) ? p().columns : []) as unknown[];
  const rows = () => (Array.isArray(p().rows) ? p().rows : []) as unknown[][];
  const minW = () => Math.max(1, cols().length) * (touch ? 96 : 110);
  const numericCols = computed(() => {
    const rs = rows();
    return cols().map((_, i) => rs.length > 0 && rs.every((r) => r?.[i] == null || r[i] === "" || typeof r[i] === "number" || /^[-+]?[\d,.]+\s*%?$/.test(str(r[i]))));
  });
  const numeric = (i: number) => numericCols()[i] ?? false;
  const cell = (v: unknown, i: number, head = false): JSX.Element => (
    <Text style={{ flex: 1, minWidth: 0, fontSize: head ? 12 : 13.5, lineHeight: 19, fontWeight: head ? "600" : "400", color: head ? colors.muted : colors.text, textAlign: numeric(i) ? "right" : "left", fontVariant: ["tabular-nums"] }}>{str(v)}</Text>
  );
  return (
    <View style={{ gap: 6 }}>
      <Scroll horizontal style={{ borderRadius: radius.inset, borderWidth: 1, borderColor: alpha(colors.text, 0.08) }}>
        <View style={{ minWidth: minW(), flexGrow: 1 }}>
          <View style={{ flexDirection: "row", gap: 12, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: alpha(colors.text, 0.035) }}>
            <Each of={cols()} key="index">{(c, i) => cell(c(), i(), true)}</Each>
          </View>
          <Each of={rows()} key="index">
            {(r) => (
              <View style={{ flexDirection: "row", gap: 12, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 0.5, borderTopColor: alpha(colors.text, 0.08) }}>
                <Each of={cols()} key="index">{(_, i) => cell(r()?.[i()], i())}</Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
      <If when={p().caption}><Text style={{ ...quiet, fontSize: 12 }}>{str(p().caption)}</Text></If>
    </View>
  );
}

const fmt = (v: number) => (Math.abs(v) >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : `${+v.toFixed(2)}`);

function ChartView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const labels = () => (Array.isArray(p().labels) ? p().labels.map(str) : []) as string[];
  const series = () => ((Array.isArray(p().series) ? p().series : []) as Props[]).slice(0, 5).map((s) => ({ name: str(s?.name), values: (Array.isArray(s?.values) ? s.values : []).map((x: unknown) => (typeof x === "number" ? x : Number(x) || 0)) }));
  const rows = (): any[] => labels().map((l, i) => ({ label: l, ...Object.fromEntries(series().map((s, k) => [`s${k}`, s.values[i] ?? null])) }));
  const color = (k: number) => SERIES()[k % 5];
  const type = () => str(p().type);
  const axis = { labelStyle: { fontSize: 11, color: colors.faint } as TextStyle };
  const pie = () => type() === "pie" || type() === "donut";
  const legend = (): { name: string; color: string; value?: number }[] => (pie() ? labels().map((l, i) => ({ name: l, color: SERIES()[i % 5], value: series()[0]?.values[i] })) : series().length > 1 ? series().map((s, k) => ({ name: s.name, color: color(k), value: undefined })) : []);
  const plot = (): JSX.Element => {
    const t = type();
    const data = rows();
    if (t === "pie" || t === "donut")
      return (
        <Plot data={data} y="s0" colorScale={{ type: "ordinal", domain: labels(), range: SERIES() }} accessibilityLabel={str(p().title) || L("Chart", "图表")} style={{ height: 180 }}>
          <Pie value="s0" color="label" innerRadius={t === "donut" ? "58%" : 0} padAngle={0.02} cornerRadius={2} hoverLift={4} />
        </Plot>
      );
    if (t === "hbar")
      return (
        <Plot data={data} yScale={{ type: "band", domain: labels(), paddingInner: 0.3 }} accessibilityLabel={str(p().title) || L("Chart", "图表")} style={{ height: Math.max(80, data.length * 28 + 24), marginLeft: 72 }}>
          <Grid ticks={4} style={{ stroke: alpha(colors.text, 0.08) } as ViewStyle} />
          {series().map((_, k) => <Bar value={`s${k}` as any} stack={p().stacked ? "all" : null} cornerRadii={3} style={{ fill: color(k) } as ViewStyle} />)}
          <PlotAxis placement="left" {...axis} />
          <PlotAxis placement="bottom" ticks={4} format={(v) => fmt(v)} {...axis} />
        </Plot>
      );
    return (
      <Plot data={data} xScale={t === "bar" ? { type: "band", domain: labels(), paddingInner: 0.3 } : { type: "point" }} accessibilityLabel={str(p().title) || L("Chart", "图表")}
        crossLineClass="w-px" crossLineStyle={{ backgroundColor: alpha(colors.text, 0.15) }} style={{ height: 180, marginLeft: 36, marginBottom: 18 }}>
        <Grid ticks={4} style={{ stroke: alpha(colors.text, 0.08) } as ViewStyle} />
        {series().map((_, k) =>
          t === "bar" ? <Bar value={`s${k}` as any} stack={p().stacked ? "all" : null} cornerRadii={3} style={{ fill: color(k) } as ViewStyle} />
          : t === "area" ? <Area y1={`s${k}` as any} curve="linear" style={{ fill: alpha(color(k), 0.25), stroke: color(k), strokeWidth: 2 } as ViewStyle} />
          : <Line y={`s${k}` as any} curve="linear" dot={data.length <= 24} dotStyle={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color(k) }} style={{ stroke: color(k), strokeWidth: 2 } as ViewStyle} />)}
        <PlotAxis placement="left" ticks={4} format={(v) => fmt(v)} {...axis} />
        <PlotAxis placement="bottom" ticks={Math.min(8, data.length)} format={(_, i) => labels()[i] ?? ""} {...axis} />
      </Plot>
    );
  };
  return (
    <View style={{ gap: 8 }} accessibilityLabel={str(p().title)}>
      <If when={p().title}><Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.text }}>{`${str(p().title)}${p().unit ? ` (${str(p().unit)})` : ""}`}</Text></If>
      {plot()}
      <If when={legend().length}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          <Each of={legend()} key="index">
            {(l) => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: l().color }} />
                <Text style={{ fontSize: 12, color: colors.muted }}>{`${l().name}${l().value != null ? ` ${fmt(l().value!)}` : ""}`}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function Bar0(props: { value: number; tone?: string }) {
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.track, overflow: "hidden" }}>
      <View style={{ width: `${Math.max(0, Math.min(1, props.value)) * 100}%`, height: 6, borderRadius: 3, backgroundColor: props.tone && TONE[props.tone] ? TONE[props.tone]() : colors.accentFill }} />
    </View>
  );
}

function ProgressView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const max = () => (typeof p().max === "number" && p().max > 0 ? p().max : 100);
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ fontSize: 13.5, color: colors.text }}>{str(p().label)}</Text>
        <Text style={{ ...quiet, fontVariant: ["tabular-nums"] }}>{max() === 100 ? `${Math.round(Number(p().value) || 0)}%` : `${str(p().value)} / ${max()}`}</Text>
      </View>
      <Bar0 value={(Number(p().value) || 0) / max()} tone={p().tone} />
    </View>
  );
}

const STATUS_GLYPH: Record<string, [string, () => string]> = {
  done: ["✓", () => colors.up], current: ["●", () => colors.accent], blocked: ["✕", () => colors.danger], skipped: ["–", () => colors.faint], todo: ["○", () => colors.faint],
};

function ListView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const items = () => (Array.isArray(p().items) ? p().items : []) as unknown[];
  return (
    <View style={{ gap: 6 }}>
      <Each of={items()} key="index">
        {(it, i) => {
          const o = () => (typeof it() === "string" ? { title: it() as string } : ((it() ?? {}) as Props));
          const mark = () => (o().status && STATUS_GLYPH[o().status] ? STATUS_GLYPH[o().status] : null);
          return (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Text style={{ width: 18, fontSize: 14, lineHeight: 20, color: mark() ? mark()![1]() : colors.faint, textAlign: "right" }}>{mark() ? mark()![0] : p().ordered ? `${i() + 1}.` : "•"}</Text>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.text }}>{str(o().title)}</Text>
                <If when={o().detail}><Text style={quiet}>{str(o().detail)}</Text></If>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function StepsView(props: { node: Get }) {
  const items = () => (Array.isArray(propsOf(props.node).items) ? propsOf(props.node).items : []) as Props[];
  return (
    <View>
      <Each of={items()} key="index">
        {(s, i) => {
          const st = () => (s()?.status && STATUS_GLYPH[s().status] ? s().status : "todo") as string;
          const tint = () => STATUS_GLYPH[st()][1]();
          return (
            <View style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ width: 20, alignItems: "center" }}>
                <View style={{ width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: st() === "todo" || st() === "skipped" ? "transparent" : alpha(tint(), 0.14), borderWidth: st() === "todo" ? 1.5 : 0, borderColor: alpha(colors.text, 0.2) }}>
                  <Text style={{ fontSize: 11, fontWeight: "700", color: tint() }}>{st() === "todo" ? "" : STATUS_GLYPH[st()][0]}</Text>
                </View>
                <If when={i() < items().length - 1}><View style={{ flex: 1, width: 1.5, minHeight: 10, backgroundColor: alpha(colors.text, 0.1) }} /></If>
              </View>
              <View style={{ flex: 1, minWidth: 0, paddingBottom: i() < items().length - 1 ? 12 : 0 }}>
                <Text style={{ fontSize: 14, lineHeight: 20, fontWeight: st() === "current" ? "600" : "400", color: st() === "skipped" ? colors.faint : colors.text }}>{str(s()?.title)}</Text>
                <If when={s()?.detail}><Text style={quiet}>{str(s()?.detail)}</Text></If>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function TimelineView(props: { node: Get }) {
  const items = () => (Array.isArray(propsOf(props.node).items) ? propsOf(props.node).items : []) as Props[];
  return (
    <View style={{ gap: 8 }}>
      <Each of={items()} key="index">
        {(s) => (
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Text style={{ width: touch ? 64 : 84, flexShrink: 0, fontSize: 12.5, lineHeight: 20, color: colors.faint, fontVariant: ["tabular-nums"] }}>{str(s()?.time)}</Text>
            <View style={{ width: 8, alignItems: "center", paddingTop: 6 }}><View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: s()?.tone && TONE[s().tone] ? TONE[s().tone]() : alpha(colors.text, 0.3) }} /></View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ fontSize: 14, lineHeight: 20, color: colors.text }}>{str(s()?.title)}</Text>
              <If when={s()?.detail}><Text style={quiet}>{str(s()?.detail)}</Text></If>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

// ---------------------------------------------------------------- work

const RISK: Record<string, BadgeVariant> = { low: "up", medium: "warn", high: "danger" };

/** A plan the owner approves: a comment on any step, optional steps dropped, all of it sent with the approval. */
function PlanView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  const steps = () => (Array.isArray(p().steps) ? p().steps : []) as Props[];
  const notes = signal<Record<number, string>>({});
  const editing = signal<number | null>(null);
  const dropped = signal<Set<number>>(new Set());
  const interactive = () => !!p().submit;
  function submit() {
    const lines: string[] = [];
    steps().forEach((s, i) => {
      if (dropped().has(i)) lines.push(L(`- Skip step ${i + 1}: ${str(s.title)}`, `- 跳过第 ${i + 1} 步：${str(s.title)}`));
      const n = (notes()[i] ?? "").trim();
      if (n) lines.push(L(`- Step ${i + 1} (${str(s.title)}): ${n}`, `- 第 ${i + 1} 步（${str(s.title)}）：${n}`));
    });
    props.ctx.send(str(p().submit), { notes: lines, fields: false });
  }
  return (
    <View style={{ gap: 2 }}>
      <Each of={steps()} key="index">
        {(s, i) => {
          const off = () => dropped().has(i());
          return (
            <View testID={`genui-plan-step-${i()}`} style={{ flexDirection: "row", gap: 10, paddingVertical: 8, borderTopWidth: i() ? 0.5 : 0, borderTopColor: alpha(colors.text, 0.08), opacity: off() ? 0.5 : 1 }}>
              <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: alpha(colors.text, 0.06) }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted }}>{String(i() + 1)}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <Text style={{ fontSize: 14.5, lineHeight: 20, fontWeight: "500", color: colors.text, textDecorationLine: off() ? "line-through" : "none" }}>{str(s()?.title)}</Text>
                  <If when={s()?.risk}><Badge size="sm" label={L(`${s().risk} risk`, ({ low: "低风险", medium: "中风险", high: "高风险" } as Record<string, string>)[s().risk] ?? s().risk)} variant={RISK[s().risk] ?? "neutral"} /></If>
                  <If when={s()?.estimate}><Badge size="sm" label={str(s().estimate)} /></If>
                  <If when={s()?.optional}><Badge size="sm" label={L("optional", "可选")} variant="info" /></If>
                </View>
                <If when={s()?.detail}><Text style={quiet}>{str(s().detail)}</Text></If>
                <If when={Array.isArray(s()?.files) && s().files.length}>
                  <Text style={{ fontFamily: MONO, fontSize: 12, lineHeight: 17, color: colors.faint }}>{(s().files as unknown[]).map(str).join("  ")}</Text>
                </If>
                <If when={editing() === i()} else={<If when={notes()[i()]}><Text style={{ ...quiet, color: colors.info }}>{`💬 ${notes()[i()]}`}</Text></If>}>
                  <TextField testID={`genui-plan-note-${i()}`} value={notes()[i()] ?? ""} placeholder={L("Comment on this step…", "对这一步的意见…")} autoFocus
                    onChange={(v) => notes.update((n) => ({ ...n, [untracked(i)]: v }))} onSubmit={() => editing.set(null)} />
                </If>
                <If when={interactive() && !props.ctx.locked()}>
                  <View style={{ flexDirection: "row", gap: 4, marginLeft: -8 }}>
                    <If when={p().comments !== false}>
                      <Button testID={`genui-plan-comment-${i()}`} size="sm" variant="ghost" icon="chat" label={editing() === i() ? L("Done", "完成") : L("Comment", "评论")} onPress={() => editing.set(editing() === i() ? null : i())} />
                    </If>
                    <If when={s()?.optional}>
                      <Button testID={`genui-plan-skip-${i()}`} size="sm" variant="ghost" label={off() ? L("Include", "保留") : L("Skip", "跳过")}
                        onPress={() => dropped.update((d) => { const n = new Set(d); n.has(i()) ? n.delete(i()) : n.add(i()); return n; })} />
                    </If>
                  </View>
                </If>
              </View>
            </View>
          );
        }}
      </Each>
      <If when={interactive()}>
        <View style={{ flexDirection: "row", paddingTop: 8 }}>
          <Button testID="genui-plan-submit" label={str(p().submit)} variant="primary" disabled={props.ctx.locked()} onPress={submit} />
        </View>
      </If>
    </View>
  );
}

function CompareView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  const options = () => (Array.isArray(p().options) ? p().options : []) as Props[];
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, alignItems: "stretch" }}>
      <Each of={options()} key="index">
        {(o, i) => (
          <View testID={`genui-option-${i()}`} style={{ flexGrow: 1, flexBasis: touch ? 220 : 200, minWidth: 0, gap: 8, padding: 12, borderRadius: radius.inset,
            borderWidth: o()?.recommended ? 1.5 : 1, borderColor: o()?.recommended ? alpha(colors.accent, 0.6) : alpha(colors.text, 0.1), backgroundColor: o()?.recommended ? alpha(colors.accent, 0.04) : "transparent" }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <Text style={{ fontSize: 14.5, fontWeight: "600", color: colors.text }}>{str(o()?.title)}</Text>
              <If when={o()?.recommended}><Badge size="sm" label={L("Recommended", "推荐")} variant="accent" /></If>
            </View>
            <If when={o()?.summary}><Text style={quiet}>{str(o().summary)}</Text></If>
            <Each of={(Array.isArray(o()?.pros) ? o().pros : []) as unknown[]} key="index">
              {(x) => <Text style={{ fontSize: 13.5, lineHeight: 19, color: colors.text }}><Text style={{ color: colors.up }}>{"+ "}</Text>{str(x())}</Text>}
            </Each>
            <Each of={(Array.isArray(o()?.cons) ? o().cons : []) as unknown[]} key="index">
              {(x) => <Text style={{ fontSize: 13.5, lineHeight: 19, color: colors.text }}><Text style={{ color: colors.danger }}>{"− "}</Text>{str(x())}</Text>}
            </Each>
            <If when={o()?.cost || o()?.risk}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <If when={o()?.cost}><Badge size="sm" label={str(o().cost)} /></If>
                <If when={o()?.risk}><Badge size="sm" label={L(`${o().risk} risk`, ({ low: "低风险", medium: "中风险", high: "高风险" } as Record<string, string>)[o().risk] ?? o().risk)} variant={RISK[o().risk] ?? "neutral"} /></If>
              </View>
            </If>
            <If when={p().choose}>
              <View style={{ flex: 1, justifyContent: "flex-end", alignItems: "flex-start", paddingTop: 2 }}>
                <Button testID={`genui-choose-${i()}`} size="sm" label={`${str(p().choose)} ${str(o()?.title)}`} variant={o()?.recommended ? "primary" : "secondary"} disabled={props.ctx.locked()}
                  onPress={() => props.ctx.send(`${str(p().choose)} ${str(o()?.title)}`, { fields: false })} />
              </View>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

// ---------------------------------------------------------------- inputs

function FormView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  const name = str(untracked(p).name) || "form";
  const ctx: Ctx = { ...props.ctx, form: name };
  return (
    <View style={{ gap: 12 }}>
      <Children items={() => p().children} ctx={ctx} />
      <View style={{ flexDirection: "row" }}>
        <Button testID={`genui-submit-${name}`} label={str(p().submit) || L("Submit", "提交")} variant="primary" disabled={props.ctx.locked()} onPress={() => props.ctx.send(str(p().submit) || L("Submit", "提交"), { form: name })} />
      </View>
    </View>
  );
}

/** The rules a field checks before its form sends (OpenUI's validation rules), as the first problem in words. */
function problemOf(label: string, value: unknown, rules: Props | undefined): string | null {
  if (!rules) return null;
  const s = Array.isArray(value) ? value.join(",") : value == null ? "" : String(value);
  const empty = !s.trim() && value !== true;
  if (rules.required && (empty || value === false)) return L(`${label} is required.`, `请填写「${label}」。`);
  if (empty) return null;
  if (rules.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return L(`${label} must be an email address.`, `「${label}」需要是邮箱地址。`);
  if (rules.url && !/^[a-z][\w+.-]*:\/\/[^\s/]+/i.test(s)) return L(`${label} must be a URL.`, `「${label}」需要是网址。`);
  if (rules.numeric && Number.isNaN(parseFloat(s))) return L(`${label} must be a number.`, `「${label}」需要是数字。`);
  if (typeof rules.minLength === "number" && s.length < rules.minLength) return L(`${label} needs at least ${rules.minLength} characters.`, `「${label}」至少 ${rules.minLength} 个字。`);
  if (typeof rules.maxLength === "number" && s.length > rules.maxLength) return L(`${label} takes at most ${rules.maxLength} characters.`, `「${label}」最多 ${rules.maxLength} 个字。`);
  if (typeof rules.min === "number" && parseFloat(s) < rules.min) return L(`${label} must be at least ${rules.min}.`, `「${label}」不能小于 ${rules.min}。`);
  if (typeof rules.max === "number" && parseFloat(s) > rules.max) return L(`${label} must be at most ${rules.max}.`, `「${label}」不能大于 ${rules.max}。`);
  if (typeof rules.pattern === "string" && rules.pattern.length <= 200) { try { if (!new RegExp(rules.pattern).test(s)) return L(`${label} is not in the expected form.`, `「${label}」格式不对。`); } catch {} }
  return null;
}

/**
 * A field's value through lang-core's state rules: a bound `$variable` lives in the card's state (other parts recompute
 * from it), anything else is the form's own field. It registers with the card so a press sends it with its label.
 */
function useField(node: Get, ctx: Ctx, type: string) {
  const p = () => propsOf(node);
  const rawName = str(untracked(p).name);
  const name = rawName || type.toLowerCase();
  const field = () => {
    const v = ctx.view();
    return resolveStateField<unknown>(name, p().value, v.store, v.evaluationContext, (n) => v.getFieldValue(ctx.form, n), (n, val) => v.setFieldValue(ctx.form, type, n, val));
  };
  const shown = signal(false);
  const seq = rawName ? 0 : (ctx.seq = (ctx.seq ?? 0) + 1);
  const key = `${ctx.form ?? ""}/${rawName ? name : `${name}@${seq}`}`;
  ctx.fields.set(key, {
    get label() { return str(untracked(p).label) || name; },
    form: ctx.form,
    get: () => untracked(field).value,
    check: () => problemOf(str(untracked(p).label) || name, untracked(field).value, untracked(p).rules),
    touch: () => shown.set(true),
  });
  cleanup(() => ctx.fields.delete(key));
  const error = () => (shown() ? problemOf(str(p().label) || name, field().value, p().rules) : null);
  return { p, field, error, name };
}

function FieldFrame(props: { label?: string; error?: string | null; children: JSX.Element }) {
  return (
    <View style={{ gap: 6 }}>
      <If when={props.label}><Text style={label()}>{props.label}</Text></If>
      {props.children}
      <If when={props.error}><Text style={{ fontSize: 12, color: colors.danger }}>{props.error}</Text></If>
    </View>
  );
}

function TextInputView(props: { node: Get; ctx: Ctx; multiline: boolean }) {
  const f = useField(props.node, props.ctx, props.multiline ? "TextArea" : "Input");
  const value = () => str(f.field().value ?? "");
  return (
    <FieldFrame label={str(f.p().label)} error={f.error()}>
      {props.multiline
        ? <BaseInput testID={`genui-field-${f.name}`} multiline value={value()} placeholder={str(f.p().placeholder)} accessibilityLabel={str(f.p().label)} readonly={props.ctx.frozen()}
            onChange={({ value: v }) => f.field().setValue(v)}
            style={{ minHeight: 76, maxHeight: 220, paddingHorizontal: space.lg, paddingVertical: 8, borderRadius: corner.field, borderWidth: 1, borderColor: colors.fieldBorder, backgroundColor: colors.field, color: colors.text, fontSize: 14, lineHeight: 20 }} />
        : <TextField testID={`genui-field-${f.name}`} value={value()} placeholder={str(f.p().placeholder)} accessibilityLabel={str(f.p().label)} readonly={props.ctx.frozen()} onChange={(v) => f.field().setValue(v)} />}
    </FieldFrame>
  );
}

function SelectView(props: { node: Get; ctx: Ctx }) {
  const f = useField(props.node, props.ctx, "Select");
  const options = () => (Array.isArray(f.p().options) ? f.p().options : []) as unknown[];
  return (
    <FieldFrame label={str(f.p().label)} error={f.error()}>
      <If when={options().length > 6} else={<Chips options={options()} value={() => f.field().value} onPick={(v) => f.field().setValue(v)} multi={false} locked={props.ctx.frozen} name={f.name} />}>
        <Select testID={`genui-field-${f.name}`} items={options().map((o) => ({ value: optValue(o), title: optLabel(o) }))} value={str(f.field().value) || null} placeholder={L("Choose…", "请选择…")}
          accessibilityLabel={str(f.p().label)} disabled={props.ctx.frozen()} onChange={({ value }) => f.field().setValue(value ?? "")}
          style={{ minHeight: size.field, borderRadius: corner.field, borderWidth: 1, borderColor: colors.fieldBorder, backgroundColor: colors.field, paddingHorizontal: space.lg }} />
      </If>
    </FieldFrame>
  );
}

/** Options shown at once: chips, or cards with their details. */
function Chips(props: { options: unknown[]; value: () => unknown; onPick: (v: unknown) => void; multi: boolean; locked: () => boolean; name: string }) {
  const chosen = (v: string) => { const cur = props.value(); return Array.isArray(cur) ? cur.map(str).includes(v) : str(cur) === v; };
  const pick = (v: string) => {
    if (props.locked()) return;
    if (!props.multi) return props.onPick(v);
    const cur = props.value();
    const list = Array.isArray(cur) ? cur.map(str) : cur ? [str(cur)] : [];
    props.onPick(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  };
  const detailed = () => props.options.some((o) => typeof o === "object" && (o as Props)?.detail);
  return (
    <View role={props.multi ? "group" : "radiogroup"} style={{ flexDirection: detailed() ? "column" : "row", flexWrap: "wrap", gap: 8 }}>
      <Each of={props.options} key="index">
        {(o) => {
          const v = () => optValue(o());
          const on = () => chosen(v());
          return (
            <View role={props.multi ? "checkbox" : "radio"} testID={`genui-opt-${props.name}-${v()}`} accessibilityLabel={optLabel(o())} accessibilityState={{ checked: on(), disabled: props.locked() }}
              onPress={() => pick(v())} hoverStyle={{ borderColor: alpha(colors.text, 0.3) }} focusVisibleStyle={props.locked() ? undefined : focusRing()}
              style={{ cursor: props.locked() ? "default" : "pointer", flexDirection: "row", alignItems: "center", gap: 8, minHeight: detailed() ? 44 : size.controlSm + 4, paddingHorizontal: 12, paddingVertical: detailed() ? 10 : 4,
                borderRadius: detailed() ? radius.inset : corner.field, borderWidth: 1, borderColor: on() ? alpha(colors.info, 0.55) : alpha(colors.text, 0.14), backgroundColor: on() ? alpha(colors.info, 0.08) : "transparent" }}>
              <If when={props.multi || detailed()}>
                <View style={{ width: 16, height: 16, borderRadius: props.multi ? 4 : 8, borderWidth: 1.5, borderColor: on() ? colors.info : alpha(colors.text, 0.3), backgroundColor: on() ? colors.info : "transparent", alignItems: "center", justifyContent: "center" }}>
                  <If when={on()}><Icon name="check" size={11} tint={colors.onAccent} weight={3} /></If>
                </View>
              </If>
              <View style={{ flexShrink: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 13.5, lineHeight: 19, fontWeight: on() ? "600" : "400", color: colors.text }}>{optLabel(o())}</Text>
                <If when={typeof o() === "object" && (o() as Props)?.detail}><Text style={{ ...quiet, fontSize: 12.5 }}>{str((o() as Props).detail)}</Text></If>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function ChoiceView(props: { node: Get; ctx: Ctx }) {
  const f = useField(props.node, props.ctx, "Choice");
  return (
    <FieldFrame label={f.p().label ? str(f.p().label) : undefined} error={f.error()}>
      <Chips options={(Array.isArray(f.p().options) ? f.p().options : []) as unknown[]} value={() => f.field().value} onPick={(v) => f.field().setValue(v)} multi={!!f.p().multi} locked={props.ctx.frozen} name={f.name} />
    </FieldFrame>
  );
}

function CheckboxView(props: { node: Get; ctx: Ctx }) {
  const f = useField(props.node, props.ctx, "Checkbox");
  const on = () => f.field().value === true || f.field().value === "true";
  return (
    <FieldFrame error={f.error()}>
      <View role="checkbox" testID={`genui-field-${f.name}`} accessibilityLabel={str(f.p().label)} accessibilityState={{ checked: on() }} onPress={() => !props.ctx.frozen() && f.field().setValue(!on())}
        focusVisibleStyle={props.ctx.frozen() ? undefined : focusRing()}
        style={{ cursor: "pointer", flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", minHeight: touch ? 36 : 24 }}>
        <View style={{ width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, borderColor: on() ? colors.info : alpha(colors.text, 0.3), backgroundColor: on() ? colors.info : "transparent", alignItems: "center", justifyContent: "center" }}>
          <If when={on()}><Icon name="check" size={12} tint={colors.onAccent} weight={3} /></If>
        </View>
        <Text style={{ fontSize: 14, color: colors.text }}>{str(f.p().label)}</Text>
      </View>
    </FieldFrame>
  );
}

function SliderView(props: { node: Get; ctx: Ctx }) {
  const f = useField(props.node, props.ctx, "Slider");
  const min = () => (typeof f.p().min === "number" ? f.p().min : 0);
  const max = () => (typeof f.p().max === "number" ? f.p().max : 100);
  const value = () => { const v = Number(f.field().value); return Number.isFinite(v) ? v : min(); };
  return (
    <FieldFrame label={str(f.p().label)} error={f.error()}>
      <Slider testID={`genui-field-${f.name}`} {...sliderLook({ value: true })} rangeStyle={sliderFill(0, 1)} accessibilityLabel={str(f.p().label)}
        min={min()} max={max()} step={typeof f.p().step === "number" ? f.p().step : 1} value={value()} disabled={props.ctx.frozen()}
        onChange={({ value: v }) => f.field().setValue(Array.isArray(v) ? v[0] : v)}>
        <Text class={sliderValueClass} style={sliderValueStyle()}>{fmt(value())}</Text>
      </Slider>
    </FieldFrame>
  );
}

// ---------------------------------------------------------------- actions

const VARIANT: Record<string, ButtonVariant> = { primary: "primary", secondary: "secondary", danger: "danger", ghost: "ghost" };

function ButtonView(props: { node: Get; ctx: Ctx }) {
  const p = () => propsOf(props.node);
  // a button that only sets state (tabs, a calculator) works even on a card that sends nothing
  const sends = () => { const steps = (p().action as Props | undefined)?.steps as Props[] | undefined; return !steps || steps.some((s) => s?.type === "continue_conversation"); };
  // What a press does must be readable on the button: the text it sends (when it is not the label itself) and the host it opens.
  const steps = () => (((p().action as Props | undefined)?.steps as Props[] | undefined) ?? []);
  const said = () => steps().filter((s) => s?.type === "continue_conversation").map((s) => str(s.message)).filter((m) => m && m !== str(p().label)).join(" / ");
  const opens = () => steps().filter((s) => s?.type === "open_url").map((s) => hostOf(str(s.url)) || "?").join(", ");
  return (
    <View style={{ alignSelf: "flex-start", gap: 2 }}>
      <Button testID={`genui-button-${str(p().label)}`} label={str(p().label)} variant={VARIANT[p().variant] ?? "secondary"} disabled={sends() && props.ctx.locked()}
        onPress={() => void props.ctx.view().triggerAction(str(p().label), props.ctx.form, p().action as any)} />
      <If when={said()}><Text testID="genui-button-says" style={{ fontSize: 12, lineHeight: 16, color: colors.muted }}>{`${L("Sends: ", "发送：")}${said()}`}</Text></If>
      <If when={opens()}><Text testID="genui-button-opens" style={{ fontSize: 12, lineHeight: 16, color: colors.muted }}>{`${L("Opens: ", "打开：")}${opens()}`}</Text></If>
    </View>
  );
}

function FollowUpsView(props: { node: Get; ctx: Ctx }) {
  const items = () => (Array.isArray(propsOf(props.node).items) ? propsOf(props.node).items : []).map(str).filter(Boolean) as string[];
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Each of={items()} key="index">
        {(t) => (
          <View role="button" testID={`genui-followup-${t()}`} accessibilityLabel={t()} accessibilityState={{ disabled: props.ctx.locked() }} onPress={() => !props.ctx.locked() && props.ctx.send(t(), { fields: false })}
            hoverStyle={{ backgroundColor: alpha(colors.text, 0.08) }}
            focusVisibleStyle={props.ctx.locked() ? undefined : focusRing()}
            style={{ cursor: props.ctx.locked() ? "default" : "pointer", opacity: props.ctx.locked() ? 0.5 : 1, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 14, backgroundColor: alpha(colors.text, 0.05) }}>
            <Icon name="reply" size={12} tint={colors.muted} />
            <Text style={{ fontSize: 13, color: colors.text }}>{t()}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
