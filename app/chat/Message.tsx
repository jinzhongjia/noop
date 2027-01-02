import { cleanup, Clipboard, computed, createAnimatedValue, effect, Image, platform, reduceMotion, signal, Text, token, untracked, View, windowSize } from "nsh";
import type { Signal, ViewStyle } from "nsh";
import { alpha, Badge, Button, cardFill, colors, font, glass, Icon, IconButton, leading, radius, size, touch } from "../ui";
import { windowMaterial } from "../ui/chrome";
import { L } from "../i18n";
import { avatarOf } from "../avatars";
import { answerOf, choicesOf, choiceLabel, isAsk, isHub, recommended, TAGS, timeOf, withdrawalOf, type HubEvent, type TaskInfo } from "../hub";
import { displayName } from "../identity";
import { hasUi } from "../genui";
import { MediaRow } from "../media/Attachments";
import { linkRepoRefs, Rich, answersOf, firstLine, type RichEnv, type UiHost } from "../markdown/Rich";
import type { Docs } from "../docs/DocReader";
import { SecurityCard, isSecurity } from "./SecurityCard";
import { STATE_OF, taskOf } from "../tasks/task-meta";
import type { Hub } from "../net/hub-client";
import { PrRows, type PrRowsHost } from "../prs/PrRows";

/** Messages the hub just confirmed: a quiet check beside their timestamp fades away. */
export function createSentChecks() {
  const justSent = signal<Set<string>>(new Set());
  function markSent(id: string | undefined) {
    if (!id) return;
    justSent.update((s) => new Set(s).add(id));
    setTimeout(() => justSent.update((s) => { const n = new Set(s); n.delete(id); return n; }), SENT_CHECK_MS);
  }
  return { justSent, markSent };
}

const SENT_CHECK_MS = 1600;
const MONO = "monospace";
/** Delivery feedback shares the timestamp’s visual weight, without a badge or bounce. */
export function SentCheck() {
  const still = reduceMotion();
  const fade = createAnimatedValue(still ? 1 : 0);
  if (!still) fade.timing(1, { duration: 150, easing: "easeOut" });
  const t = setTimeout(() => fade.timing(0, { duration: still ? 0 : 300, easing: "easeOut" }), SENT_CHECK_MS - 320);
  cleanup(() => clearTimeout(t));
  return (
    <View
      testID="sent-check"
      accessibilityLabel={L("Sent", "已发送")}
      style={{ width: 14, height: 16, alignItems: "center", justifyContent: "center", opacity: fade }}
    >
      <Icon name="check" size={14} weight={2.2} tint={colors.muted} />
    </View>
  );
}

/**
 * A notice floating over the timeline (回到底部, 已发送, the connection notices): Liquid Glass where it is drawn, a light
 * fill over it; Linux and Android before 12 draw no backdrop, so it stays opaque there or the messages show through.
 */
export const noticeGlass = (cornerRadius: number): ViewStyle => ({
  ...glass(colors.surface, cornerRadius),
  backgroundColor: platform.os === "linux" || (platform.os === "android" && Number(platform.version) < 31) ? colors.surface : alpha(colors.surface, 0.25),
  borderWidth: platform.os === "ios" || platform.os === "macos" ? 0 : 1,
  boxShadow: "0 4px 16px rgba(0,0,0,0.08)",
});

export type SendState = "sent" | "failed";
/** How long the floating status stays once the message is sent (or failed), fade-out included. */
export const SEND_STATUS_MS = 1600;
/**
 * Above the composer while the reader is up in the history: 已发送 as soon as the message joins the timeline below (or
 * 发送失败 when it could not be delivered), then fades away. Glass like the back-to-bottom pill; it rises in, and the check pops in.
 */
