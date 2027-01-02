import { cleanup, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { Input as BaseInput, Select, Slider } from "nsh/base";
import { resolveStateField } from "@openuidev/lang-core";
import { L } from "../i18n";
import { alpha, Badge, Button, colors, corner, focusRing, Icon, Input as TextField, radius, size, sliderFill, sliderLook, sliderValueClass, sliderValueStyle, space, touch } from "../ui";
import { fmt, hostOf, label, MONO, optLabel, optValue, propsOf, quiet, RISK, str, VARIANT, type Ctx, type Get, type Props } from "./node";

/** A plan the owner approves: a comment on any step, optional steps dropped, all of it sent with the approval. */
export function PlanView(props: { node: Get; ctx: Ctx }) {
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

export function CompareView(props: { node: Get; ctx: Ctx }) {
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

export function TextInputView(props: { node: Get; ctx: Ctx; multiline: boolean }) {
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

export function SelectView(props: { node: Get; ctx: Ctx }) {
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

export function ChoiceView(props: { node: Get; ctx: Ctx }) {
  const f = useField(props.node, props.ctx, "Choice");
  return (
    <FieldFrame label={f.p().label ? str(f.p().label) : undefined} error={f.error()}>
      <Chips options={(Array.isArray(f.p().options) ? f.p().options : []) as unknown[]} value={() => f.field().value} onPick={(v) => f.field().setValue(v)} multi={!!f.p().multi} locked={props.ctx.frozen} name={f.name} />
    </FieldFrame>
  );
}

export function CheckboxView(props: { node: Get; ctx: Ctx }) {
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

export function SliderView(props: { node: Get; ctx: Ctx }) {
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

export function ButtonView(props: { node: Get; ctx: Ctx }) {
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

export function FollowUpsView(props: { node: Get; ctx: Ctx }) {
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
