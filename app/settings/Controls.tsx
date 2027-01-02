import { platform, Scroll, safeArea, signal, Text, View, type JSX, type Signal } from "nsh";
import { Input, Menu } from "nsh/base";
import { L, lang, LANGS } from "../i18n";
import { alpha, Badge, Button, colors, controlFont, corner, edge, fieldFocus, fill, focusRing, font, hovered, Icon, type IndicatorStatus, isDark, menuBox, menuEnter, MenuPanel, MenuRow, NumberField, radius, Separator, Segmented, SettingsChoices, SettingsGroup, SettingsItem, size, Switch, tints, touch } from "../ui";
import { surfaceEdge } from "../ui/chrome";
import { fieldHover, fieldLook } from "../ui/form-dialog";
import { displayName } from "../identity";
import { cliKey, cliLabel, MEDIA_DAYS, mediaDaysOf, patches } from "../hub";
import { type Prefs, pickLang, THEME_PREFS, themeTitle } from "../state/prefs";
import { dropSaved, setDraft, type Settings } from "./settings-store";

export function Chip(props: { label: string; on: boolean; onPress: () => void; testID?: string; accessibilityLabel?: string }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: props.on }}
      onPress={props.onPress}
      hoverStyle={props.on ? undefined : hovered()}
      focusVisibleStyle={focusRing()}
      style={{
        minHeight: touch ? 40 : 34,
        minWidth: 34,
        justifyContent: "center",
        alignItems: "center",
        paddingHorizontal: 12,
        borderRadius: radius.control,
        borderCurve: "continuous",
        borderWidth: 0.5,
        borderColor: props.on ? alpha(colors.text, 0.2) : surfaceEdge(),
        backgroundColor: props.on ? tints.accent : colors.surface,
        transitionProperty: "background-color, border-color",
        transitionDuration: 120,
      }}
    >
      <Text style={{ textAlign: "center", fontSize: 14, fontWeight: props.on ? "600" : "400", color: props.on ? colors.accent : colors.text }}>{props.label}</Text>
    </View>
  );
}

/** A stepper for one machine's task priority: higher takes tasks first, 0 is the default, negative only when others can't. */
export function PriorityInput(props: { host: string; value: number; onChange: (value: number) => void }) {
  return (
    <NumberField
      testID={`priority-${props.host}`}
      accessibilityLabel={L(`Task priority of ${props.host}`, `${props.host} 的任务优先级`)}
      value={props.value}
      min={-10}
      max={10}
      onChange={(value) => { if (value >= -10 && value <= 10 && value !== props.value) props.onChange(value); }}
    />
  );
}
/** Marks the fleet's primary wherever machines are listed. */
export function PrimaryBadge(props: { host: string }) {
  return (
    <View testID={`primary-${props.host}`} accessibilityLabel={L(`${props.host} is the primary`, `${props.host} 是主控机`)}>
      <Badge label={L("Primary", "主控机")} variant="info" size="sm" />
    </View>
  );
}

/** Discard and Save, beside the edits they act on. */
export function DraftActions(props: { testID: string; saveID?: string; busy?: boolean; onDiscard: () => void; onSave: () => void }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 6 }}>
      <Button testID={`${props.testID}-discard`} size="sm" pill label={L("Discard", "放弃")} variant="ghost" disabled={props.busy} onPress={props.onDiscard} />
      <Button testID={props.saveID ?? `${props.testID}-save`} size="sm" pill label={L("Save", "保存")} variant="primary" disabled={props.busy} onPress={props.onSave} />
    </View>
  );
}