export function SendStatusPill(props: { state: SendState }) {
  const still = reduceMotion();
  const show = createAnimatedValue(still ? 1 : 0);
  const rise = createAnimatedValue(still ? 0 : 8);
  if (!still) {
    show.timing(1, { duration: 180, easing: "easeOut" });
    rise.timing(0, { duration: 220, easing: "easeOut" });
  }
  const pop = createAnimatedValue(0);
  let fadeTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(fadeTimer));
  effect(() => {
    const st = props.state;
    untracked(() => {
      if (st === "failed") show.timing(1, { duration: 0 }); // it may have begun to fade as 已发送
      if (st === "sent") pop.timing(1, { duration: still ? 0 : 200, easing: "easeOut" });
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => show.timing(0, { duration: still ? 0 : 260, easing: "easeIn" }), SEND_STATUS_MS - 300);
    });
  });
  const tint = () => (props.state === "failed" ? colors.danger : colors.text);
  return (
    <View
      testID="send-status"
      accessibilityLabel={props.state === "sent" ? L("Sent", "已发送") : L("Failed to send", "发送失败")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: 32,
        paddingHorizontal: 14,
        ...noticeGlass(16),
        opacity: show,
        transform: [{ translateY: rise }],
      }}
    >
      <If when={props.state === "sent"}>
        <View style={{ opacity: pop, transform: [{ scale: pop }] }}><Icon name="check" size={14} weight={2.2} tint={colors.text} /></View>
      </If>
      <If when={props.state === "failed"}><Icon name="close" size={14} tint={colors.danger} /></If>
      <Text style={{ fontSize: 13, fontWeight: "500", color: tint() }}>
        {props.state === "sent" ? L("Sent", "已发送") : L("Failed to send", "发送失败")}
      </Text>
    </View>
  );
}

/** Each agent's own color and mark, the same everywhere it appears (stable by its id). */
const MARKS = ["★", "◆", "▲", "●", "✦", "☾", "✿", "♪"];
/** From this window width on, the app lays out for a desktop or tablet rather than a phone. */
export const WIDE = 860;
/**
 * A touch screen roomy both ways (iOS's regular width and height: iPhone Duo's inner display, an iPad mini upright)
 * gets the sidebar beside the chat too, as Apple asks; a phone, or iPhone Duo's outer display, stays a phone.
 */
const ROOMY = 640;
/** Whether the window lays out wide (the sidebar beside the pages) rather than as a phone. */
export const isWide = () => {
  const { width, height } = windowSize();
  return width >= WIDE || (touch && width >= ROOMY && height >= ROOMY);
};

/** The room the PR page needs for its list (336) beside a detail that still reads; under it, one at a time (an iPad upright). */
export const PRS_BOTH = 336 + 320;

export function persona(from: string): { tint: string; mark: string } {
  const id = from.split("@")[0].toLowerCase();
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { tint: token(`agent-${(h % 8) + 1}` as "agent-1"), mark: MARKS[(h >>> 3) % MARKS.length] };
}

export function Avatar(props: { from: string; small?: boolean; testID?: string }) {
  // The hub speaks as 顺风耳 (avatars.ts); the grey dot only if a hub sender ever has no avatar.
  const hubbed = isHub(props.from) && avatarOf(props.from) === null;
  const p = persona(props.from);
  const box = props.small ? 22 : 36;
  return (
    <View
      testID={props.testID}
      accessibilityLabel={displayName(props.from)}
      style={{
        width: box,
        height: box,
        borderRadius: box / 2,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hubbed ? colors.raised : alpha(p.tint, 0.16),
      }}
    >
      <If when={hubbed} else={
        <If when={avatarOf(props.from) !== null} else={<>
          <Text style={{ fontSize: props.small ? 12 : 16, fontWeight: "700", color: p.tint }}>{displayName(props.from).slice(0, 1).toUpperCase()}</Text>
          <If when={!props.small}>
            <View style={{ position: "absolute", right: -3, bottom: -3, width: 17, height: 17, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.background }}>
              <Text style={{ fontSize: 10, lineHeight: 12, color: p.tint }}>{p.mark}</Text>
            </View>
          </If>
        </>}>
          <Image src={avatarOf(props.from) ?? ""} style={{ width: box, height: box, borderRadius: box / 2 }} />
        </If>
      }>
        <View style={{ width: props.small ? 8 : 12, height: props.small ? 8 : 12, borderRadius: 6, backgroundColor: colors.muted }} />
      </If>
    </View>
  );
}

