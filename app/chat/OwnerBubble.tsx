import { Scroll, signal, Text, View } from "nsh";
import { Popover } from "nsh/base";
import { Button, colors, hovered, Icon, popupSurface, PopIn, size, tints, touch } from "../ui";
import { surfaceEdge } from "../ui/chrome";
import { L } from "../i18n";
import { choiceLabel, isAsk, isHub, timeOf, type Attachment, type HubEvent } from "../hub";
import { displayName } from "../identity";
import { isCardReply, stripMark } from "../genui";
import { MediaRow } from "../media/Attachments";
import { chipText, firstLine, Rich, type RichEnv } from "../markdown/Rich";
import type { Docs } from "../docs/DocReader";
import type { Hub } from "../net/hub-client";
import { Avatar, MsgActions, SentCheck, answerText, askLine, optionText } from "./Message";

const MONO = "monospace";

export type Outgoing = { id: string; ts: string; text: string; ref: string | null; files: Attachment[]; state: "held" | "sending" | "failed"; channel?: string };
export type RefEntry = { events: HubEvent[]; ask?: HubEvent };
/** Events grouped by their ref once per feed change: OwnerBubble and message context read this instead of scanning all events. */
export function indexRefs(events: HubEvent[]): Map<string, RefEntry> {
  const out = new Map<string, RefEntry>();
  for (const e of events) {
    if (!e.ref) continue;
    let entry = out.get(e.ref);
    if (!entry) { entry = { events: [] }; out.set(e.ref, entry); }
    entry.events.push(e);
    if (!entry.ask && isAsk(e)) entry.ask = e;
  }
  return out;
}

