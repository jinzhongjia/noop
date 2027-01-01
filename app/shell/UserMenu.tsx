import { keymap, Keyboard, platform, safeArea, signal, Storage, Text, View, type ViewStyle } from "nsh";
import { Dialog, Menu, MenuItem, Submenu } from "nsh/base";
import { alpha, colors, corner, font, glass, hovered, Icon, type IconName, isDark, menuBox, menuEnter, menuRow, menuRowHover, MenuSep, PopIn, radius } from "../ui";
import { L, lang, LANGS } from "../i18n";
import { dialogLayer } from "../layers";
import { DEMO_EMAIL, isDemo } from "../demo";
import type { Hub } from "../net/hub-client";
import type { MessageReads } from "../state/reads";
import { KEYS, type Prefs, pickLang, type ThemePref, themeTitle } from "../state/prefs";
import { AppearanceSegments, Choices, Section, SetRow } from "../settings/Controls";

/** The sidebar account, opening the user menu (memory, settings, appearance, language). */
export function UserMenu(props: { hub: Hub; onSettings: () => void; onRules: () => void; reads: MessageReads; prefs: Prefs }) {
  /** The signed-in account: its email, shown as the local part; the server address stays out of the UI. */
  const email = signal("");
  void Storage.getItem(KEYS.email).then((e) => email.set(isDemo(props.hub.cfg.url) ? DEMO_EMAIL : e ?? ""));
  const account = () => email().split("@")[0] ?? "";
  // A pointer gets a compact popup at the trigger; a finger gets the sheet at the bottom with rows it can hit. A phone's
  // browser counts too; a tablet's keeps the popup, as `Menu` makes no sheet of a window that wide.
  const touch = platform.os === "ios" || platform.os === "android" || platform.idiom === "phone";
  /** iOS shows the system's own pull-down menu instead of the drawn one below. */
  const ios = platform.os === "ios";
  const m = touch
    ? { row: 52, padX: 16, gap: 12, icon: 20, label: 16, value: 14, avatar: 44, name: 20, mail: 14, seg: 44, segH: 44, sepX: 12 }
    // desktops: the shared menu row's measures (`menuRow`)
    : { row: menuRow.height, padX: menuRow.padX, gap: menuRow.gap, icon: menuRow.icon, label: menuRow.label.fontSize, value: font.xs, avatar: 30, name: font.sm, mail: font.xs, seg: 28, segH: 22, sepX: menuRow.padX };
  const sheet = (): ViewStyle => ({ left: 12, right: 12, bottom: Math.max(12, safeArea().bottom), padding: 12 });
  const surface = (): ViewStyle => touch
    // Android and phone browsers: opaque, as the sheet sits over the sidebar's own rows.
    ? { backgroundColor: colors.raised, borderRadius: corner.sheet, borderCurve: "continuous", boxShadow: "0 10px 40px rgba(0,0,0,0.18)", ...sheet() }
    // No minWidth here: the language submenu takes this same style and should fit its rows; the menu gets its width from its header.
    // Windows: a popup's layer does not see the window under it, so its blur has nothing to blur; it stays all but opaque.
    : { ...glass(colors.surface, 12), ...(platform.os === "windows" ? { backgroundColor: alpha(colors.surface, 0.96) } : {}), padding: 5 };
  const row = (): ViewStyle => ({ flexDirection: "row", alignItems: "center", gap: m.gap, ...(touch ? { minHeight: m.row, paddingVertical: 12 } : { height: m.row }), paddingHorizontal: m.padX, borderRadius: touch ? 12 : 7, borderCurve: "continuous" });
  const label = (text: string) => <Text style={{ flex: 1, minWidth: 0, fontSize: m.label, color: colors.text, ...(touch ? {} : { numberOfLines: 1 }) }}>{text}</Text>;
  const lead = (name: IconName) => <Icon name={name} size={m.icon} tint={colors.muted} />;
  const sep = () => <MenuSep />;
  /** A group of rows on the drawn sheet. */
  const group = () => colors.surface;
  /** The current appearance's segment: a raised field (iOS shows the system menu's checks instead). */
  const selectedSegment = (): ViewStyle => ({ backgroundColor: colors.field, boxShadow: "0 1px 2px rgba(0,0,0,0.14)" });
  /** One of the two appearances, as a segment whose raised thumb marks the current one. */
  /** One appearance of the account menu's segments: Auto (the system's, as it switches), Light or Dark. */
  const appearance = (pref: ThemePref, icon: IconName) => (
    <MenuItem testID={`theme-${pref}`} accessibilityLabel={themeTitle(pref)}
      role="menuitemradio" checked={props.prefs.themePref() === pref} closeOnSelect={false}
      onSelect={() => { if (props.prefs.themePref() !== pref) props.prefs.setTheme(pref); }}
      activeStyle={hovered()}
      style={{ ...(touch ? { flex: 1, minHeight: m.segH, flexDirection: "row", gap: 8, padding: 8 } : { width: m.seg, height: m.segH }), alignItems: "center", justifyContent: "center", borderRadius: touch ? 8 : 6, borderCurve: "continuous",
        ...(props.prefs.themePref() === pref ? selectedSegment() : {}) }}>
      <Icon name={icon} size={touch ? 20 : 14} tint={props.prefs.themePref() === pref ? colors.text : colors.muted} />
      <If when={touch}><Text style={{ fontSize: 16, color: props.prefs.themePref() === pref ? colors.text : colors.muted }}>{themeTitle(pref)}</Text></If>
    </MenuItem>
  );
  const radio = (text: string, on: () => boolean, pick: () => void, testID: string) => (
    <MenuItem testID={testID} role="menuitemradio" checked={on()} onSelect={() => !on() && pick()} hoverStyle={menuRowHover()} activeStyle={menuRowHover()} style={{ ...row(), ...(touch ? { backgroundColor: group(), marginTop: 4 } : { minWidth: 136 }) }}>
      {label(text)}
      <View style={{ width: m.icon }}>
        <If when={on()}>
          <Icon name="check" size={m.icon - 2} tint={colors.text} />
        </If>
      </View>
    </MenuItem>
  );
  const menuLabel = () => L("Account menu", "用户菜单");
  /** The menu is open: its trigger keeps its hover fill meanwhile, so the bar reads as the one the menu belongs to. */
  const menuShown = signal(false);
  const triggerStyle = (): ViewStyle => ({ ...(menuShown() ? hovered() : {}), width: "100%", flexDirection: "row", alignItems: "center", gap: 8, minHeight: touch ? 44 : 36, paddingLeft: 10, paddingRight: 10, borderRadius: radius.control, borderCurve: "continuous" });
  const triggerContent = () => <>
    <Text testID="user-account" style={{ flex: 1, fontSize: 13, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>{account() || L("Account", "账户")}</Text>
    <Icon name="chevron-up" size={12} tint={colors.faint} />
  </>;
  if (ios) {
    /** iOS: the system sheet: the appearance as segments, then one card of rows. The languages are a page behind their row. */
    const open = signal(false);
    const page = signal<"menu" | "language">("menu");
    /** The page's height, which the sheet rests at and moves to as the page changes (an estimate until it is laid out). */
    const height = signal(320);
    /** There was something to mark as read when the sheet opened: read then, so the row does not go as the sheet closes. */
    const unread = signal(false);
    const show = () => { Keyboard.dismiss(); page.set("menu"); unread.set(props.reads.main().length > 0); open.set(true); };
    dialogLayer(open, () => open.set(false));
    /** Closes the sheet, then does what the row is for. */
    const then = (work: () => void) => () => { open.set(false); work(); };
    const icon = (name: IconName) => <Icon name={name} size={20} tint={colors.muted} />;
    // A component, so its color follows the appearance as it is switched on the sheet itself.
    const Heading = (p: { text: string }) => <Text style={{ fontSize: 20, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{p.text}</Text>;
    return (
      <>
        <View role="button" testID="user-menu" accessibilityLabel={menuLabel()} onPress={show} activeStyle={hovered()} style={triggerStyle()}>
          {triggerContent()}
        </View>
        {/* The system's own sheet (UIKit): as tall as its rows, with the grabber, and on iOS 26 its floating glass. */}
        <Dialog
          open={open()}
          onOpenChange={({ open: o }) => open.set(o)}
          presentation="pageSheet"
          detents={[{ height: height() }]}
          grabber
          accessibilityLabel={menuLabel()}
        >
          <View testID="user-sheet" onLayout={({ bounds }) => height.set(Math.ceil(bounds.size.height))} style={{ paddingTop: 28, paddingBottom: 4 }}>
            <If when={page() === "language"} else={
              <View style={{ gap: 16 }}>
                <View style={{ gap: 2, paddingHorizontal: 20, paddingTop: 4 }}>
                  <Heading text={account() || L("Account", "账户")} />
                  <If when={props.prefs.revealed() && email()}>
                    <Text style={{ fontSize: 14, color: colors.muted, numberOfLines: 1 }}>{email()}</Text>
                  </If>
                </View>
                <View style={{ paddingHorizontal: 16 }}><AppearanceSegments prefs={props.prefs} glass testID="theme" /></View>
                <Section glass>
                  <SetRow first label={L("Settings", "设置")} leading={icon("settings")} inset={48} chevron onPress={then(props.onSettings)} testID="settings" />
                  <SetRow label={L("Memory", "记忆")} leading={icon("scroll")} inset={48} chevron onPress={then(props.onRules)} testID="menu-memory" />
                  <SetRow glass label={L("Language", "语言")} leading={icon("globe")} inset={48} value={LANGS.find((l) => l.id === lang())?.label} chevron onPress={() => page.set("language")} testID="menu-language" />
                  <If when={unread()}>
                    <SetRow label={L("Mark all as read", "全部已读")} leading={icon("check")} inset={48} onPress={then(props.reads.all)} testID="mark-all-read" />
                  </If>
                </Section>
              </View>
            }>
              <PopIn side="right">
                <View style={{ gap: 12 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 8, paddingRight: 20 }}>
                    <View role="button" testID="menu-language-back" accessibilityLabel={L("Back", "返回")} onPress={() => page.set("menu")} activeStyle={hovered()}
                      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 22 }}>
                      <Icon name="back" size={20} tint={colors.text} />
                    </View>
                    <Heading text={L("Language", "语言")} />
                  </View>
                  <Section glass>
                    <Choices label={L("Language", "语言")}
                      choices={LANGS.map((l) => ({ id: l.id, label: l.label, testID: `menu-lang-${l.id}` }))}
                      selected={lang()}
                      onPick={(id) => { pickLang(id); page.set("menu"); }} />
                  </Section>
                </View>
              </PopIn>
            </If>
          </View>
        </Dialog>
      </>
    );
  }
  return (
    <Menu
      // The trigger sits at the foot of the sidebar: the menu always opens above it.
      placement="top"
      align="start"
      // Opening the account menu (settings, theme, language) on a phone hides the keyboard first.
      onOpenChange={(e) => { menuShown.set(e.open); if (e.open) Keyboard.dismiss(); }}
      offset={6}
      margin={8}
      // On a desktop the popup box carries the glass and its shadow, which a surface inside it would have clipped.
      popupStyle={touch ? surface() : menuBox(surface())}
      popupStartingStyle={touch ? undefined : menuEnter("top")}
      backdropClass="bg-scrim"
      trigger={
        <View role="button" testID="user-menu" accessibilityLabel={menuLabel()} hoverStyle={hovered()} style={triggerStyle()}>
          {triggerContent()}
        </View>
      }
    >
      <View>
      <View style={{ ...(touch ? {} : { minWidth: 254 }), flexDirection: "row", alignItems: "center", gap: touch ? 12 : 10, paddingHorizontal: m.padX, paddingTop: touch ? 12 : 6, paddingBottom: touch ? 24 : 7 }}>
        <View style={{ flex: 1, minWidth: 0, gap: touch ? 4 : 1 }}>
          <Text style={{ fontSize: m.name, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{account() || L("Account", "账户")}</Text>
          <If when={props.prefs.revealed() && email()}>
            <Text style={{ fontSize: m.mail, color: colors.muted, numberOfLines: 1 }}>{email()}</Text>
          </If>
        </View>
      </View>
      <If when={!touch}>{sep()}</If>
      <View style={touch ? { backgroundColor: group(), borderRadius: 12, borderCurve: "continuous" } : {}}>
        <MenuItem testID="mark-all-read" disabled={!props.reads.main().length} onSelect={props.reads.all} hoverStyle={menuRowHover()} activeStyle={menuRowHover()} disabledStyle={{ opacity: 0.4 }} style={row()}>
          {lead("check")}{label(L("Mark all as read", "全部已读"))}
        </MenuItem>
        <MenuItem testID="menu-memory" onSelect={props.onRules} hoverStyle={menuRowHover()} activeStyle={menuRowHover()} style={row()}>
          {lead("scroll")}{label(L("Memory", "记忆"))}
        </MenuItem>
        <MenuItem testID="settings" onSelect={props.onSettings} hoverStyle={menuRowHover()} activeStyle={menuRowHover()} style={row()}>
          {lead("settings")}
          {label(L("Settings…", "设置…"))}
          <If when={touch} else={<Text style={{ fontSize: 12, color: colors.faint }}>{keymap.label("mod+,")}</Text>}><Icon name="chevron" size={14} tint={colors.faint} /></If>
        </MenuItem>
        <Submenu offset={4}
          trigger={<View testID="menu-language" hoverStyle={menuRowHover()} activeStyle={menuRowHover()} style={row()}>
            {lead("globe")}
            {label(L("Language", "语言"))}
            <Text style={{ fontSize: m.value, color: colors.muted }}>{LANGS.find((l) => l.id === lang())?.label ?? "English"}</Text>
            <Icon name="chevron" size={touch ? 14 : 12} tint={colors.faint} />
          </View>}
          back={<View testID="menu-language-back" activeStyle={hovered()} style={row()}><Icon name="back" size={m.icon} tint={colors.muted} />{label(L("Back", "返回"))}</View>}>
          <PopIn side="right">
            <Each of={LANGS}>{(l) => radio(l().label, () => lang() === l().id, () => pickLang(l().id), `menu-lang-${l().id}`)}</Each>
          </PopIn>
        </Submenu>
      </View>
      <View style={touch ? { gap: 8, paddingTop: 16, paddingHorizontal: 4 } : { ...row(), height: 34 }}>
        <If when={!touch}>{lead(isDark() ? "moon" : "sun")}</If>
        <Text style={{ ...(touch ? { paddingHorizontal: 12 } : { flex: 1 }), fontSize: touch ? 14 : m.label, color: touch ? colors.muted : colors.text }}>{L("Appearance", "外观")}</Text>
        <View style={{ flexDirection: "row", gap: touch ? 4 : 2, padding: touch ? 4 : 2, borderRadius: touch ? 12 : 8, borderCurve: "continuous", backgroundColor: alpha(colors.text, 0.07) }}>
          {appearance("system", "sun-moon")}
          {appearance("light", "sun")}
          {appearance("dark", "moon")}
        </View>
      </View>
      </View>
    </Menu>
  );
}
