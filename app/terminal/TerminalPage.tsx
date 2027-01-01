import { cleanup, effect, platform, Scroll, signal, Storage, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { Button, colors, Indicator, SettingsChoices as Choices } from "../ui";
import { L } from "../i18n";
import { openSocket } from "../demo";
import type { Hub } from "../net/hub-client";
import { TermSession, TERM_BG, TERM_FG, termColor, type TermSocket } from "../term-client";
import { keyToBytes } from "../term-keys";

const MONO = "monospace";

/** The pages of the stack: the channel, what the sidebar opens, and settings with the pages it pushes on phones. */
const TERM_FONT_SIZE = "noop.term.fontSize", TERM_FONT_FAMILY = "noop.term.fontFamily";
const TERM_SIZES = [9, 28] as const;
const TERM_FONTS: [string, string][] = [["", ""], ["JetBrains Mono", "JetBrains Mono"], ["Fira Code", "Fira Code"], ["Cascadia Code", "Cascadia Code"], ["SF Mono", "SF Mono, Menlo"], ["Menlo", "Menlo"], ["Consolas", "Consolas"]];
export const TERM_HINT = () => L("Kept on this device only: set it on each client and in the browser you use. A font that is not installed here falls back to the system monospace.", "只保存在当前设备：每个客户端、每个浏览器各自设置。本机没装的字体会退回系统等宽字体。");

/**
 * The terminal's font is a setting of the device that shows it (Settings → Terminal): the page reads these two signals, and the
 * page itself has no font controls. Loaded once from this device's storage.
 */
export function createTerminalState() {
  const fontSize = signal(13), fontFamily = signal("");
  let termPrefsLoaded = false;
  // a value picked before the first storage read finished wins over the stored one
  let termSizeTouched = false, termFamilyTouched = false;
  function loadPrefs() {
    if (termPrefsLoaded) return;
    termPrefsLoaded = true;
    void Promise.all([Storage.getItem(TERM_FONT_SIZE), Storage.getItem(TERM_FONT_FAMILY)]).then(([sz, fam]) => {
      const n = Number(sz);
      if (!termSizeTouched && n >= TERM_SIZES[0] && n <= TERM_SIZES[1]) fontSize.set(Math.round(n));
      if (!termFamilyTouched && fam) fontFamily.set(fam);
    }).catch(() => {});
  }
  const setFontSize = (n: number) => { n = Math.max(TERM_SIZES[0], Math.min(TERM_SIZES[1], Math.round(n))); termSizeTouched = true; fontSize.set(n); void Storage.setItem(TERM_FONT_SIZE, String(n)); };
  const setFontFamily = (v: string) => { termFamilyTouched = true; fontFamily.set(v); void Storage.setItem(TERM_FONT_FAMILY, v); };
  /** The id of the shell this device last opened on a machine, kept so the page finds it again (the machine keeps shells running). */
  const termIds = new Map<string, string>();
  /** The machine's own shell keeps `noop.term.id.<machine>`; a task's shell has its own id, so opening one never replaces the other. */
  const termKey = (host: string, task = "") => `noop.term.id.${host}${task ? `.${task}` : ""}`;
  function termIdFor(host: string, task = ""): () => Promise<string> {
    const key = termKey(host, task);
    return async () => {
      let id = termIds.get(key) ?? (await Storage.getItem(key)) ?? "";
      if (!/^[0-9a-f]{32}$/.test(id)) id = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join(""); // a name for the owner's own shell, not a secret: the Worker only lets the owner's login ask for it
      termIds.set(key, id);
      void Storage.setItem(key, id);
      return id;
    };
  }
  return { fontSize, fontFamily, loadPrefs, setFontSize, setFontFamily, termIdFor };
}
export type TerminalState = ReturnType<typeof createTerminalState>;

/** Settings → Terminal: the font, from a few common ones or any name typed below. */
export function TermFontChoices(props: { term: TerminalState }) {
  props.term.loadPrefs();
  const custom = () => !TERM_FONTS.some((f) => f[1] === props.term.fontFamily());
  // what the user is typing: kept apart from the preset match, so passing through a preset name ("Menlo" on the way to "Menlo Regular") does not blank the field
  const draft = signal<string | null>(null);
  return (
    <>
      <Choices
        label={L("Terminal font", "终端字体")}
        choices={TERM_FONTS.map(([name, value]) => ({ id: value, label: name || L("System monospace", "系统等宽字体"), testID: `term-font-${(name || "default").replace(/\s+/g, "-").toLowerCase()}` }))}
        selected={custom() ? null : props.term.fontFamily()}
        onPick={(v) => { draft.set(null); props.term.setFontFamily(v); }}
      />
      <View style={{ paddingHorizontal: 14, paddingVertical: 8 }}>
        <Input
          autoComplete="off" autoCorrect={false} autoCapitalize="none" testID="term-font-family"
          accessibilityLabel={L("Other font", "其他字体")} placeholder={L("Other font name, e.g. Iosevka", "其他字体名，如 Iosevka")}
          value={draft() ?? (custom() ? props.term.fontFamily() : "")} onChange={({ value }) => { draft.set(value); props.term.setFontFamily(value); }}
          style={{ fontFamily: props.term.fontFamily().trim() || MONO, fontSize: 14, color: colors.text }}
        />
      </View>
    </>
  );
}

/** Settings → Terminal: the size, with a live sample in the chosen font. */
export function TermFontSize(props: { term: TerminalState }) {
  props.term.loadPrefs();
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Button testID="term-font-smaller" label="A−" variant="secondary" size="sm" accessibilityLabel={L("Smaller text", "字体变小")} disabled={props.term.fontSize() <= TERM_SIZES[0]} onPress={() => props.term.setFontSize(props.term.fontSize() - 1)} />
        <Text testID="term-font-size" style={{ fontSize: 14, color: colors.text, minWidth: 32, textAlign: "center" }}>{props.term.fontSize()}</Text>
        <Button testID="term-font-larger" label="A+" variant="secondary" size="sm" accessibilityLabel={L("Larger text", "字体变大")} disabled={props.term.fontSize() >= TERM_SIZES[1]} onPress={() => props.term.setFontSize(props.term.fontSize() + 1)} />
      </View>
      <View style={{ backgroundColor: TERM_BG, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }}>
        <Text style={{ fontFamily: props.term.fontFamily().trim() || MONO, fontSize: props.term.fontSize(), lineHeight: Math.round(props.term.fontSize() * 1.35), color: TERM_FG, numberOfLines: 2 }}>{"~ $ ls -la\ndrwxr-xr-x  noop  0Ol1 {}[]<>"}</Text>
      </View>
    </View>
  );
}