export function HostPriorityRows(props: { hosts: { host: string; priority: number; primary?: boolean }[]; settings: Settings; row: (host: string, index: number, input: JSX.Element, primary: boolean) => JSX.Element }) {
  const draft = props.settings.drafts.hostPriority;
  const busy = signal(false);
  const value = (h: { host: string; priority: number }) => draft()[h.host] ?? h.priority;
  const changed = () => Object.entries(draft()).filter(([host, v]) => props.hosts.find((h) => h.host === host)?.priority !== v);
  const commit = async () => {
    const table = Object.fromEntries(changed());
    if (!Object.keys(table).length || busy()) return;
    busy.set(true);
    if (await props.settings.save({ fleet: { host_priority: table } })) dropSaved(draft, table);
    busy.set(false);
  };
  return (
    <>
      <Each of={props.hosts}>
        {(h, i) => props.row(h().host, i(), (
          <PriorityInput host={h().host} value={value(h())} onChange={(v) => setDraft(draft, h().host, v, h().priority)} />
        ), !!h().primary)}
      </Each>
      <If when={changed().length > 0}>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingHorizontal: 16, paddingVertical: 12 }}>
          <Button testID="priority-reset" label={L("Discard", "放弃")} variant="ghost" disabled={busy()} onPress={() => draft.set({})} />
          <Button testID="priority-save" label={L("Save", "保存")} variant="primary" disabled={busy()} onPress={commit} />
        </View>
      </If>
    </>
  );
}

export type HostRow = { host: string; priority: number; primary?: boolean; tags?: string[]; caps?: string[] };
/** What a machine can do, as the scheduler sees it: its OS plus every tag it reported (detected or the owner's). */
export const hostAbilities = (h: HostRow) => [...new Set((h.caps ?? []).filter((c) => !/^(host|arch|cli):/.test(c)).map((c) => c.replace(/^os:/, "")))];
export const tagsText = (tags: string[] | undefined) => (tags ?? []).join(", ");
export const tagsList = (text: string) => [...new Set(text.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))];
/** Machine tags: what each machine can do (Android emulator, iOS simulator, Windows guest, benchmarks…). Tasks name a tag in
 *  `requires`, so the scheduler only sends Android work to a machine tagged android. Edits stay a draft until Save, which
 *  sits in the row being edited: with several machines the end of the list is out of sight. */
export function HostTagRows(props: { hosts: HostRow[]; settings: Settings }) {
  const draft = props.settings.drafts.hostTags;
  const saving = signal<string[]>([]);
  const changed = (h: HostRow) => draft()[h.host] !== undefined && tagsText(tagsList(draft()[h.host])) !== tagsText(h.tags);
  const commit = async (h: HostRow) => {
    const { host } = h;
    if (!changed(h) || saving().includes(host)) return;
    const text = draft()[host];
    saving.update((s) => [...s, host]);
    if (await props.settings.save({ fleet: { host_tags: { [host]: tagsList(text) } } })) dropSaved(draft, { [host]: text });
    saving.update((s) => s.filter((x) => x !== host));
  };
  return (
    <Each of={props.hosts} key={(h) => h.host}>
      {(h, i) => (
        <View testID={`tags-row-${h().host}`} style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 11, borderTopWidth: i() === 0 ? 0 : 1, borderColor: colors.border }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text style={{ fontSize: 14.5, color: colors.text, marginRight: 4 }}>{h().host}</Text>
            <Each of={hostAbilities(h())}>{(t) => <Badge label={t()} variant="neutral" size="sm" />}</Each>
          </View>
          <View style={{ flexDirection: touch ? "column" : "row", gap: 8 }}>
            <Input
              autoComplete="off"
              autoCorrect={false}
              testID={`tags-${h().host}`}
              accessibilityLabel={L(`Tags of ${h().host}`, `${h().host} 的标签`)}
              value={draft()[h().host] ?? tagsText(h().tags)}
              onChange={({ value }) => setDraft(draft, h().host, value, tagsText(h().tags))}
              submitBehavior="submit"
              onSubmit={() => void commit(h())}
              placeholder={L("e.g. android, bench, windows-vm", "例如：android, bench, windows-vm")}
              class="placeholder:text-faint"
              hoverStyle={fieldHover()}
              focusStyle={fieldFocus()}
              style={{ ...fieldLook(), ...(touch ? {} : { flex: 1, minWidth: 0 }), height: size.field, fontSize: controlFont }}
            />
            <If when={changed(h())}>
              <DraftActions testID={`tags-${h().host}`} busy={saving().includes(h().host)} onSave={() => void commit(h())}
                onDiscard={() => setDraft(draft, h().host, "", "")} />
            </If>
          </View>
        </View>
      )}
    </Each>
  );
}
export const TAGS_HINT = () => L(
  "Badges show what each machine reported (detected: android, ios, xcode, docker). Add tags it can't detect, comma-separated; tasks that require a tag only run on machines that have it. \"-tag\" hides a wrong detected one.",
  "标签是机器实际上报的能力（自动探测 android、ios、xcode、docker）。探测不到的能力在输入框里补，逗号分隔；要求某个标签的任务只派给有这个标签的机器。写 \"-标签\" 可去掉误判的探测结果。",
);
export const PRIORITY_HINT = () => L(
  "Higher takes tasks first. While a higher machine is online, can run the task and isn't overloaded, others wait up to 10 minutes. 0 by default; a task's required or named machine still wins.",
  "数字大的机器先接任务：它在线、能跑这个任务且不忙时，其他机器最多等 10 分钟。默认 0；任务指定的机器或硬性要求仍然优先。",
);