/** The label of an option button: the option's own text when the hub gives one ("B: 升级"). */
export function optionText(e: HubEvent, c: string): string {
  if (c === "all" || c === "none") return choiceLabel(c);
  const full = (e.options ?? []).find((o) => new RegExp(`^\\s*${c}\\s*([:：.、)]|\\s)`).test(o));
  // a button can't hold a link: a GitHub PR / issue URL reads as "nsh#747"
  return full ? shortGitHubRefs(full.trim()) : choiceLabel(c);
}

/** Plain text that can't hold a link (buttons, notifications): a GitHub PR / issue URL reads as "nsh#747". */
export function shortGitHubRefs(text: string): string {
  return text.replace(/https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/(?:pull|issues)\/(\d+)\/?/g, "$1#$2");
}

type Proposal = { n: string; title: string; agent: string; note: string };
/** The items of an approval batch, from either message format ("1. [agent] title (source)" or "1. 标题（agent）"). */
export function proposalsOf(text: string): Proposal[] {
  const out: Proposal[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\\\s*$/, "").replace(/\*\*/g, "").trim();
    const m = line.match(/^(\d+)[.、]\s*(.+)$/);
    if (!m) continue;
    let rest = m[2], agent = "", note = "";
    const a = rest.match(/^\[([\w-]+)\]\s*/);
    if (a) { agent = a[1]; rest = rest.slice(a[0].length); }
    const src = rest.match(/\s*[(（]((?:routine|followup|approved)[^)）]*)[)）]\s*$/);
    if (src) {
      rest = rest.slice(0, src.index);
      const [kind, ref] = src[1].split(":");
      note = kind === "routine" ? L("Routines", "例行任务") : kind === "followup" && ref ? L(`Follow-up to ${ref}`, `接着 ${ref}`) : "";
    }
    const who = rest.match(/\s*[(（]([\w-]+)[)）]\s*$/);
    if (!agent && who) { agent = who[1]; rest = rest.slice(0, who.index); }
    rest = rest.replace(/\s*·\s*\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}\s*$/, "").trim();
    out.push({ n: m[1], title: rest, agent, note });
  }
  return out;
}

/** The checklist items of a card: an approval batch from its text, a next-steps menu from its options. */
export function menuItems(e: HubEvent): Proposal[] {
  return proposalsOf(e.kind === "menu" ? (e.options ?? []).join("\n") : e.text);
}

/** An approval batch as a checklist: tick what may start, then approve. */
export function ProposalList(props: { event: HubEvent; selection: Map<string, Signal<Set<string>>>; done: boolean; onAnswer: (ref: string, choice: string) => void; onReply: (ref: string) => void }) {
  const e = props.event;
  // a next-steps menu is the same checklist: several items may start at once (D-0215 was answered by typing "1,2")
  const menu = e.kind === "menu";
  const items = menuItems(e);
  const existing = props.selection.get(e.id);
  const selection = existing ?? signal<Set<string>>(new Set());
  if (!existing) props.selection.set(e.id, selection);
  const toggle = (n: string) => selection.update((s) => { const x = new Set(s); x.has(n) ? x.delete(n) : x.add(n); return x; });
  const answer = (c: string) => props.onAnswer(e.ref!, c);
  return (
    <>
      <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 6 }}>
        <Text style={{ fontSize: size.small, color: colors.muted }}>{menu ? L(`Next steps: check the ones to do (${items.length} options)`, `下一步做哪些？勾选要做的（共 ${items.length} 项）`) : L(`The team wants to do ${items.length} things. Check the ones to start:`, `团队想做这 ${items.length} 件事，勾选同意开始的：`)}</Text>
      </View>
      <View style={{ paddingHorizontal: 8, paddingBottom: 8 }}>
        <Each of={items}>
          {(it) => {
            const on = () => selection().has(it().n);
            return (
              <View
                role="checkbox"
                accessibilityState={{ checked: on() }}
                accessibilityLabel={it().title}
                testID={`proposal-${e.ref}-${it().n}`}
                onPress={props.done ? undefined : () => toggle(it().n)}
                hoverStyle={props.done ? undefined : { backgroundColor: alpha(colors.text, 0.04) }}
                style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 8, paddingVertical: 8, borderRadius: 8, cursor: props.done ? "default" : "pointer", opacity: props.done ? 0.5 : 1 }}
              >
                <View style={{ marginTop: 1, width: 16, height: 16, borderRadius: 4, borderWidth: on() ? 0 : 1.5, borderColor: colors.fieldBorder, backgroundColor: on() ? colors.accentFill : "transparent", alignItems: "center", justifyContent: "center" }}>
                  <If when={on()}><Icon name="check" size={12} tint={colors.onAccent} /></If>
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ numberOfLines: 2, fontSize: font.sm, lineHeight: leading.sm, color: colors.text, cursor: props.done ? "default" : "pointer" }}>{it().title}</Text>
                  <Text style={{ fontSize: size.tiny, color: colors.faint, cursor: props.done ? "default" : "pointer" }}>{[it().agent && displayName(it().agent), it().note].filter(Boolean).join(" · ")}</Text>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
      <If when={!props.done}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingTop: 2, paddingBottom: 16 }}>
          <Button testID={`approve-${e.ref}`} label={selection().size ? L(`Approve selected (${selection().size})`, `批准所选（${selection().size}）`) : L("Approve selected", "批准所选")} variant="primary" disabled={!selection().size}
            onPress={() => answer([...selection()].sort((a, b) => +a - +b).join(","))} />
          <Button testID={`opt-${e.ref}-all`} label={L("Approve all", "全部批准")} variant="secondary" onPress={() => answer(menu ? "全部" : "all")} />
          <Button testID={`opt-${e.ref}-none`} label={L("None", "都不要")} variant="ghost" onPress={() => answer(menu ? "都不要" : "none")} />
          <View style={{ flex: 1 }} />
          <Button testID={`other-${e.ref}`} label={L("Other instructions…", "其他指示…")} variant="outline" onPress={() => props.onReply(e.ref!)} />
        </View>
      </If>
    </>
  );
}