/**
 * A shell in the machine's Home folder (cloud/src/term.ts, src/term.ts). The Worker asks for a fresh 2FA code each time; the
 * keys go to the shell as typed (`captureKeys="all"`), and a phone, which has no key events for its soft keyboard, types
 * into the line below and sends it with Return.
 */
export function TerminalPage(props: { hub: Hub; host: string; task?: string; repo?: string; wide: boolean; term: TerminalState }) {
  const tick = signal(0);
  const st = () => (tick(), session.state);
  const session = new TermSession({
    api: (m, p, b) => props.hub.api(m, p, b),
    wsBase: props.hub.cfg.url, token: props.hub.cfg.token,
    open: (u) => openSocket(u) as unknown as TermSocket,
    changed: () => tick.update((n) => n + 1),
    term: props.term.termIdFor(props.host, props.task),
  });
  cleanup(() => session.close()); // leaving the page only detaches: the shell keeps running on the machine
  const totp = signal("");
  const line = signal("");
  const history = signal(false);
  // font: Settings → Terminal, kept on this device
  props.term.loadPrefs();
  const fontSize = props.term.fontSize, fontFamily = props.term.fontFamily;
  let bounds = { width: 0, height: 0 };
  const cell = () => ({ w: fontSize() * 0.6, h: Math.round(fontSize() * 1.31) });
  const fit = () => { if (bounds.width) session.resize((bounds.width - 24) / cell().w, (bounds.height - 16) / cell().h); };
  effect(() => { fontSize(); fontFamily(); untracked(fit); });
  const family = () => fontFamily().trim() || MONO;
  // Soft-keyboard devices (phones, small windows) send no key events: they get the key row and the line below. Desktops type into the screen itself.
  const helper = () => !props.wide || platform.os === "ios" || platform.os === "android";
  const target = props.task ? { task: props.task, ...(props.repo ? { repo: props.repo } : {}) } : {};
  const start = () => { const c = untracked(totp).trim(); totp.set(""); void session.start(props.host, c, target); };
  // Opening the page goes straight to the shell (the Worker only asks for a code when the last one is older than its grace
  // period; then the field below appears). A shell still running from last time comes back with its screen.
  void session.start(props.host, "", target);
  const key = (e: { key: string; modifiers: { control: boolean; alt: boolean; shift: boolean; platform: boolean } }) => {
    const b = keyToBytes({ key: e.key, ctrl: e.modifiers.control, alt: e.modifiers.alt, shift: e.modifiers.shift, meta: e.modifiers.platform }, session.screen.appCursor);
    if (b != null) session.input(b);
  };
  const quick: [string, string][] = [["Esc", "\x1b"], ["Tab", "\t"], ["^C", "\x03"], ["^D", "\x04"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"]];
  return (
    <View style={{ flex: 1, gap: 8, padding: props.wide ? 16 : 8 }}>
      <If when={st() === "closed" || st() === "idle"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Input
            autoComplete="off" autoCorrect={false} testID="term-totp" keyboardType="number-pad" maxLength={6}
            accessibilityLabel={L("2FA code", "两步验证码")} placeholder={L("2FA code", "两步验证码")}
            value={totp()} onChange={({ value }) => totp.set(value)} onSubmit={start}
            style={{ width: 140, fontFamily: MONO, fontSize: 15, color: colors.text }}
          />
          <Button testID="term-open" label={st() === "closed" && session.error ? L("Reconnect", "重新连接") : L("Open terminal", "打开终端")} variant="primary" onPress={start} />
          <If when={(tick(), session.error)}>
            <Text style={{ fontSize: 13, color: colors.muted, flexShrink: 1 }}>{session.error}</Text>
          </If>
        </View>
      </If>
      <Text testID="term-where" style={{ fontSize: 13, color: colors.muted, fontFamily: MONO }}>
        {(tick(), [props.host, props.task ? L(`Task ${props.task}`, `任务 ${props.task}`) : "", session.dir, session.fellBack ? L("(not found or not allowed: opened in Home)", "（找不到或不在允许范围：已在 Home 打开）") : ""].filter(Boolean).join(" · "))}
      </Text>
      <If when={st() === "live"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <Indicator status="online" />
          <Text style={{ flex: 1, fontSize: 13, color: colors.muted, numberOfLines: 1 }}>{props.host}</Text>
          <Button testID="term-history" label={history() ? L("Screen", "屏幕") : L("History", "历史")} variant="ghost" size="sm" onPress={() => history.set(!history())} />
          <Button testID="term-kill" label={L("End shell", "结束 shell")} variant="ghost" size="sm" onPress={() => session.kill()} />
        </View>
      </If>
      <View
        focusable captureKeys="all" testID="term-screen"
        onKeyDown={key}
        onLayout={({ bounds: b }) => { bounds = { width: b.size.width, height: b.size.height }; fit(); }}
        style={{ flex: 1, backgroundColor: TERM_BG, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8, overflow: "hidden" }}
      >
        <If
          when={!history()}
          else={
            <Scroll testID="term-history-view" style={{ flex: 1 }} contentStyle={{ paddingBottom: 8 }}>
              <Each of={(tick(), session.screen.rows())} key="index">
                {(row) => (
                  <Text style={{ fontFamily: family(), fontSize: fontSize(), lineHeight: cell().h, color: TERM_FG, numberOfLines: 1 }}>
                    {row().length ? row().map((r, ri) => (
                      <Text key={ri} style={{ color: termColor(r.inverse ? (r.bg ?? 0) : r.fg) ?? (r.inverse ? TERM_BG : TERM_FG), backgroundColor: termColor(r.inverse ? (r.fg ?? 7) : r.bg) ?? (r.inverse ? TERM_FG : undefined), fontWeight: r.bold ? "700" : "400", fontStyle: r.italic ? "italic" : "normal", opacity: r.dim ? 0.6 : 1, textDecorationLine: r.underline ? "underline" : "none" }}>{r.text}</Text>
                    )) : " "}
                  </Text>
                )}
              </Each>
            </Scroll>
          }
        >
          <Each of={(tick(), session.screen.visible())} key="index">
            {(row, i) => (
              <View style={{ position: "relative", flexDirection: "row" }}>
                <Text style={{ fontFamily: family(), fontSize: fontSize(), lineHeight: cell().h, color: TERM_FG, numberOfLines: 1 }}>
                  {row().length ? row().map((r, ri) => (
                    <Text key={ri} style={{ color: termColor(r.inverse ? (r.bg ?? 0) : r.fg) ?? (r.inverse ? TERM_BG : TERM_FG), backgroundColor: termColor(r.inverse ? (r.fg ?? 7) : r.bg) ?? (r.inverse ? TERM_FG : undefined), fontWeight: r.bold ? "700" : "400", fontStyle: r.italic ? "italic" : "normal", opacity: r.dim ? 0.6 : 1, textDecorationLine: r.underline ? "underline" : "none" }}>{r.text}</Text>
                  )) : " "}
                </Text>
                <If when={st() === "live" && session.screen.cursor.visible && session.screen.cursor.y === i()}>
                  <View testID="term-cursor" style={{ position: "absolute", left: session.screen.cursor.x * cell().w, top: 0, width: cell().w, height: cell().h, backgroundColor: TERM_FG, opacity: 0.55, pointerEvents: "none" }} />
                </If>
              </View>
            )}
          </Each>
        </If>
      </View>
      <If when={st() === "live" && helper()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Each of={quick} key="index">{(q) => <Button label={q()[0]} variant="secondary" size="sm" onPress={() => session.input(session.screen.appCursor && /^\x1b\[[A-D]$/.test(q()[1]) ? q()[1].replace("[", "O") : q()[1])} />}</Each>
          <Input
            autoComplete="off" autoCorrect={false} autoCapitalize="none" testID="term-line"
            accessibilityLabel={L("Type here and press Return", "在此输入，回车发送")} placeholder={L("Type here, Return sends", "在此输入，回车发送")}
            value={line()} onChange={({ value }) => line.set(value)} onSubmit={() => { session.input(untracked(line) + "\r"); line.set(""); }}
            style={{ flex: 1, minWidth: 160, fontFamily: MONO, fontSize: 14, color: colors.text }}
          />
        </View>
      </If>
    </View>
  );
}