/** A shared stepper for the per-machine parallel limit. */
export function ParallelInput(props: { value: number; onChange: (value: number) => void }) {
  return (
    <NumberField
      testID="parallel"
      accessibilityLabel={L("Tasks each machine runs at once", "每台机器同时运行的任务数")}
      value={props.value}
      min={1}
      max={32}
      onChange={(value) => { if (value >= 1 && value <= 32 && value !== props.value) props.onChange(value); }}
    />
  );
}

/** A settings section: the gallery's Card (a title above one flat surface). */
export const AUTONOMY_DETAIL = (): Record<string, string> => ({
  onboarding: L("Asks you about most things and learns from your answers", "大多数事先问你，从你的回答里学习"),
  assisted: L("Handles routine work, asks you about important things", "常规的事自己做，重要的先问你"),
  autonomous: L("Decides on its own, asks only about high-risk things", "自己拿主意，只有高风险的事才问你"),
});
export const cliDetail = (c: string[]) => {
  const name = (x: string) => cliLabel([x]).replace(/^仅\s*|\s*only$/i, "");
  return c.length === 1
    ? L(`Only ${name(c[0]!)}`, `只用 ${name(c[0]!)}`)
    : L(`${name(c[0]!)} first, then ${c.slice(1).map(name).join(", ")} in turn on failure or when out of quota`, `先用 ${name(c[0]!)}，失败或额度用尽时依次换 ${c.slice(1).map(name).join("、")}`);
};

export type DropdownOption = { id: string; label: string; detail?: string; testID?: string };

/** A labelled value that opens a menu of its choices (each with a line saying what it means). */
export function Dropdown(props: { label: string; value: string; options: DropdownOption[]; selected: string; onPick: (id: string) => void; testID?: string }) {
  return (
    <Menu
      align="end"
      offset={6}
      margin={8}
      popupStyle={menuBox()} popupStartingStyle={menuEnter()}
      trigger={
        <View
          role="button"
          testID={props.testID}
          accessibilityLabel={`${props.label}${L(": ", "：")}${props.value}`}
          // The look of a secondary `Button`: the field's fill and a hairline edge, at a control's height
          hoverStyle={{ backgroundColor: colors.field, borderColor: alpha(colors.text, edge.hover) }}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, height: size.control, paddingLeft: 12, paddingRight: 10, borderRadius: corner.control, borderCurve: "continuous", borderWidth: 1, borderColor: alpha(colors.text, edge.rest), backgroundColor: colors.field, cursor: "default" }}
        >
          <Text style={{ fontSize: font.xs, color: colors.muted }}>{props.label}</Text>
          <Text style={{ fontSize: font.sm, fontWeight: "500", color: colors.text }}>{props.value}</Text>
          <Icon name="chevron-down" size={12} tint={colors.muted} />
        </View>
      }
    >
      <MenuPanel style={{ minWidth: 260, maxWidth: 340 }}>
      <Each of={props.options}>
        {(o) => (
          <MenuRow testID={o().testID} label={o().label} detail={o().detail} checked={o().id === props.selected}
            onSelect={() => o().id !== props.selected && props.onPick(o().id)} />
        )}
      </Each>
      </MenuPanel>
    </Menu>
  );
}

export const Group = SettingsGroup;

/**
 * A grouped, inset section: a muted title above, rows on one rounded surface, a hint below. `glass`: on a glass sheet, the
 * card is a thin wash of the material rather than a slab over it.
 */