/** An answer to a card, as plain words: "P-0002 6,7,8" → "批准 6、7、8". */
/** The answer that sets a question aside (the hub's decisions.IGNORE). */
export const IGNORE = "忽略";

export function answerText(t: string): string {
  const [, ref, rest] = t.match(/^([DLP]-[A-Z]?\d{4}) (.+)$/) ?? [, "", t];
  const a = rest.trim();
  if (ref.startsWith("P-") || /^\d+(\s*[,，]\s*\d+)+$/.test(a)) {
    if (/^(all|全部)$/i.test(a)) return L("Approve all", "全部批准");
    if (/^(none|都不要)$/i.test(a)) return L("None", "都不要");
    if (/^\d+(\s*[,，]\s*\d+)*$/.test(a)) { const items = a.split(/\s*[,，]\s*/); return L(`Approve ${items.join(", ")}`, `批准 ${items.join("、")}`); }
  }
  return a === IGNORE ? L("Ignored", "忽略") : L(`Chose ${a}`, `选 ${a}`);
}

/** The first line of a card's text, as plain words: what an answer replies to. */
export function askLine(text: string): string {
  return (text.split("\n").find((l) => l.trim()) ?? "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`_]/g, "").replace(/\\$/, "").trim();
}

/** A message's quick actions under it (like ChatGPT's): copy its text, reply to what it is about. Shown on hover
 * on a desktop, always on a phone (no hover there). */
export function MsgActions(props: { text: string; show: () => boolean; onReply?: () => void; align?: "flex-start" | "flex-end"; id: string; unread?: () => boolean; onToggleRead?: () => void }) {
  const copied = signal(false);
  let t: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(t));
  const copy = () => {
    void Clipboard.writeText(props.text.trim()).then(() => {
      copied.set(true);
      clearTimeout(t);
      t = setTimeout(() => copied.set(false), 1500);
    }, () => {});
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", alignSelf: props.align ?? "flex-start", gap: 6, height: touch ? 36 : 24, marginLeft: props.align === "flex-end" ? 0 : -4, opacity: props.show() || copied() ? 1 : 0, transitionProperty: "opacity", transitionDuration: 120 }}>
      <If when={props.onToggleRead}>
        <Button
          testID={`toggle-read-${props.id}`}
          size="sm"
          variant="ghost"
          accessibilityLabel={props.unread?.() ? L("Mark as read", "标为已读") : L("Mark as unread", "标为未读")}
          label={props.unread?.() ? L("Mark read", "标为已读") : L("Mark unread", "标为未读")}
          onPress={() => props.onToggleRead?.()}
        />
      </If>
      <IconButton testID={`copy-${props.id}`} icon={copied() ? "check" : "copy"} label={copied() ? L("Copied", "已复制") : L("Copy", "复制")} size="sm" tooltip={false} onPress={copy} />
      <If when={props.onReply}>
        <IconButton testID={`reply-${props.id}`} icon="reply" label={L("Reply", "回复")} size="sm" tooltip={false} onPress={() => props.onReply?.()} />
      </If>
    </View>
  );
}

