import { computed, openUrl, Scroll, signal, token, untracked, Text, View } from "nsh";
import type { JSX } from "nsh";
import { isElementNode } from "@openuidev/lang-core";
import { L } from "../i18n";
import { alpha, Badge, Button, colors, focusRing, Icon, radius, size, touch } from "../ui";
import { BADGE, MONO, propsOf, quiet, str, TINT, TONE, type Ctx, type Get, type Props } from "./node";
import { ChartView, ListView, MetricView, ProgressView, StepsView, TableView, TimelineView } from "./data";
import { ButtonView, CheckboxView, ChoiceView, CompareView, FollowUpsView, PlanView, SelectView, SliderView, TextInputView } from "./inputs";

export function CardBody(props: { node: Get; ctx: Ctx }) {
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
export function NodeView(props: { node: Get; ctx: Ctx }): JSX.Element {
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

export function StackView(props: { node: Get; ctx: Ctx }) {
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

export function SectionView(props: { node: Get; ctx: Ctx }) {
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

export function TabsView(props: { node: Get; ctx: Ctx }) {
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

export function TextNode(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const color = () => ({ muted: colors.muted, success: colors.up, warning: colors.warn, danger: colors.danger } as Record<string, string>)[p().tone] ?? colors.text;
  const fs = () => ({ s: 13, m: 15, l: 17 } as Record<string, number>)[p().size ?? "m"] ?? 15;
  return <Text style={{ fontSize: fs(), lineHeight: fs() * 1.45, fontWeight: p().tone === "strong" ? "600" : "400", color: color() }}>{str(p().text)}</Text>;
}

export function CalloutView(props: { node: Get }) {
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

export function KeyValueView(props: { node: Get }) {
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

export function CodeView(props: { node: Get }) {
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

export function LinkView(props: { node: Get }) {
  const p = () => propsOf(props.node);
  const ok = () => /^https:\/\//i.test(str(p().url));
  return (
    <View role="link" accessibilityLabel={str(p().label)} onPress={() => ok() && void openUrl(str(p().url)).catch(() => {})} focusVisibleStyle={ok() ? focusRing() : undefined} style={{ alignSelf: "flex-start", cursor: ok() ? "pointer" : "default" }}>
      <Text style={{ fontSize: 14, color: ok() ? token("link") : colors.muted, textDecorationLine: "underline", textDecorationColor: token("link-underline") }}>{`${str(p().label)}${hostOf(str(p().url)) ? ` (${hostOf(str(p().url))})` : ""}`}</Text>
    </View>
  );
}


export function FormView(props: { node: Get; ctx: Ctx }) {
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