export function Section(props: { title?: string; hint?: string; testID?: string; glass?: boolean; children: JSX.Element }) {
  return (
    <View testID={props.testID} style={{ gap: 7 }}>
      <If when={props.title}>
        <Text style={{ paddingHorizontal: 32, fontSize: 13, fontWeight: "500", color: colors.muted }}>{props.title}</Text>
      </If>
      {/* iOS draws a grouped card with no edge, as the system's Settings; elsewhere a hairline, as the composer's. */}
      <View style={{ marginHorizontal: 16, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden",
        ...(props.glass ? { backgroundColor: alpha(colors.text, fill.rest) }
          : platform.os === "ios" ? { backgroundColor: colors.surface }
          : { borderWidth: 0.5, borderColor: alpha(colors.text, 0.12), backgroundColor: colors.surface }) }}>{props.children}</View>
      <If when={props.hint}>
        <Text style={{ paddingHorizontal: 32, fontSize: 13, lineHeight: 18, color: colors.faint }}>{props.hint}</Text>
      </If>
    </View>
  );
}

export function SetRow(props: {
  label: string;
  /** A tag right after the label (the primary machine). */
  badge?: JSX.Element;
  detail?: string;
  value?: string;
  first?: boolean;
  chevron?: boolean;
  tone?: "danger" | "accent";
  leading?: JSX.Element;
  trailing?: JSX.Element;
  /** Under the label and detail (a progress line). */
  below?: JSX.Element;
  inset?: number;
  /** On a glass sheet, whose dark material is too light for the faint tone: the value is a wash of the text. */
  glass?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  testID?: string;
}) {
  const press = () => (props.disabled ? undefined : props.onPress);
  return (
    <View
      role={props.onPress ? "button" : undefined}
      testID={props.testID}
      accessibilityLabel={props.onPress ? [props.label, props.value].filter(Boolean).join("，") : undefined}
      accessibilityState={props.onPress ? { disabled: !!props.disabled } : undefined}
      onPress={press()}
      activeStyle={props.onPress && !props.disabled ? hovered() : undefined}
      focusVisibleStyle={props.onPress && !props.disabled ? focusRing() : undefined}
      style={{ minHeight: 46, flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 16, paddingRight: 14, paddingVertical: 9 }}
    >
      <If when={!props.first}>
        <Separator top inset={props.inset} />
      </If>
      {props.leading}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
        <Text
          style={{
            flexShrink: 1,
            flexGrow: props.badge ? 0 : 1,
            fontSize: 16,
            textAlign: props.tone === "danger" && !props.trailing && !props.chevron ? "center" : "left",
            color: props.disabled ? colors.faint : props.tone === "danger" ? colors.danger : props.tone === "accent" ? colors.info : colors.text,
            numberOfLines: 1,
          }}
        >
          {props.label}
        </Text>
        {props.badge}
        </View>
        <If when={props.detail}>
          <Text style={{ fontSize: 13, lineHeight: 18, color: colors.muted }}>{props.detail}</Text>
        </If>
        {props.below}
      </View>
      <If when={props.value}>
        <Text style={{ flexShrink: 1, fontSize: touch ? 15 : 13, color: props.glass ? alpha(colors.text, 0.85) : colors.faint, numberOfLines: 1 }}>{props.value}</Text>
      </If>
      {props.trailing}
      <If when={props.chevron}>
        <Icon name="chevron" size={12} tint={colors.faint} />
      </If>
    </View>
  );
}

/** Settings → Slack / Discord: which AI handles its messages, first choice first, apart from the lead's own order in
 *  Members. Hidden while the primary is too old to report it. */