export function OwnerBubble(props: { hub: Hub; env: RichEnv; docs: Docs; event: HubEvent; refs?: () => Map<string, RefEntry>; out?: Outgoing; onsent?: () => boolean; onRetry?: () => void; onRecall?: () => void; onRef?: (ref: string) => void }) {
  const e = props.event;
  // an answer sent from the sidebar or a card ("D-0015 忽略") names its card in the text, not in `ref`
  const ref = e.ref ?? e.text.match(/^([DLP]-[A-Z]?\d{4}) \S/)?.[1];
  const over = signal(false);
  const refEvents = () => (ref ? props.refs?.().get(ref)?.events ?? props.hub.events().filter((x) => x.ref === ref) : []);
  const askEvent = () => (ref ? props.refs?.().get(ref)?.ask ?? refEvents().find((x) => isAsk(x)) : undefined);
  // a reply to an agent's message about a task quotes that message (the last one about it before this)
  const said = () => {
    const list = refEvents();
    for (let i = list.length - 1; i >= 0; i--) {
      const x = list[i];
      if (x.ref === ref && x.ts <= e.ts && x.kind !== "owner" && !isHub(x.from)) return x;
    }
    return undefined;
  };
  // the message the preview shows: the card it answers, else the agent's message about the task
  const original = () => (ref ? askEvent() ?? said() : undefined);
  const peek = signal(false);
  const asked = () => (ref ? askLine(askEvent()?.text ?? "") || (props.hub.status()?.decisions.find((d) => d.id === ref)?.question ?? "")
    || (/^T-/.test(ref) && said() ? `${displayName(said()!.from)}${L(": ", "：")}${firstLine(said()!.text)}` : "") : "");
  // "选 A" alone says little: the option's own words go under it, without the "A:" it already shows
  const chosen = () => {
    const card = askEvent();
    const a = e.text.match(/^[DLP]-[A-Z]?\d{4} (\S+)$/)?.[1];
    if (!card || !a || !(card.options ?? []).length) return "";
    const t = optionText(card, a);
    return t === choiceLabel(a) ? "" : t.replace(new RegExp(`^\\s*${a}\\s*[:：.、)]?\\s*`, "i"), "");
  };
  return (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingVertical: 8 }} onMouseEnter={() => over.set(true)} onMouseLeave={() => over.set(false)}>
      <View style={{ maxWidth: "82%", minWidth: 0, flexShrink: 1, alignItems: "flex-end", gap: 4 }}>
        <If
          when={props.out?.state === "failed"}
          else={
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: touch ? 28 : 24 }}>
              <If when={e.text.trim()}>
                <MsgActions id={e.id} text={/^[DLP]-[A-Z]?\d{4} \S/.test(e.text) && !e.text.includes("\n") ? answerText(e.text) : e.text} show={() => touch || over()} align="flex-end" />
              </If>
              {/* only while it can still be taken back; the row keeps its height when this goes */}
              <If when={props.out?.state === "held"}>
                <View role="button" testID="recall-send" accessibilityLabel={L("Undo", "撤回")} onPress={() => props.onRecall?.()} hoverStyle={hovered()} style={{ height: touch ? 28 : 24, paddingHorizontal: 6, borderRadius: 6, justifyContent: "center", cursor: "pointer" }}>
                  <Text style={{ fontSize: size.tiny, fontWeight: "600", color: colors.muted }}>{L("Undo", "撤回")}</Text>
                </View>
              </If>
              {/* The delivery mark floats left of the time, so it takes no room and never moves the header row. */}
              <View style={{ position: "relative", justifyContent: "center" }}>
                <If when={props.onsent?.()}><View style={{ position: "absolute", left: -18, top: 0, bottom: 0, justifyContent: "center" }}><SentCheck /></View></If>
                <Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{timeOf(e.ts)}</Text>
              </View>
            </View>
          }
        >
          <View role="button" onPress={props.onRetry} accessibilityLabel={L("Retry sending", "重试发送")} style={{ flexDirection: "row", gap: 6 }}>
            <Text style={{ fontSize: size.tiny, color: colors.danger }}>{L("Couldn’t send", "发送失败")}</Text>
            <Text style={{ fontSize: size.tiny, fontWeight: "600", color: colors.danger }}>{L("Retry", "重试")}</Text>
          </View>
        </If>
        {/* what this answers, quoted above the bubble; press previews the original in place, "Go to message" scrolls there */}
        <If when={ref}>
          <Popover
            open={peek()}
            onOpenChange={(o) => peek.set(o.open)}
            placement="bottom"
            align="end"
            offset={6}
            margin={8}
            trigger={
              <View
                role="button"
                testID={`reply-to-${ref}`}
                accessibilityLabel={L(`Preview ${ref}`, `预览 ${ref}`)}
                hoverStyle={{ opacity: 1 }}
                style={{ cursor: "pointer", opacity: peek() ? 1 : 0.85, flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 360, minWidth: 0, overflow: "hidden", paddingHorizontal: 4 }}
              >
                <Icon name="reply" size={13} tint={colors.faint} />
                <Text style={{ ...chipText, flexShrink: 0, fontFamily: MONO, fontSize: 12, color: colors.muted }}>{ref}</Text>
                <If when={asked()}>
                  <Text style={{ ...chipText, flexShrink: 1, minWidth: 0, numberOfLines: 1, fontSize: 13, color: colors.faint }}>{asked()}</Text>
                </If>
              </View>
            }
          >
            {/* No padding on the card: the body scrolls edge to edge, so its scroll bar sits on the card's edge. */}
            <PopIn style={{ ...popupSurface(), width: 400, maxWidth: "100%", padding: 0, overflow: "hidden" }}>
              <View testID={`reply-preview-${ref}`} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, paddingRight: 6, paddingVertical: 6, minHeight: 44, borderBottomWidth: 0.5, borderBottomColor: surfaceEdge() }}>
                <If when={original()}>
                  <Avatar from={original()!.from} small />
                  <Text style={{ flexShrink: 1, fontSize: size.small, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{displayName(original()!.from)}</Text>
                </If>
                <Text style={{ fontFamily: MONO, fontSize: 12, color: colors.muted }}>{ref}</Text>
                <If when={original()}>
                  <Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{timeOf(original()!.ts)}</Text>
                </If>
                <View style={{ flex: 1 }} />
                <Button testID={`reply-goto-${ref}`} label={L("Go to message", "跳到原消息")} variant="ghost" size="sm" onPress={() => { peek.set(false); props.onRef?.(ref!); }} />
              </View>
              <Scroll style={{ maxHeight: 320 }}>
                <View style={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: 12 }}>
                  <If when={original()} else={<Text style={{ fontSize: size.small, color: colors.muted, userSelect: "text" }}>{asked() || L("The original message is no longer loaded.", "原消息已不在当前记录里。")}</Text>}>
                    <Rich env={props.env} text={original()!.text} scale={0.9} />
                  </If>
                </View>
              </Scroll>
            </PopIn>
          </Popover>
        </If>
        <If when={e.attachments?.length}>
          <View testID="owner-images" style={{ alignSelf: "stretch", opacity: props.out ? 0.65 : 1 }}>
            <MediaRow hub={props.hub} paths={e.attachments ?? []} gap={6} align="flex-end" docs={props.docs} />
          </View>
        </If>
        <If when={e.text.trim() || e.ref}>
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 7,
            borderRadius: 18,
            borderBottomRightRadius: 6,
            backgroundColor: tints.accent,
            gap: 4,
            // long code lines wrap or scroll inside the bubble, never widen it past the column
            maxWidth: "100%",
            minWidth: 0,
            overflow: "hidden",
          }}
        >
          {/^[DLP]-[A-Z]?\d{4} \S/.test(e.text) && !e.text.includes("\n")
            ? <>
                <Text style={{ fontSize: size.text, lineHeight: size.line, fontWeight: "600", color: colors.text, userSelect: "text" }}>{answerText(e.text)}</Text>
                <If when={chosen()}>
                  <Text testID={`answer-option-${ref}`} style={{ fontSize: size.small, lineHeight: 20, color: colors.muted, userSelect: "text" }}>{chosen()}</Text>
                </If>
              </>
            : <>
                <Rich env={props.env} text={stripMark(e.text)} />
                <If when={isCardReply(e.text)}>
                  <View testID="card-reply" style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Icon name="components" size={11} tint={colors.faint} />
                    <Text style={{ fontSize: 11.5, color: colors.faint }}>{L("Sent from a card", "来自卡片")}</Text>
                  </View>
                </If>
              </>}
        </View>
        </If>
      </View>
    </View>
  );
}
