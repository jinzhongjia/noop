import { cleanup, computed, effect, Keyboard, openUrl, platform, Scroll, signal, Text, untracked, View, type Signal } from "nsh";
import { Menu } from "nsh/base";
import { isAvailable as hasWindow, titleBar } from "nsh/desktop";
import { L } from "../i18n";
import { alpha, Button, colors, Icon, IconButton, type IconName, menuBox, menuEnter, MenuPanel, menuPopup, MenuRow, radius, size, Spinner, touch } from "../ui";
import { surfaceEdge } from "../ui/chrome";
import { docTitle } from "../files";
import { stripFrontMatter } from "../hub";
import { hubFetch } from "../demo";
import { wideTables } from "../markdown";
import { Rich, type RichEnv } from "../markdown/Rich";

/** The report open in the chat's reader pane: one at a time, shared by every file card in the timeline. */
export type DocRef = { src: string; name: string; at?: string };
/** Report bodies already fetched, so reopening or switching back is instant. Bounded, newest kept; a failed one loads again when reopened or retried. */
export type DocBody = { text: string | null; error: string };
const DOC_CACHE_MAX = 16;
/** Report titles (first `# ` heading) for the reader's list, bounded LRU; at most a few titles load at once. */
const DOC_TITLES_MAX = 128;
const TITLE_FETCH_MAX = 4;
const TITLE_PREFETCH_MAX = 24;

export function createDocs() {
  const reading = signal<DocRef | null>(null);
  /** The page the reader belongs to (a channel or a task); a report opened on one page never shows on another. */
  const readerAt = signal("");
  /** The reader's report list is folded away to give the text the whole pane; kept for the session. */
  const docListShut = signal(false);
  const docCache = new Map<string, Signal<DocBody>>();
  const docTitles = new Map<string, Signal<string | null>>();
  const titleTried = new Set<string>();
  const titleQueue: string[] = [];
  const titleQueued = new Set<string>();
  let titleFetches = 0;
  let titlePrefetchCount = 0;
  let titleGen = 0;
  function clear() {
    docCache.clear();
    docTitles.clear();
    titleTried.clear();
    titleGen++;
    titlePrefetchCount = 0;
    titleQueue.length = 0;
    titleQueued.clear();
    reading.set(null);
  }
  function loadDoc(src: string, body: Signal<DocBody>) {
    body.set({ text: null, error: "" });
    void hubFetch(src)
      .then(async (r) => {
        if (!r.ok) return body.set({ text: null, error: r.status === 404 ? L("This file has expired.", "这个文件已过期。") : L(`Couldn’t load (${r.status})`, `读取失败（${r.status}）`) });
        const text = stripFrontMatter(await r.text());
        noteTitle(src, text);
        body.set({ text, error: "" });
      })
      .catch(() => {
        body.set({ text: null, error: L("Can’t reach the server", "连不上服务器") });
      });
  }
  function touchDocTitle(src: string, sig: Signal<string | null>) {
    docTitles.delete(src);
    docTitles.set(src, sig);
    while (docTitles.size > DOC_TITLES_MAX) {
      const oldest = docTitles.keys().next().value!;
      docTitles.delete(oldest);
      titleTried.delete(oldest);
    }
  }
  function noteTitle(src: string, text: string) {
    const t = docTitle(text);
    const hit = docTitles.get(src);
    if (hit) { hit.set(t); touchDocTitle(src, hit); }
    else touchDocTitle(src, signal(t));
  }
  function pumpTitles() {
    while (titleFetches < TITLE_FETCH_MAX && titleQueue.length) {
      const src = titleQueue.shift()!;
      const gen = titleGen;
      titleQueued.delete(src);
      titleFetches++;
      void hubFetch(src)
        .then(async (r) => { if (r.ok && gen === titleGen) noteTitle(src, stripFrontMatter(await r.text())); })
        .catch(() => {})
        .finally(() => { titleFetches--; if (titleQueue.length) setTimeout(pumpTitles, 0); });
    }
  }
  function requestTitle(src: string) {
    if (titleQueued.has(src) || titleTried.has(src)) return;
    if (titlePrefetchCount >= TITLE_PREFETCH_MAX) return; // a huge report list does not fan out requests; opening a report loads its title
    titleTried.add(src);
    titlePrefetchCount++;
    titleQueued.add(src);
    titleQueue.push(src);
    setTimeout(pumpTitles, 0); // lazy: let the list paint before fetching headings
  }
  /** A report's title, fetched at most once when it is first listed; null until known or when it has no heading. */
  function titleOf(src: string): string | null {
    const existing = docTitles.get(src);
    if (existing) {
      touchDocTitle(src, existing);
      return existing();
    }
    const hit = signal<string | null>(null);
    touchDocTitle(src, hit);
    const cached = docCache.get(src);
    const text = cached && untracked(cached).text;
    if (text != null) hit.set(docTitle(text));
    else requestTitle(src);
    return hit();
  }
  function docBody(src: string) {
    const hit = docCache.get(src);
    if (hit) {
      docCache.delete(src);
      docCache.set(src, hit);
      if (untracked(hit).error) loadDoc(src, hit);
      return hit;
    }
    const body = signal<DocBody>({ text: null, error: "" });
    docCache.set(src, body);
    while (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value!);
    loadDoc(src, body);
    return body;
  }
  function retryDoc(src: string, body: Signal<DocBody>) {
    if (!docCache.has(src)) {
      docCache.set(src, body);
      while (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value!);
    }
    loadDoc(src, body);
  }
  return { reading, readerAt, docListShut, clear, loadDoc, titleOf, docBody, retryDoc };
}
export type Docs = ReturnType<typeof createDocs>;