export function Message(props: {
  hub: Hub;
  env: RichEnv;
  docs: Docs;
  event: HubEvent;
  answered: () => Set<string>;
  /** Where a card's answer or withdrawal is looked up; the live feed by default (a task's page adds its older messages). */
  events?: () => HubEvent[];
  /** The pending ask the keyboard acts on. */
  target: () => string | null;
  onAnswer: (ref: string, choice: string) => void;
  onReply: (ref: string, note?: string) => void;
  selection?: Map<string, Signal<Set<string>>>;
  /** Unread on this device; the dot by the name and the action under the message. */
  unread?: () => boolean;
  onToggleRead?: () => void;
  /** In the main chat: a message about a task carries a light line naming the task and its state, pressed to open it. */
  taskRef?: boolean;
  /** Sends the owner's reply from one of the message's cards (docs/genui.md); without it its cards send nothing. */
  onCardReply?: (text: string, event: HubEvent) => Promise<unknown> | unknown;
  /** Memoized per-ref context and task lookup computed once by the chat view. */
  aboutContexts?: () => Map<string, string>;
  tasksById?: () => Map<string, TaskInfo>;
  /** Pull request rows the app draws under a reply that names them. */
  prHost?: PrRowsHost;
}) {
  const e = props.event;
  const ask = isAsk(e);
  // a decision card shows an agent's openui material (tables, charts) read-only, hub-relayed or not: only its native option buttons answer it.
  // Any other hub message (the chat brain replies as "system") may send: a click goes back as a [ui:] reply, which never answers a decision.
  const ui: UiHost | undefined = hasUi(e.text) ? {
    id: e.id,
    send: props.onCardReply && !ask ? (t) => props.onCardReply!(t, e) : undefined,
    answers: () => answersOf(props.events?.() ?? props.hub.events()),
  } : undefined;
  const selection = props.selection ?? new Map<string, Signal<Set<string>>>();
  // an agent's message about a task can be replied to: the reply goes to that task
  const replyable = !ask && !isHub(e.from) && !!e.ref && /^T-\d{4,}$/.test(e.ref);
  const over = signal(false);
  const tag = () => TAGS()[e.kind];
  // what the message is about, for its bare "#746": the card's options, the task's title, the thread it belongs to
  const about = () => {
    if (!e.ref) return (e.options ?? []).join("\n");
    const shared = props.aboutContexts?.().get(e.ref) ?? props.hub.events().filter((x) => x.ref === e.ref && x.id !== e.id).map((x) => x.text).join("\n");
    return [...(e.options ?? []), shared].filter(Boolean).join("\n");
  };
  const prIds = computed(() => (ask || isHub(e.from) ? [] : linkedPrRefs(e.text, about)));
  const body = (
    <View selectable style={{ gap: 10 }}>
      <Rich env={props.env} text={ask ? e.text.replace(/\n*^(?:建议：|Recommended: ).*$/m, "").trimEnd() : e.text} muted={e.kind === "system" && isHub(e.from)} context={about()} ui={ui} />
      <If when={e.attachments?.length}>
        <MediaRow hub={props.hub} paths={e.attachments ?? []} gap={10} docs={props.docs} />
      </If>
    </View>
  );
  const done = () => !!e.ref && props.answered().has(e.ref);
  const picked = () => (e.ref && done() ? answerOf(props.events?.() ?? props.hub.events(), e.ref) : null);
  const withdrawn = () => (ask && done() ? withdrawalOf(props.events?.() ?? props.hub.events(), e.ref!) : undefined);
  const rec = recommended(e);
  // a phone has no width to spare: the avatar sits in the name's row, and the message takes the whole column
  const wide = isWide;
  if (isHub(e.from) && !ask && e.kind === "system" && !e.attachments?.length)
    // top-aligned on one shared line height: baseline alignment drifts once the text carries an inline chip
    return (
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 4, paddingLeft: wide() ? 50 : 0 }}>
        <Text style={{ fontSize: 12, lineHeight: 19, paddingTop: 1, color: colors.faint, fontVariant: ["tabular-nums"] }}>{timeOf(e.ts)}</Text>
        <View selectable style={{ flex: 1, minWidth: 0 }}><Rich env={props.env} text={e.text} quiet ui={ui} /></View>
      </View>
    );
  return (
    <View testID={`msg-${e.id}`} style={{ flexDirection: "row", gap: 14, paddingVertical: 10, paddingHorizontal: 10, marginHorizontal: -10, backgroundColor: props.unread?.() ? alpha(colors.info, 0.035) : "transparent", borderRadius: radius.card, transitionProperty: "backgroundColor", transitionDuration: 240 }} onMouseEnter={() => over.set(true)} onMouseLeave={() => over.set(false)}>
      <If when={wide()}><View style={{ position: "relative", alignSelf: "flex-start" }}><Avatar testID={`avatar-column-${e.id}`} from={e.from} /></View></If>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 22 }}>
          <If when={!wide()}><View style={{ position: "relative" }}><Avatar testID={`avatar-inline-${e.id}`} from={e.from} small /></View></If>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{displayName(e.from)}</Text>
          <Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{timeOf(e.ts)}</Text>
          <If when={props.unread?.()}>
            <View testID={`unread-dot-${e.id}`} accessibilityLabel={L("Unread", "未读")} style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.info }} />
          </If>
          {tag() && !ask ? <Badge label={tag()!} /> : null}
          <View style={{ flex: 1 }} />
          {/* with a pointer the actions sit in the header and show on hover; a phone keeps them under the message */}
          <If when={!touch && e.text.trim()}>
            <MsgActions id={e.id} text={e.text} show={() => touch || over()} unread={props.unread} onToggleRead={props.onToggleRead} onReply={e.ref && !(ask && !done()) ? () => props.onReply(e.ref!, replyable ? firstLine(e.text) : undefined) : undefined} align="flex-end" />
          </If>
        </View>
        {ask ? (
          <View
            testID={`ask-card-${e.ref}`}
            style={{
              marginTop: 6,
              borderRadius: radius.card,
              // the see-through pane is near the card's own color (macOS, Windows), so there the card is a wash over it
              backgroundColor: windowMaterial ? cardFill() : colors.surface,
              opacity: 1,
              overflow: "hidden",
              transitionProperty: "opacity",
              transitionDuration: 160,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingTop: 12 }}>
              <Badge label={tag() ?? L("Needs you", "需要你")} variant={done() ? "neutral" : "warn"} />
              <Text style={{ fontFamily: MONO, fontSize: 13, color: colors.muted }}>{e.ref}</Text>
              <View style={{ flex: 1 }} />
              <If when={withdrawn()}>
                <Text testID={`withdrawn-${e.ref}`} style={{ fontSize: 13, color: colors.muted }}>{L("Withdrawn", "已撤回")}</Text>
              </If>
              <If when={done() && !withdrawn()}>
                <View testID={`replied-${e.ref}`} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Icon name="check" size={14} tint={colors.up} />
                  <Text style={{ fontSize: 13, color: colors.up }}>{L("Replied", "已回复")}</Text>
                </View>
              </If>
            </View>
            {(e.kind === "proposals" || e.kind === "menu") && menuItems(e).length ? (
              <ProposalList event={e} selection={selection} done={done()} onAnswer={props.onAnswer} onReply={props.onReply} />
            ) : (
            <>
            <View style={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: 14 }}>{body}</View>
            {/* one option per line: options are sentences, side by side they read as a jumble */}
            <View style={{ alignItems: "flex-start", gap: 8, paddingHorizontal: 16, paddingTop: 2, paddingBottom: 16 }}>
              <Each of={choicesOf(e).slice(0, 12)}>
                {(c, i) => (
                  <Button
                    testID={`opt-${e.ref}-${c()}`}
                    label={optionText(e, c())}
                    variant="secondary"
                    note={rec === c() ? L("Recommended", "推荐") : undefined}
                    disabled={done()}
                    checked={done() && picked()?.toUpperCase() === c().toUpperCase()}
                    onPress={() => props.onAnswer(e.ref!, c())}
                  />
                )}
              </Each>
              {/* answered: the card is a record, not a second chance to send; a free-text answer shows as it was sent */}
              <If when={done() && picked() && !choicesOf(e).some((c) => c.toUpperCase() === picked()!.toUpperCase())}>
                <Text testID={`answer-${e.ref}`} style={{ fontSize: size.small, color: colors.muted }}>{L(`Your reply: ${answerText(`${e.ref} ${picked()}`)}`, `你的回复：${answerText(`${e.ref} ${picked()}`)}`)}</Text>
              </If>
              <If when={withdrawn()}>
                {(w) => <View testID={`withdrawn-reason-${e.ref}`} selectable><Rich env={props.env} text={w().withdrawn!} quiet /></View>}
              </If>
              <If when={!done()}>
                <Button testID={`other-${e.ref}`} label={L("Other instructions…", "其他指示…")} variant="outline" onPress={() => props.onReply(e.ref!)} />
              </If>
              <If when={e.ref!.startsWith("D-") && !done()}>
                <Button testID={`ignore-${e.ref}`} label={L("Ignore", "忽略")} variant="outline" onPress={() => props.onAnswer(e.ref!, IGNORE)} />
              </If>
            </View>
            </>
            )}
          </View>
        ) : isSecurity(e.security) ? (
          <SecurityCard id={e.id} alert={e.security} env={props.env} />
        ) : (
          body
        )}
        <If when={props.taskRef && replyable ? (props.tasksById?.().get(e.ref!) ?? taskOf(props.hub, e.ref!)) : null}>
          {(t) => <TaskRefLine id={e.ref!} title={t().title} state={t().state} env={props.env} />}
        </If>
        <If when={!!props.prHost && prIds().length}>
          <PrRows host={props.prHost!} ids={prIds()} />
        </If>
        <If when={touch && e.text.trim()}>
          <MsgActions id={e.id} text={e.text} show={() => touch || over()} unread={props.unread} onToggleRead={props.onToggleRead} onReply={e.ref && !(ask && !done()) ? () => props.onReply(e.ref!, replyable ? firstLine(e.text) : undefined) : undefined} />
        </If>
      </View>
    </View>
  );
}

