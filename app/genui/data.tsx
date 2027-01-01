import { computed, Scroll, Text, View } from "nsh";
import type { JSX, TextStyle, ViewStyle } from "nsh";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { L } from "../i18n";
import { alpha, colors, radius, touch } from "../ui";
import { fmt, propsOf, quiet, SERIES, STATUS_GLYPH, str, TONE, type Get, type Props } from "./node";

export function MetricView(props: { node: Get }) {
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

export function TableView(props: { node: Get }) {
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

export function ChartView(props: { node: Get }) {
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

export function ProgressView(props: { node: Get }) {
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

export function ListView(props: { node: Get }) {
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

export function StepsView(props: { node: Get }) {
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

export function TimelineView(props: { node: Get }) {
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