export function PastedDoc(props: { name: string; size: number }) {
  return (
    <View testID="pasted-doc" accessibilityLabel={props.name} style={{ width: props.size, height: props.size, borderRadius: radius.inset, borderCurve: "continuous", borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: "center", justifyContent: "center", gap: 3 }}>
      <Icon name="document" size={18} tint={colors.muted} />
    </View>
  );
}

export function DocAttachment(props: { src: string; name: string; testID?: string; docs: Docs }) {
  const active = () => props.docs.reading()?.src === props.src && props.docs.reading()?.at === props.docs.readerAt();
  const stem = () => props.name.replace(/\.(md|markdown)$/i, "");
  return (
    <View
      testID={props.testID ?? "doc-attachment"}
      role="button"
      accessibilityLabel={L(`Open ${props.name}`, `打开 ${props.name}`)}
      accessibilityState={{ selected: active() }}
      onPress={() => props.docs.reading.set(active() ? null : { src: props.src, name: props.name, at: props.docs.readerAt() })}
      hoverStyle={active() ? undefined : { backgroundColor: alpha(colors.text, 0.07) }}
      style={{
        flexDirection: "row", alignItems: "center", gap: 10, width: 480, maxWidth: "100%", paddingVertical: 8, paddingHorizontal: 10,
        borderRadius: radius.inset, borderCurve: "continuous", cursor: "pointer",
        backgroundColor: active() ? alpha(colors.info, 0.08) : alpha(colors.text, 0.04),
      }}
    >
      <Icon name="document" size={18} tint={active() ? colors.info : colors.muted} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={{ fontSize: 14, lineHeight: 19, fontWeight: "600", color: colors.text, numberOfLines: 2 }}>{stem()}</Text>
        <Text style={{ fontSize: 12, lineHeight: 16, color: active() ? colors.info : colors.faint }}>
          {active() ? L("Markdown · Reading", "Markdown · 正在阅读") : L("Markdown · Report", "Markdown · 报告")}
        </Text>
      </View>
      <Icon name="chevron" size={14} tint={active() ? colors.info : colors.faint} />
    </View>
  );
}

export const releaseKeyboard = () => { if (platform.os === "macos") Keyboard.dismiss(); };