/** "chat icon  Task title · Needs your decision": which task a main-chat message is about, inline and light, not a card. */
export function TaskRefLine(props: { id: string; title: string; state?: string; env: RichEnv }) {
  const st = () => STATE_OF()[props.state ?? ""];
  return (
    <View role="link" testID={`task-ref-${props.id}`} accessibilityLabel={L(`Open task ${props.id}: ${props.title}`, `打开任务 ${props.id}：${props.title}`)} onPress={() => props.env.openTask(props.id)}
      hoverStyle={{ opacity: 0.75 }} style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", maxWidth: "100%", marginTop: 6, cursor: "pointer" }}>
      <Icon name="chat" size={13} tint={colors.faint} />
      <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 12.5, color: colors.muted, cursor: "pointer" }}>{props.title}</Text>
      <If when={st()}>
        <Text style={{ flexShrink: 0, fontSize: 12.5, color: props.state === "blocked" ? colors.warn : props.state === "failed" ? colors.danger : colors.faint, cursor: "pointer" }}>{`· ${st()![0]}`}</Text>
      </If>
    </View>
  );
}


/** The GitHub links of a message as it shows them, a bare "#747" included, as PR ids ("owner/repo#747"), each once. */
function linkedPrRefs(text: string, context: () => string): string[] {
  if (!/#\d|github\.com\//.test(text)) return [];
  const linked = linkRepoRefs(text, /#\d/.test(text) ? context() : "");
  return [...new Set([...linked.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)/g)].map((m) => `${m[1]}#${m[2]}`.toLowerCase()))];
}