export function WatchAgentRow(props: { id: "slack" | "discord"; settings: Settings; order?: string[]; hint: string; save: (cli: string[]) => void }) {
  const lead = () => props.settings.view()?.effective.agents.find((a) => a.id === "lead")?.clis;
  const follow = () => L(`Same as ${displayName("lead")}`, `跟随${displayName("lead")}`);
  const options = (): DropdownOption[] => [
    { id: "", label: follow(), detail: lead() ? L(`Now ${cliLabel(lead()!)}, set in Members`, `当前：${cliLabel(lead()!)}，在「成员」里设置`) : undefined, testID: `${props.id}-agent-default` },
    ...(props.settings.view()?.options.clis ?? []).map((c) => ({ id: cliKey(c), label: cliLabel(c), detail: cliDetail(c), testID: `${props.id}-agent-${cliKey(c)}` })),
  ];
  return (
    <If when={props.order}>
      <SettingsItem testID={`${props.id}-agent`} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("Agent priority", "Agent 优先级")}</Text>
          <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{props.hint}</Text>
        </View>
        <Dropdown
          testID={`${props.id}-agent-menu`}
          label={L("Use", "使用")}
          value={props.order!.length ? cliLabel(props.order!) : follow()}
          options={options()}
          selected={cliKey(props.order!)}
          onPick={(id) => props.save(id ? id.split(",") : [])}
        />
      </SettingsItem>
    </If>
  );
}

export const MEDIA_HINT = () => L("How long screenshots and images in the chat are kept. They’re deleted when they expire.", "聊天里的截图和图片保存多久，过期后自动删除。");

/** How long images are kept: 7, 14, 30 or 90 days. */
export function MediaDaysChoices(props: { settings: Settings }) {
  const { view, save } = props.settings;
  return (
    <Choices
      label={L("Image retention", "图片保留")}
      choices={MEDIA_DAYS.map((d) => ({ id: String(d), label: L(`${d} days`, `${d} 天`), testID: `media-days-${d}` }))}
      selected={view() ? String(mediaDaysOf(view())) : null}
      onPick={(id) => save(patches.mediaDays(Number(id)))}
    />
  );
}

export type Choice = { id: string; label: string; detail?: string; testID: string };

/** Pick one of a few: a radio set of rows, the chosen one checked. */
export const Choices = SettingsChoices;

/** A page of sections on the grouped background. */
export function Grouped(props: { testID?: string; settings?: Settings; children: JSX.Element }) {
  return (
    <View style={{ flex: 1, backgroundColor: platform.os === "ios" ? (isDark() ? "#1c1c1e" : "#f2f2f2") : colors.background }}>
      <If when={props.settings}><SaveNote settings={props.settings!} /></If>
      <Scroll testID={props.testID} style={{ flex: 1 }}>
        <View style={{ width: "100%", maxWidth: 880, alignSelf: "center", gap: 24, paddingTop: 16, paddingBottom: Math.max(32, safeArea().bottom + 16) }}>{props.children}</View>
      </Scroll>
    </View>
  );
}

export function SaveNote(props: { settings: Settings }) {
  return (
    <If when={props.settings.error()}>
      <Text testID="settings-note" style={{ paddingHorizontal: 32, paddingVertical: 8, fontSize: 13, color: props.settings.error() ? colors.danger : colors.up }}>
        {props.settings.error()}
      </Text>
    </If>
  );
}

export const connLabel = (c: string) => c === "live" ? L("Connected", "已连接") : c === "unauthorized" ? L("Signed out", "登录已过期") : c === "blocked" ? L("Blocked", "已拦截") : L("Reconnecting…", "重连中…");
export const connStatus = (c: string): IndicatorStatus => c === "live" ? "online" : c === "unauthorized" || c === "blocked" ? "error" : "waiting";

export function PrivateSwitch(props: { prefs: Prefs }) {
  return <Switch testID="show-private" label={L("Show addresses and emails", "显示地址和邮箱")} checked={props.prefs.revealed()} onChange={props.prefs.setRevealed} />;
}

export function LangChoices(props: { prefs: Prefs }) {
  return (
    <Choices
      label={L("Language", "语言")}
      choices={LANGS.map((l) => ({ id: l.id, label: l.label, testID: `lang-${l.id}` }))}
      selected={lang()}
      onPick={pickLang}
    />
  );
}

/** The appearance as segments: Auto, Light, Dark. `glass`: on the account sheet. */
export function AppearanceSegments(props: { prefs: Prefs; glass?: boolean; testID: string }) {
  return (
    <Segmented
      fill
      glass={props.glass}
      accessibilityLabel={L("Appearance", "外观")}
      options={THEME_PREFS.map((t) => ({ value: t, label: themeTitle(t), testID: `${props.testID}-${t}` }))}
      value={props.prefs.themePref()}
      onChange={props.prefs.setTheme}
    />
  );
}