export const DOC_SCALES = [0.875, 1, 1.125, 1.25, 1.4];
/** The reader's text column, its side padding included. */
const DOC_COLUMN = 760;
/** The most a wide table reaches past the text on each side, so on a very wide window it still belongs to the text. */
const DOC_TABLE_ROOM = 200;
/** The narrowest reader that also lists recent reports: a 220pt list plus room for the text. */
const DOC_LIST_MIN_PANE = 600;
/** A report's day in the switcher: "12-01 14:05". */
export const docDay = (ts: string) => { const d = new Date(ts); const p = (n: number) => String(n).padStart(2, "0"); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

/**
 * The report reader, with its own text zoom. A report in a message opens it in a dialog over the window (`dialog`, a
 * sheet on phones) that closes with Escape, a press beside it or its close button; the Reports page (`page`) shows it
 * inline beside the list of every report, with no close or maximize button.
 */
export function DocPane(props: { doc: DocRef; wide: boolean; mode?: "dialog" | "page"; expanded?: boolean; onExpand?: () => void; onClose?: () => void; /** Reports to switch between, newest first. */ docs?: (DocRef & { ts: string })[]; onPick?: (d: DocRef) => void; /** The pane's width. */ width?: number; store: Docs; env: RichEnv }) {
  const others = () => props.docs ?? [];
  // the list beside the text only while the text keeps a reading width; narrower, the title switches reports
  const listable = () => props.wide && others().length > 1 && (props.width ?? Infinity) >= DOC_LIST_MIN_PANE;
  const listed = () => listable() && !props.store.docListShut();
  const at = () => others().findIndex((d) => d.src === props.doc.src);
  // older is further down the list; the buttons wrap at neither end
  const go = (by: number) => { const i = at() + by; const d = others()[i]; if (i >= 0 && d) props.onPick?.(d); };
  // maximized, the dialog fills the window and its bar shares the row with the window controls (traffic lights on the
  // left on macOS, caption buttons on the right on Windows and Linux): keep the buttons clear of them
  const edge = () => hasWindow && props.mode === "dialog" && !!props.expanded;
  const step = signal(1);
  const padding = () => (props.wide ? 28 : 20);
  // looked up once per report, so a re-render never fetches again by itself
  const cell = computed(() => { const src = props.doc.src; return untracked(() => props.store.docBody(src)); });
  const body = () => cell()();
  // a switch shows the new title and a loading line at once; the report's text renders on the next frame, so a long
  // report never holds up the click
  const shown = signal("");
  effect(() => {
    const src = props.doc.src;
    const t = setTimeout(() => shown.set(src), 16);
    cleanup(() => clearTimeout(t));
  });
  // only a report with a table takes the classes: TextView lays a very long list out in full when it has any
  const tables = () => (/\||<table/i.test(body().text ?? "") ? wideTables(DOC_COLUMN, padding(), DOC_TABLE_ROOM) : undefined);
  const ready = () => shown() === props.doc.src && body().text !== null;
  const btn = (p: { id: string; icon: IconName; label: string; on?: boolean; disabled?: boolean; pop?: boolean; onPress: () => void }) => (
    <IconButton testID={p.id} icon={p.icon} label={p.label} size="sm" selected={p.on} disabled={p.disabled} pop={p.pop} onPress={p.onPress} />
  );
  return (
    <View testID="doc-reader" style={{ flex: 1, minWidth: 0, backgroundColor: colors.background }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, height: size.bar, paddingLeft: 14 + (edge() ? titleBar().left : 0), paddingRight: 8 + (edge() ? titleBar().right : 0), borderBottomWidth: 0.5, borderColor: surfaceEdge(), backgroundColor: colors.background }}>
        <If when={listable()} else={<Icon name="document" size={16} tint={colors.muted} />}>
          {btn({ id: "doc-list-toggle", icon: "contents", label: props.store.docListShut() ? L("Show report list", "显示报告列表") : L("Hide report list", "隐藏报告列表"), pop: false, onPress: () => props.store.docListShut.set(!props.store.docListShut()) })}
        </If>
        <If when={!listed() && others().length > 1} else={
          <Text testID="doc-title" style={{ flex: 1, minWidth: 0, marginLeft: 8, marginRight: 6, fontSize: 13.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{props.doc.name}</Text>
        }>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", marginLeft: 4, marginRight: 6 }}>
            <Menu
              align="start"
              offset={4}
              margin={8}
              popupStyle={touch ? menuPopup() : { ...menuBox(), maxWidth: 420, maxHeight: 420 }}
              popupStartingStyle={touch ? undefined : menuEnter("bottom")}
              trigger={
                <View role="button" testID="doc-switch" accessibilityLabel={L("Recent reports", "最近的报告")} hoverStyle={{ backgroundColor: alpha(colors.text, 0.05) }}
                  style={{ flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, height: 28, paddingHorizontal: 6, borderRadius: radius.control, cursor: "pointer" }}>
                  <Text testID="doc-title" style={{ flexShrink: 1, minWidth: 0, fontSize: 13.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{props.doc.name}</Text>
                  <Icon name="chevron-down" size={13} tint={colors.faint} />
                </View>
              }
            >
              <MenuPanel>
                {others().map((r) => { const d = () => r; return (
                    <MenuRow testID="doc-switch-item" icon={d().src === props.doc.src ? "check" : "document"} onSelect={() => props.onPick?.(d())}>
                      <Text style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontSize: 13.5, color: colors.text, fontWeight: d().src === props.doc.src ? "600" : "400" }}>{props.store.titleOf(d().src) ?? d().name}</Text>
                      <Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{docDay(d().ts)}</Text>
                    </MenuRow>
                ); })}
              </MenuPanel>
            </Menu>
          </View>
        </If>
        <If when={others().length > 1}>
          {btn({ id: "doc-newer", icon: "chevron-up", label: L("Newer report", "较新的报告"), disabled: at() <= 0, onPress: () => go(-1) })}
          {btn({ id: "doc-older", icon: "chevron-down", label: L("Older report", "较早的报告"), disabled: at() < 0 || at() >= others().length - 1, onPress: () => go(1) })}
        </If>
        {btn({ id: "doc-zoom-out", icon: "zoom-out", label: L("Smaller text", "缩小文字"), disabled: step() === 0, onPress: () => step.set(Math.max(0, step() - 1)) })}
        <Text testID="doc-scale" style={{ width: 36, textAlign: "center", fontSize: 11.5, fontVariant: ["tabular-nums"], color: colors.faint }}>{`${Math.round(DOC_SCALES[step()] * 100)}%`}</Text>
        {btn({ id: "doc-zoom-in", icon: "zoom-in", label: L("Larger text", "放大文字"), disabled: step() === DOC_SCALES.length - 1, onPress: () => step.set(Math.min(DOC_SCALES.length - 1, step() + 1)) })}
        {/* the hub serves Markdown as an attachment (cloud/src/uploads.ts), so opening the file saves it */}
        {btn({ id: "doc-download", icon: "download", label: L("Download", "下载"), onPress: () => void openUrl(props.doc.src).catch(() => {}) })}
        <If when={props.wide && props.mode !== "page" && props.onExpand}>
          {btn({ id: "doc-expand", icon: props.expanded ? "minimize" : "maximize", label: props.expanded ? L("Restore reader", "还原阅读栏") : L("Maximize reader", "放大阅读栏"), on: props.expanded, pop: false, onPress: () => props.onExpand?.() })}
        </If>
        <If when={props.mode !== "page"}>
          {btn({ id: "doc-close", icon: "close", label: L("Close reader", "关闭阅读栏"), onPress: () => props.onClose?.() })}
        </If>
      </View>
      <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
      <If when={listed()}>
        {/* every recent report stays listed beside the text, so switching is one click */}
        <Scroll testID="doc-list" style={{ width: 220, flexShrink: 0, borderRightWidth: 0.5, borderColor: surfaceEdge() }}>
          <View style={{ padding: 6, gap: 1 }}>
            {others().map((r) => { const d = () => r; const on = () => d().src === props.doc.src; return (
              <View role="button" testID="doc-list-item" accessibilityLabel={props.store.titleOf(d().src) ?? d().name} onPress={() => { if (!on()) props.onPick?.(d()); }}
                hoverStyle={{ backgroundColor: alpha(colors.text, 0.05) }}
                style={{ gap: 2, paddingHorizontal: 8, paddingVertical: 6, borderRadius: radius.control, cursor: "default", backgroundColor: on() ? alpha(colors.text, 0.08) : "transparent" }}>
                <Text style={{ fontSize: 13, color: colors.text, fontWeight: on() ? "600" : "400", numberOfLines: 2 }}>{props.store.titleOf(d().src) ?? d().name}</Text>
                <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{docDay(d().ts)}</Text>
              </View>
            ); })}
          </View>
        </Scroll>
      </If>
      <Scroll class="@container" style={{ flex: 1 }} onTouchStartCapture={releaseKeyboard}>
        <View selectable style={{ width: "100%", maxWidth: DOC_COLUMN, alignSelf: "center", gap: 12, paddingHorizontal: padding(), paddingTop: 28, paddingBottom: 48 }}>
          <If when={ready()} else={
            <View style={{ gap: 10, alignItems: "flex-start" }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <If when={!body().error}><Spinner size={12} tint={colors.faint} /></If>
                <Text testID="doc-status" style={{ fontSize: 14, color: body().error ? colors.danger : colors.faint }}>{body().error || L("Loading…", "读取中…")}</Text>
              </View>
              <If when={body().error}>
                <Button label={L("Retry", "重试")} onPress={() => props.store.retryDoc(props.doc.src, cell())} testID="doc-retry" />
              </If>
            </View>
          }>
            <Rich env={props.env} text={body().text ?? ""} scale={DOC_SCALES[step()]} report classes={tables()} />
          </If>
        </View>
      </Scroll>
      </View>
    </View>
  );
}

/**
 * The Reports page, under the main chat in the sidebar: every Markdown report the team attached to a message, newest
 * first. Wide, the list sits beside the open report (the newest until another is picked); narrow, it is the whole page
 * and a report opens in the reader dialog or sheet.
 */
export function ReportsPage(props: { docs: (DocRef & { ts: string })[]; wide: boolean; width: number; onOpen: (d: DocRef) => void; store: Docs; env: RichEnv }) {
  const picked = signal<string | null>(null);
  const current = () => props.docs.find((d) => d.src === picked()) ?? props.docs[0];
  return (
    <View testID="reports" style={{ flex: 1, minWidth: 0 }}>
      <If when={props.docs.length} else={
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 6 }}>
          <Icon name="document" size={22} tint={colors.faint} />
          <Text testID="reports-empty" style={{ fontSize: 14, color: colors.muted, textAlign: "center" }}>{L("No reports yet", "还没有报告")}</Text>
          <Text style={{ fontSize: 12.5, color: colors.faint, textAlign: "center" }}>{L("Markdown reports the team attaches to messages are listed here.", "成员附在消息里的 Markdown 报告会列在这里。")}</Text>
        </View>
      }>
        <If when={props.wide} else={
          <Scroll testID="reports-list" style={{ flex: 1 }}>
            <View style={{ padding: 8, gap: 1 }}>
              {props.docs.map((r) => { const d = () => r; return (
                <View role="button" testID="reports-item" accessibilityLabel={props.store.titleOf(d().src) ?? d().name} onPress={() => props.onOpen(d())}
                  hoverStyle={{ backgroundColor: alpha(colors.text, 0.05) }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, paddingVertical: 10, borderRadius: radius.control }}>
                  <Icon name="document" size={17} tint={colors.muted} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 2 }}>{props.store.titleOf(d().src) ?? d().name}</Text>
                    <Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{docDay(d().ts)}</Text>
                  </View>
                  <Icon name="chevron" size={14} tint={colors.faint} />
                </View>
              ); })}
            </View>
          </Scroll>
        }>
          <DocPane mode="page" doc={current()!} wide docs={props.docs} width={props.width} onPick={(d) => picked.set(d.src)} store={props.store} env={props.env} />
        </If>
      </If>
    </View>
  );
}
