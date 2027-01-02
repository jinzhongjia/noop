import { cleanup, computed, createAnimatedValue, createMotion, effect, host, keyboardFrame, keymap, Keyboard, LayoutAnimation, lifecycle, List, Notifications, Overlay, platform, reduceMotion, safeArea, signal, Text, untracked, View, windowSize } from "nsh";
import type { ListRef, Signal, ViewStyle } from "nsh";
import { Button as BaseButton, Dialog, NavPage, NavStack, Sheet, Toast, ToastStack, createNavStack } from "nsh/base";
import { currentWindow, isAvailable as hasWindow, titleBar } from "nsh/desktop";
import { L, lang } from "../i18n";
import { alpha, Button, colors, corner, glass, hovered, Icon, IconButton, Indicator, iosGlass, isDark, Kbd, menuGlass, radius, size, Spinner, tints, touch } from "../ui";
import { Mark } from "../ui/brand";
import { noBackdropBlur } from "../ui/glass";
import { starColor, starLabel } from "../ui/star";
import { desktopChrome, paneGlass, READER_WIDTH, sidebarInset, surfaceEdge, windowMaterial } from "../ui/chrome";
import { MediaViewer } from "../ui/media-viewer";
import { chatScreen } from "../analytics";
import { dialogLayer, layers } from "../layers";
import { SettingsToast } from "../settings-toast";
import { createTimelineWindow } from "../timeline";
import { notificationFor, type NotifyRules } from "../notify";
import {
  answeredIds, choicesOf, dayLabel, greeting, isAsk, mediaUrl, merge, rows,
  type HubEvent, type Row, type SettingsView, type TaskInfo,
} from "../hub";
import { isRead, isSettingsUpdate } from "../read";
import { badgeCount } from "../badge";
import { channelDigest } from "../channels";
import { attachmentName, isDoc, recentDocs } from "../files";
import { displayName } from "../identity";
import { isWide, IGNORE, Message, PRS_BOTH, SendStatusPill, shortGitHubRefs } from "./Message";
import { indexRefs, OwnerBubble, type Outgoing } from "./OwnerBubble";
import { createComposer, ComposerView } from "./Composer";
import { createRichEnv, EMPTY_REPOS, flatRepoName, reposIn, type RepoIndex } from "../markdown/Rich";
import { createDocs, DocPane, ReportsPage, type DocRef } from "../docs/DocReader";
import { createMessageReads } from "../state/reads";
import { createChannels } from "../state/channels";
import type { Hub } from "../net/hub-client";
import { type Config, type Prefs, hostCall, systemHeader } from "../state/prefs";
import { createPush, createSettings, systemNotifications, type NotifyState } from "../settings/settings-store";
import { TeamSettings } from "../settings/TeamSettings";
import { PhoneMember, PhoneNotify, PhoneRoutine, PhoneSettings, PhoneSettingsSection, phoneSectionTitle } from "../settings/PhoneSettings";
import { MachineDetail } from "../hosts/MachineDetail";
import { MachinesPage } from "../machines/MachinesPage";
import { cliName } from "../settings/AccountsSettings";
import logoDark from "../logo-dark.png";
import logoLight from "../logo-light.png";
import { createTerminalState, TerminalPage } from "../terminal/TerminalPage";
import { ChannelHeader, Sidebar } from "../shell/Sidebar";
import { HelpSheet } from "../shell/HelpSheet";
import { RulesList, RuleDoc } from "../rules/RulesPage";
import { TaskDetail } from "../tasks/TaskDetail";
import { TaskHistory } from "../tasks/TaskHistory";
import { CHANNEL_HEAD, type Folded, type TaskActs, since, toggleStar } from "../tasks/task-meta";
import { PrsPage } from "../prs/PrsPage";
import type { PrsBar, PrsHubBridge } from "../prs/PrCommon";
import { createPrMerge, PrMergeDialog, tellPrOp } from "../prs/merge";
import { forgetPrRows, type PrRowsHost } from "../prs/PrRows";
import { imageType, textDocName } from "../hub";
import type { TrayChat } from "../tray";
import type { MenuChat } from "../app-menu";
import { type Route, CHANNEL } from "./routes";
export type { Route } from "./routes";

/**
 * The phone sidebar's sheet: Liquid Glass, as the macOS sidebar. iOS 26 takes the bare material (`menuGlass`); Android 12+,
 * phone browsers and earlier iOS a tinted blur; where nothing is drawn behind (Android before 12) it stays the opaque sidebar color.
 * Only the edge away from the screen's side is rounded.
 */
const drawerGlass = (): ViewStyle => ({
  ...(platform.os === "ios" ? menuGlass(colors.sidebar, corner.sheet) : glass(colors.sidebar, corner.sheet)),
  // the conversation behind stays a blur of color, not lines of text between the rows (as the composer's glass)
  ...(iosGlass ? { backgroundColor: alpha(colors.sidebar, 0.78) } : {}),
  // Android's glass is a light frost in the dark appearance too, and in a phone's browser the dimmed page behind turns a
  // light sheet grey: a blur under a nearly opaque tint keeps the sheet the sidebar's color
  ...(platform.os !== "ios" ? { glassEffect: undefined, backgroundColor: alpha(colors.sidebar, noBackdropBlur ? 1 : 0.92) } : {}),
  borderTopLeftRadius: 0,
  borderBottomLeftRadius: 0,
  borderWidth: 0,
  boxShadow: iosGlass ? "none" : "0 0 32px rgba(0,0,0,0.12)",
});

/** The repositories whose PRs the team follows: what was saved, else what the primary reports. */
function configuredRepos(view: SettingsView | null): string[] {
  const saved = (view?.current?.github as { repos?: unknown } | undefined)?.repos;
  const reported = view?.effective?.github?.repos;
  const list: unknown[] = Array.isArray(saved) ? saved : Array.isArray(reported) ? reported : [];
  return [...new Set(list.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
}

export function Chat(props: { hub: Hub; prefs: Prefs; notify: NotifyState; onSwitchHub: (c: Config) => void; openRef?: string | null; onConnection: () => void; onDisconnect: () => void; onTray?: (chat: TrayChat | null) => void; onMenu?: (chat: MenuChat | null) => void }) {
  const hub = props.hub;
  const settings = createSettings(hub);
  const push = createPush(hub, settings.toast.show, props.notify);
  const reads = createMessageReads(hub);
  const channels = createChannels(hub, reads);
  const docs = createDocs();
  cleanup(docs.clear);
  const term = createTerminalState();
  const wide = isWide;
  const drawer = signal(false);
  const drawerDragging = signal(false);
  const drawerVisible = signal(false);
  let drawerHideTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(drawerHideTimer));
  const drawerX = createAnimatedValue(0);
  const drawerWidth = () => Math.min(size.sidebar + 16, windowSize().width * 0.86);
  const drawerTranslate = () => drawerX.interpolate({ inputRange: [0, drawerWidth()], outputRange: [0, drawerWidth()] });
  const animateDrawer = (open: boolean) => {
    if (reduceMotion()) drawerX.set(open ? drawerWidth() : 0);
    else drawerX.timing(open ? drawerWidth() : 0, { duration: 200, easing: "easeOut" });
  };
  effect(() => {
    if (wide()) return;
    const open = drawer();
    // Opening the sidebar is leaving the composer: hide the keyboard, as native apps do.
    if (open) Keyboard.dismiss();
    // A touch screen shows the sidebar as a sheet, which slides itself; the swipe that opened it starts over.
    if (touch) { if (!open) drawerX.set(0); return; }
    clearTimeout(drawerHideTimer);
    if (open) drawerVisible.set(true);
    else drawerHideTimer = setTimeout(() => drawerVisible.set(false), reduceMotion() ? 0 : 200);
    animateDrawer(open);
  });
  /** A swipe toward the edge on the phone sidebar's sheet closes it. */
  const sheetPanX = createAnimatedValue(0);
  const finishDrawerPan = (e: { cancelled: boolean; translation: { x: number } }) => {
    const wasOpen = untracked(drawer);
    const next = e.cancelled ? wasOpen : wasOpen ? e.translation.x > -45 : e.translation.x > 45;
    drawerDragging.set(false);
    if (next === wasOpen) animateDrawer(next);
    else drawer.set(next);
  };
  const sidebarOpen = signal(true);
  const setSidebarOpen = (open: boolean) => {
    if (open === untracked(sidebarOpen)) return;
    if (!reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(200, "easeInEaseOut"));
    sidebarOpen.set(open);
  };
  const help = signal(false);
  // The pages: the channel at the bottom, what the sidebar, a link or settings opened above it.
  const nav = createNavStack<Route>([CHANNEL]);
  const top = () => { const r = nav.routes(); return r[r.length - 1]; };
  // Any page change (settings, a task, back) takes the keyboard down with the input it served.
  let lastTop: Route | undefined;
  effect(() => { const t = top(); if (lastTop !== undefined && t !== lastTop) Keyboard.dismiss(); lastTop = t; });
  const onChannel = () => nav.routes().length === 1;
  /** The channel the conversation is narrowed to (a Slack-like topic), or null for the main chat. Same view, same composer. */
  const scope = signal<string | null>(null);
  effect(() => { const r = top(); docs.readerAt.set(r.name === "task" ? `task:${r.id}` : r.name === "channel" ? `channel:${scope() ?? ""}` : r.name); });
  const scoped = () => { const slug = scope(); return slug ? channels.list().find((c) => c.slug === slug) : undefined; };
  // Analytics: the page's kind only; a channel's slug, a task id or a doc path never leaves the device.
  effect(() => { const r = top(); chatScreen.set(r.name === "channel" ? (scope() ? "/channel" : "/chat") : r.name === "team" ? "/settings" : r.name === "settings" ? `/settings/${r.section}` : `/${r.name}`); });
  cleanup(() => chatScreen.set(null));
  const openScope = (slug: string | null) => { drawer.set(false); nav.popToRoot(); scope.set(slug); };
  // a channel's history beyond what this device holds; what is said there arrives live like the main chat's
  const channelFeed = signal<HubEvent[]>([]);
  effect(() => {
    const slug = scope();
    scoped()?.last_activity;
    if (!slug) { channelFeed.set([]); return; }
    void hub.api("GET", `/api/channels/feed?slug=${encodeURIComponent(slug)}`).then((r) => {
      if (untracked(scope) === slug && r?.ok && Array.isArray(r.data.events)) channelFeed.set(r.data.events as HubEvent[]);
    }).catch(() => {});
  });
  /** Shows a page over the channel, in place of the one shown (the sidebar's pages are siblings). */
  const show = (...routes: Route[]) => { drawer.set(false); nav.setRoutes([CHANNEL, ...routes]); };
  const accountTitle = (a: { cli: string; name: string; label?: string }) => a.label || (a.name && a.name !== "default" && a.name !== "api" ? a.name : cliName(a.cli));
  /** A task: from a machine's page it goes on top (back returns to the machine), else in place. */
  const openTask = (id: string) => {
    const t = untracked(top);
    if (t.name === "machines" || t.name === "host" || t.name === "tasks" || t.name === "prs" || t.name === "reports" || (t.name === "channel" && untracked(scope))) { drawer.set(false); nav.push({ name: "task", id }); }
    else show({ name: "task", id });
  };
  const prBridge: PrsHubBridge = {
    prs: hub.prs,
    configuredRepos: () => configuredRepos(settings.view()),
    events: hub.events,
    api: hub.api,
    onRefresh: hub.refreshPrs,
    onLoadPrs: hub.loadPrs,
    onLoadDetail: hub.loadPrDetail,
    onSendToTask: (taskId, text, act) => hub.send(text, taskId, [], true, undefined, undefined, act).then(() => {}),
    nameOf: displayName,
    pendingPrOps: hub.pendingPrOps,
    prOpSettled: hub.prOpSettled,
    onMarkPrOpPending: hub.markPrOpPending,
    onClearPrOpPending: hub.clearPrOpPending,
    onPatchPrOptimistic: hub.patchPrOptimistic,
    stars: { ready: hub.stars.ready, has: hub.stars.has, toggle: (t) => toggleStar(hub.stars, t) },
    onOpenTask: openTask,
    onOpenDocFile: (path) => nav.push({ name: "doc", path }),
    onOpenMediaDoc: (path, name) => docs.reading.set({ src: mediaUrl(hub.cfg.url, hub.cfg.token, path), name, at: docs.readerAt() }),
    mediaSrc: (path) => mediaUrl(hub.cfg.url, hub.cfg.token, path),
    onOpenDecision: (id) => { nav.popToRoot(); pick(id); },
    onOpenGithubSettings: () => {
      if (wide()) { settings.tab.set("github"); show({ name: "team" }); }
      else nav.push({ name: "settings", section: "github" });
    },
    onToast: settings.toast.show,
  };
  // Merging from a message: the same confirmation as on the PR's page, over the conversation.
  const prMerge = createPrMerge(prBridge);
  const openPrPage = (id: string) => { drawer.set(false); nav.push({ name: "pr", id }); };
  const prHost: PrRowsHost = {
    bridge: prBridge,
    onOpen: openPrPage,
    onMerge: (pr) => {
      prMerge.useDefaultMethod(pr);
      prMerge.confirm(pr);
      if (!pr.detailFetchedAt || pr.detailFetchedAt < pr.updatedAt) void hub.loadPrDetail(pr.repo, pr.number);
    },
  };
  effect(() => tellPrOp(prBridge));
  cleanup(forgetPrRows);
  let repoEpoch = 0;
  let repoKey = "";
  let repoIndex: RepoIndex = EMPTY_REPOS;
  const repos = computed(() => {
    const m = new Map<string, string>();
    for (const e of props.hub.events()) reposIn(`${e.text}\n${(e.options ?? []).join("\n")}`, m);
    const key = [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}\0${v}`).join("\n");
    if (key === repoKey) return repoIndex;
    repoKey = key;
    const byFlat = new Map<string, string>();
    for (const [k, v] of m) byFlat.set(flatRepoName(k), v);
    repoIndex = { byName: m, byFlat, version: ++repoEpoch };
    return repoIndex;
  });
  const tasksById = computed(() => {
    const s = props.hub.status();
    const m = new Map<string, TaskInfo>();
    for (const t of s?.recent ?? []) m.set(t.id, t);
    for (const t of s?.active ?? []) m.set(t.id, t);
    return m;
  });
  const refIndex = computed(() => indexRefs(props.hub.events()));
  const aboutContexts = computed(() => {
    const tasks = tasksById(), refs = refIndex();
    const m = new Map<string, string>();
    for (const [ref, entry] of refs) {
      const title = tasks.get(ref)?.title ?? "";
      m.set(ref, [title, ...entry.events.map((e) => e.text)].filter(Boolean).join("\n"));
    }
    return m;
  });
  const richEnv = createRichEnv({ openTask, taskState: (id) => tasksById().get(id)?.state, knownRepos: repos });
  /** A card being scrolled to (picked from the sidebar, a notification): entering the channel leaves the scroll to it. */
  let jumping: string | null = null;
  // Entering the channel (first load, back from a task or settings) shows the latest messages.
  effect(() => { if (onChannel() && !jumping) { atEnd.set(true); unseen.set(0); toEnd(); } });
  const outbox = signal<Outgoing[]>([]);
  const delivered = signal<Outgoing[]>([]);
  const atEnd = signal(true);
  /** The channel's head (name, goal, actions) has scrolled under the bar. */
  const headPassed = signal(false);
  const unseen = signal(0);
  const chosen = signal<string | null>(null);

  /** The timeline: the hub's events and the messages on their way. */
  const shown = computed(() => {
    const slug = scope();
    const outgoing = outbox().filter((o) => (o.channel ?? null) === slug).map((o) => ({
      id: o.id, ts: o.ts, from: "owner", kind: "owner" as const, text: o.text, ref: o.ref ?? undefined, channel: o.channel,
      attachments: o.files.length ? o.files.map((f) => f.preview) : undefined,
    }));
    if (slug) {
      const ch = untracked(scoped);
      const refs = scoped()?.refs ?? ch?.items.filter((i) => i.kind !== "report").map((i) => i.id) ?? [];
      return merge(channelDigest(merge(channelFeed(), hub.events()), refs, slug, Infinity), outgoing);
    }
    return merge(hub.events().filter((e) => !e.thread && !e.channel && !isSettingsUpdate(e)), outgoing);
  });
  // one answer state for every view: the owner may answer a card in the main chat that a channel also shows
  const answered = computed(() => answeredIds(merge(hub.events(), shown())));
  // every view's pending replies, not just this one's: the sidebar lists cards from all channels
  const answeredAll = computed(() => answeredIds([...hub.events(), ...[...outbox(), ...delivered()].map((o) => ({ id: o.id, ts: o.ts, from: "owner", kind: "owner" as const, text: o.text, ref: o.ref ?? undefined }))]));
  /** The newest Markdown report in this conversation, and when its message was sent. */
  const latestDoc = computed((): (DocRef & { ts: string }) | null => {
    const list = shown();
    for (let i = list.length - 1; i >= 0; i--) {
      const path = [...(list[i].attachments ?? [])].reverse().find(isDoc);
      if (path) return { src: mediaUrl(hub.cfg.url, hub.cfg.token, path), name: attachmentName(path), ts: list[i].ts };
    }
    return null;
  });
  // a different hub or a sign-out starts with no reports kept from the last one
  const readerWide = signal(false);
  /** The width beside the navigation sidebar: the page's room. */
  const chatRoom = () => windowSize().width - (wide() && sidebarOpen() ? size.sidebar : 0);
  /** The PR page shows its list and the selected PR side by side; without the room, a PR is a page of its own over the list. */
  const prsBoth = computed(() => wide() && chatRoom() >= PRS_BOTH);
  const prId = signal<string | null>(null);
  const openPrs = () => { prId.set(null); show({ name: "prs" }); };
  const selectPr = (id: string | null) => {
    const t = untracked(top);
    if (!id || (untracked(prsBoth) && t.name !== "pr")) { prId.set(id); return; }
    if (t.name !== "prs" && t.name !== "pr") return;
    prId.set(id);
    if (t.name === "prs") nav.push({ name: "pr", id });
    else if (t.name === "pr" && t.id !== id) nav.replace({ name: "pr", id });
  };
  // An iPad turned, a window widened: the open PR moves beside the list (`PrsPage` opens its page the other way).
  effect(() => {
    if (!prsBoth()) return;
    const routes = untracked(nav.routes);
    const list = routes.findIndex((r) => r.name === "prs");
    if (list >= 0 && routes.some((r, i) => i > list && r.name === "pr")) nav.setRoutes(routes.filter((r, i) => i < list || r.name !== "pr"));
  });
  /**
   * macOS, wide: the chat floats as a pane of clear Liquid Glass inset from the window's edges, on the window's glass (the
   * sidebar material), with no fill of its own, a faint hairline rim drawing its edge, and no shadow (a shadow under a
   * see-through pane is a mask the window server redraws on every frame of a resize).
   */
  // The same card with the sidebar folded away, inset on its left too, so its bar and title do not move.
  const floating = () => desktopChrome && wide();
  /** A desktop window's header: the page bar shares one row with the window controls and the sidebar's header. */
  const macHead = () => desktopChrome && wide();
  // Windows draws its caption buttons a full title bar tall in the window's corner: on the floating card they move into
  // its header (a pane inset and its 1 pt rim in from the top and right), so their hover fill stays inside the card.
  if (platform.os === "windows" && hasWindow) {
    effect(() => {
      const inset = floating() ? sidebarInset + 1 : 0;
      currentWindow().set({ titleBar: { style: "hidden", height: size.bar, ...(inset ? { controlsOffset: { x: inset, y: inset } } : {}) } });
    });
  }
  const shownDoc = () => { const d = docs.reading(); return d && d.at === docs.readerAt() ? d : null; };
  dialogLayer(() => !!shownDoc(), () => docs.reading.set(null));
  /** Every report the team attached to a message (main chat, channels and tasks), newest first, for the Reports page. */
  const allReports = computed(() => recentDocs(hub.events(), Date.now(), Infinity).map((d) => ({ src: mediaUrl(hub.cfg.url, hub.cfg.token, d.path), name: d.name, ts: d.ts })));
  const toggleReaderWide = () => { if (!reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut")); readerWide.set(!untracked(readerWide)); };
  // Shift+Esc maximizes or restores the open reader dialog
  keymap.bind("shift+escape", () => { if (!touch && untracked(shownDoc)) toggleReaderWide(); }, { when: "always" });
  const readerPane = () => {
    const d = shownDoc();
    if (!d) return null;
    return <DocPane mode="dialog" doc={d} wide={!touch} expanded={readerWide()} onExpand={toggleReaderWide} onClose={() => docs.reading.set(null)} store={docs} env={richEnv} />;
  };
  /** The messages on screen, as the list last reported them, and the view they were in. */
  const visibleMessages = signal<{ scope: string | null; events: HubEvent[] }>({ scope: null, events: [] });
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(readTimer));
  effect(() => {
    clearTimeout(readTimer);
    if (!reads.loaded() || lifecycle() !== "active") return;
    const route = top();
    if (onChannel()) {
      const slug = scope();
      // At the end the newest row is on screen: the whole view is read once it stayed there a moment (after the
      // entry's "new messages" divider is placed). The list reports its viewable rows by index only, so a channel
      // with as many rows as the view before reports nothing new; this doesn't wait for that report.
      if (atEnd()) {
        shown();
        readTimer = setTimeout(() => {
          if (untracked(atEnd) && untracked(onChannel) && untracked(scope) === slug && untracked(lifecycle) === "active") reads.read(untracked(shown) as HubEvent[]);
        }, 300);
        return;
      }
      // Reading is top-down: everything at or above the newest row on screen counts as read, so rows the
      // reader scrolled past don't pop back as unread later. Rows reported in another view say nothing about this one.
      const v = visibleMessages();
      const seen = v.scope === slug ? v.events : [];
      const newest = seen.reduce((ts, e) => (e.ts > ts ? e.ts : ts), "");
      reads.read(newest ? untracked(shown).filter((e) => e.ts <= newest) as HubEvent[] : seen);
    }
    else if (route.name === "task") { hub.events(); reads.ref(route.id); }
  });
  // "以下为新消息": above the first unread message when entering a view, from the one read record the
  // main chat and every channel share; fixed for the visit so reading on doesn't move it.
  const divider = signal<string | null | undefined>(undefined);
  let dividerScope: string | null | undefined;
  effect(() => {
    const slug = scope();
    if (!hub.loaded() || !reads.loaded()) return;
    if (slug && !scoped()) return;
    if (dividerScope === slug && untracked(divider) !== undefined) return;
    dividerScope = slug;
    divider.set(untracked(shown).find((e) => e.kind !== "owner" && !isRead(e, untracked(reads.state)))?.id ?? null);
  });
  // List diffs its items by identity: rebuilt rows would read as all replaced on every new message,
  // losing their measurements and the reader's place. Reuse each row while its event is the same.
  type TimelineRow = Row | { key: string; unread: true } | { key: string; more: number } | { key: string; head: string };
  /** The newest messages shown; older ones wait behind 「加载更早的消息」 so the list stays short. */
  const PAGE = 200;
  const limit = signal(PAGE);
  let built = new Map<string, TimelineRow>();
  let timelineWindow = createTimelineWindow(PAGE);
  const UNREAD: TimelineRow = { key: "unread", unread: true };
  const timeline = computed((): TimelineRow[] => {
    const d = divider();
    const next = new Map<string, TimelineRow>();
    const out: TimelineRow[] = [];
    const all = shown();
    const hidden = timelineWindow.update(all, hub.loaded(), limit(), untracked(atEnd) && untracked(onChannel));
    // a channel's head stays the first row, above any older history still to load, so its name, goal and actions are always at the top
    const slug = scope();
    if (slug) {
      const key = `head:${slug}`;
      const head = built.get(key) ?? { key, head: slug };
      next.set(key, head);
      out.push(head);
    }
    if (hidden) {
      const old = built.get("more");
      const more = old && "more" in old && old.more === hidden ? old : { key: "more", more: hidden };
      next.set("more", more);
      out.push(more);
    }
    for (const row of rows(hidden ? all.slice(hidden) : all)) {
      if ("event" in row && row.event.id === d) out.push(UNREAD);
      const old = built.get(row.key);
      const keep = old && ("event" in row ? "event" in old && old.event === row.event : "day" in old);
      const r = keep ? old : row;
      next.set(r.key, r);
      out.push(r);
    }
    built = next;
    return out;
  });
  const pending = computed(() => hub.events().filter((e) => isAsk(e) && !answered().has(e.ref!)));
  /** The badge and the tray count the hub's open cards, as the sidebar does (see badge.ts). */
  const waitingCount = computed(() => badgeCount(hub.status(), answered(), pending().length));
  /** The pending ask the keys act on: the one picked (J / K, the sidebar), else the newest. */
  const target = computed(() => {
    const p = pending();
    const c = chosen();
    return p.find((e) => e.ref === c)?.ref ?? p[p.length - 1]?.ref ?? null;
  });
  const proposalSelection = new Map<string, Signal<Set<string>>>();
  let scroller: ListRef | undefined;

  let count = 0;
  let toEndTimer: ReturnType<typeof setTimeout> | undefined;
  const toEnd = (animated = false) => {
    clearTimeout(toEndTimer);
    toEndTimer = setTimeout(() => scroller?.scrollToEnd({ animated }), 40);
  };
  cleanup(() => clearTimeout(toEndTimer));
  // Switching between the main chat and a channel (or channel to channel) is entering too: start at the latest message.
  effect(() => { scope(); if (untracked(onChannel) && !jumping) { atEnd.set(true); unseen.set(0); toEnd(); } });
  // A channel's history arrives after the switch; land on its end unless the reader has scrolled up meanwhile.
  effect(() => { channelFeed(); if (untracked(atEnd) && !jumping) toEnd(); });
  // The list follows its end by itself (alignment="bottom"); scrolled further up than AT_END, it stays put and this counts what came below.
  const AT_END = 24;
  // Only others' messages count: the owner's own send is followed by the status above the composer, and its
  // local copy and the hub's echo would otherwise count twice.
  const incoming = () => shown().reduce((n, e) => n + (e.kind === "owner" ? 0 : 1), 0);
  effect(() => {
    const n = incoming();
    const grew = n > count;
    count = n;
    if (grew && !untracked(atEnd)) unseen.update((u) => u + 1);
  });
  /** What the floating composer covers at the bottom of the timeline. */
  const composerHeight = signal(0);
  // Keep every explicit timeline jump short, including off-screen decision cards.
  // Stage the target one viewport away, let recycled rows lay out, then use the
  // platform's smooth scroll for the final screen instead of traversing the history.
  let firstVisibleRow = -1;
  let lastVisibleRow = -1;
  let timelineHeight = 600;
  let jumpVersion = 0;
  const cancelJump = () => { jumpVersion++; };
  cleanup(cancelJump);
  const c = createComposer({ hub, settings, notes: props.notify, scope, shown, target, atEnd, unseen, toEnd, cancelJump, outbox, delivered });
  function scrollTimeline(index: number, end = false) {
    const list = scroller;
    if (!list || index < 0) return;
    const version = ++jumpVersion;
    const animated = !reduceMotion();
    const finish = () => {
      if (version !== jumpVersion || scroller !== list) return;
      if (end) list.scrollToEnd({ animated });
      else list.scrollToIndex({ index, viewOffset: 24, animated });
    };
    // Out of sight (or unknown), never animate across the history: the glide is decoration with a fixed
    // duration, so stage the target one viewport away without animation, re-stage while row measuring
    // moves it, and only then glide the last screen.
    const far = firstVisibleRow < 0 || index < firstVisibleRow - 1 || index > lastVisibleRow + 1;
    if (!animated || !far) { finish(); return; }
    const direction = end || index > lastVisibleRow ? 1 : -1;
    const stage = () => list.scrollToIndex({
      index, viewPosition: end ? 1 : 0,
      viewOffset: (end ? 0 : 24) + direction * timelineHeight,
      animated: false,
    });
    let tries = 0;
    const settle = () => {
      if (version !== jumpVersion || scroller !== list) return;
      // Staged, the target sits about one viewport past the visible rows.
      const span = lastVisibleRow - firstVisibleRow + 1;
      const near = direction > 0 ? index - lastVisibleRow <= span + 2 : firstVisibleRow - index <= span + 2;
      if (near || ++tries >= 4) { finish(); return; }
      stage();
      requestAnimationFrame(() => requestAnimationFrame(settle));
    };
    stage();
    requestAnimationFrame(() => requestAnimationFrame(settle));
  }
  const jumpToEnd = () => {
    unseen.set(0);
    scrollTimeline(untracked(timeline).length - 1, true);
  };
  // another channel is another conversation: its own window, its own page of history, opened at its latest
  let windowScope: string | null = null;
  effect(() => {
    const slug = scope();
    if (slug === windowScope) return;
    windowScope = slug;
    timelineWindow = createTimelineWindow(PAGE);
    built = new Map();
    limit.set(PAGE);
    headPassed.set(false);
    atEnd.set(true); unseen.set(0); count = untracked(incoming); toEnd();
  });
  // Pages whose head has scrolled under the bar, which then carries a compact title instead; back at the head it unfolds.
  const taskFolds = signal<Record<string, Folded | null>>({});
  const taskActs = signal<Record<string, TaskActs | null>>({});
  /** iOS: a Pull Requests page's actions, in its navigation bar. */
  const prBars = signal<Record<string, PrsBar>>({});
  const prBarKey = (r: Route) => (r.name === "pr" ? r.id : r.name);
  const prBarOf = (r: Route): PrsBar | null => (r.name === "prs" || r.name === "pr" ? prBars()[prBarKey(r)] ?? null : null);
  const setPrBar = platform.os === "ios" ? (r: Route) => (bar: PrsBar | null) => prBars.update((m) => {
    const { [prBarKey(r)]: _, ...rest } = m;
    return bar ? { ...rest, [prBarKey(r)]: bar } : rest;
  }) : null;
  const actsOf = (r: Route): TaskActs | null => (r.name === "task" ? taskActs()[r.id] ?? null : null);
  /** The star of a task's page: every task has it, finished ones too. */
  const starOf = (r: Route): { on: boolean; press: () => void } | null => {
    if (r.name !== "task" || !hub.stars.ready()) return null;
    const s = hub.status(), t = [...(s?.active ?? []), ...(s?.recent ?? [])].find((x) => x.id === r.id);
    return { on: hub.stars.has(r.id), press: () => void toggleStar(hub.stars, t ?? { id: r.id, title: untracked(taskFolds)[r.id]?.title ?? r.id, agent: "" }) };
  };
  const StarButton = (p: { star: { on: boolean; press: () => void } }) => (
    <IconButton testID="star-task" size={macHead() ? "sm" : undefined} label={starLabel(p.star.on)} icon={p.star.on ? "star-filled" : "star"} tone={p.star.on ? starColor() : undefined} onPress={() => p.star.press()} />
  );
  /** A task's Done and Cancel, as the bar's other small buttons. */
  const TaskActButtons = (p: { acts: TaskActs }) => (
    <If when={!p.acts.busy} else={<Text style={{ fontSize: 13, color: colors.muted, paddingHorizontal: 6 }}>{L("Working…", "处理中…")}</Text>}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: macHead() ? 4 : 6 }}>
        <IconButton testID="finish-task" size={macHead() ? "sm" : undefined} label={L("Done", "完成")} icon="check" onPress={() => p.acts.finish()} />
        <IconButton testID="cancel-task" size={macHead() ? "sm" : undefined} label={L("Cancel task", "取消任务")} icon="close" onPress={() => p.acts.cancel()} />
      </View>
    </If>
  );
  const folded = (r: Route): Folded | null => {
    if (r.name === "task") return taskFolds()[r.id] ?? null;
    if (r !== CHANNEL || !headPassed() || !scope()) return null;
    const c = scoped();
    return { title: `# ${c?.name ?? scope()}`, detail: c?.goal ?? "", reveal: () => scrollTimeline(0) };
  };

  const reply = (ref: string, note?: string) => {
    c.replyNote.set(note ?? null);
    c.replyTo.set(ref);
    if (!untracked(onChannel)) nav.popToRoot();
    c.focus();
  };

  function pick(ref: string) {
    drawer.set(false);
    // set before the channel comes back: entering it would otherwise scroll to the latest messages, over this card
    jumping = ref;
    atEnd.set(false);
    const back = !untracked(onChannel);
    nav.popToRoot();
    if (untracked(scope) && !untracked(shown).some((e) => e.ref === ref)) scope.set(null);
    chosen.set(ref);
    props.notify.clear(ref);
    // back from another page the channel lays out first
    setTimeout(() => toCard(ref, 4), back ? 120 : 0);
  }
  /** Virtualized cards can be off screen; locate the row by identity instead of measuring a view. */
  function toCard(ref: string, tries: number) {
    const at = shown().findIndex((e) => e.ref === ref && isAsk(e));
    if (at >= 0 && shown().length - at > untracked(limit)) limit.set(shown().length - at); // older than the page: show it
    const index = timeline().findIndex((row) => "event" in row && row.event.ref === ref && isAsk(row.event));
    if (index >= 0 && scroller) {
      scrollTimeline(index);
      if (jumping === ref) jumping = null;
    } else if (tries > 0 && !scroller) {
      setTimeout(() => toCard(ref, tries - 1), 80);
    } else {
      if (jumping === ref) jumping = null;
      if (pending().some((e) => e.ref === ref)) reply(ref);
    }
  }

  // Opened from a notification (`?ref=`), or one clicked while the app is open: show that event.
  let openRef = props.openRef ?? null;
  effect(() => {
    const loaded = hub.loaded();
    if (!openRef || !loaded) return;
    const ref = openRef;
    openRef = null;
    setTimeout(() => pick(ref), 300);
  });
  if (host.available()) {
    const offOpen = host.on("open", (p) => {
      const ref = (p as { ref?: string | null } | null)?.ref;
      if (ref) setTimeout(() => pick(ref), 50);
    }) as unknown;
    if (typeof offOpen === "function") cleanup(offOpen as () => void);
  }
  // The app's badge and the page's title count the decisions waiting. iOS needs the permission, so it follows that too.
  effect(() => {
    const n = waitingCount();
    push.info();
    if (hub.loaded()) props.notify.setBadge(n);
  });
  // Keep the web worker's notification language in step with the app's picked language.
  effect(() => {
    const l = lang();
    if (host.available() && untracked(hub.loaded)) void hostCall("setSession", { session: hub.cfg.token, origin: hub.cfg.url, lang: l });
  });
  if (systemNotifications()) {
    // A press can start the app; before the timeline loads the effect above opens it.
    cleanup(Notifications.on("press", ({ id }) => {
      if (id.startsWith("noop:")) return;
      if (untracked(hub.loaded)) setTimeout(() => pick(id), 50);
      else openRef = id;
    }));
    // Back in the app: the owner may have changed the permission in the system's settings.
    effect(() => {
      if (lifecycle() === "active") void push.refresh();
    });
    // While the app is not in front, what would reach a browser as Web Push shows as a system notification.
    let latest: string | null = null;
    effect(() => {
      const evs = hub.events();
      if (!hub.loaded()) return;
      const last = evs[evs.length - 1]?.ts ?? "";
      if (latest === null) {
        latest = last;
        return;
      }
      const since: string = latest;
      const fresh = evs.filter((e) => e.ts > since);
      if (!fresh.length) return;
      latest = last;
      if (untracked(lifecycle) === "active" || !untracked(push.info)?.subscribed) return;
      const prefs = (settings.view()?.current?.notify_prefs ?? {}) as NotifyRules;
      // Waking from sleep can bring many: the latest few say enough, the badge counts the rest.
      for (const e of fresh.slice(-5)) {
        const note = notificationFor(e, { ...prefs, lang: lang() });
        if (!note) continue;
        const id = e.ref ?? `noop:${e.kind}`;
        props.notify.showing.add(id);
        void Notifications.show({ id, ...note, silent: true }); // Noop is quiet: the notification alone, no sound
      }
    });
    // Answered, here or on another device: the notification has done its job.
    effect(() => {
      const done = answered();
      for (const id of [...props.notify.showing]) if (done.has(id)) props.notify.close(id);
    });
  }
  // A new decision while the app is open: a quiet toast and a short vibration.
  const toast = signal<{ ref: string; text: string } | null>(null);
  let known: Set<string> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(toastTimer));
  effect(() => {
    const asks = pending();
    if (!hub.loaded()) return;
    if (!known) {
      known = new Set(asks.map((e) => e.ref!));
      return;
    }
    const fresh = asks.filter((e) => !known!.has(e.ref!));
    for (const e of asks) known.add(e.ref!);
    if (!fresh.length) return;
    const e = fresh[fresh.length - 1];
    toast.set({ ref: e.ref!, text: e.text.split("\n")[0].replace(/[*`]/g, "").slice(0, 80) });
    hostCall("vibrate");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.set(null), 6000);
  });
  /** J / K: the next or the previous pending ask, scrolled into view. */
  function step(by: number) {
    const p = pending();
    if (!p.length) return;
    const at = p.findIndex((e) => e.ref === target());
    const next = p[Math.max(0, Math.min(p.length - 1, (at < 0 ? p.length - 1 : at) + by))];
    pick(next.ref!);
  }
  function choose(n: number) {
    const ref = target();
    const e = pending().find((x) => x.ref === ref);
    if (!e || !onChannel()) return;
    const choice = choicesOf(e)[n];
    if (choice) c.answer(e.ref!, choice);
  }
  /** 记忆: from the account menu in place; from settings on top (back returns to settings). */
  const openRules = (fromSettings = false) => {
    if (fromSettings) { drawer.set(false); nav.push({ name: "rules" }); }
    else show({ name: "rules" });
  };
  const openTeam = () => {
    if (untracked(top).name === "team") { drawer.set(false); nav.popToRoot(); }
    else show({ name: "team" });
  };
  // The tray menu counts the decisions waiting and opens the one the keys act on, or the team settings.
  effect(() => props.onTray?.({ pending: waitingCount(), review: () => { const ref = untracked(target); if (ref) pick(ref); }, settings: openTeam }));
  cleanup(() => props.onTray?.(null));
  // The application menu runs the same commands as the keys below (and names their keystrokes).
  effect(() => props.onMenu?.({
    sidebar: sidebarOpen(),
    pending: waitingCount(),
    settings: openTeam,
    toggleSidebar: () => setSidebarOpen(!untracked(sidebarOpen)),
    channel: () => openScope(null),
    tasks: () => show({ name: "tasks" }),
    memory: () => openRules(),
    next: () => step(1),
    previous: () => step(-1),
    reply: () => { const ref = untracked(target); if (ref) reply(ref); },
    bottom: jumpToEnd,
    compose: () => c.focus(),
    shortcuts: () => help.set(true),
  }));
  cleanup(() => props.onMenu?.(null));

  /** The conversation's own keys rest while a dialog is over it. */
  const uncovered = (run: () => unknown) => () => { if (!untracked(layers).length) run(); };
  // Shortcuts. Single keys never fire while typing (`notEditing`).
  keymap.bind("mod+enter", uncovered(c.submit), { when: "always" });
  keymap.bind("mod+k", () => c.focus(), { when: "always" });
  // Mod+Z recalls a held message only while the draft is empty and one is held; otherwise the key stays with the
  // composer, whose own undo / redo must keep working.
  effect(() => {
    if (c.draft() || !outbox().some((o) => o.state === "held")) return;
    const off = keymap.bind("mod+z", () => { c.undo(); }, { when: "always" });
    cleanup(off);
  });
  keymap.bind("mod+,", openTeam, { when: "always" });
  keymap.bind("mod+b", () => setSidebarOpen(!untracked(sidebarOpen)), { when: "always" });
  keymap.bind("mod+shift+p", openPrs, { when: "always" });
  keymap.bind("mod+shift+l", props.prefs.toggleTheme, { when: "always" });
  // Not on the terminal page: there every key is the shell's (typing `clear` with a decision waiting hit R, which replied
  // to it and left the page for the chat).
  effect(() => {
    if (top().name === "terminal") return;
    cleanup(keymap.bind(
      {
        "/": () => c.focus(),
        "shift+/": () => help.set(!untracked(help)),
        j: uncovered(() => step(1)),
        k: uncovered(() => step(-1)),
        r: uncovered(() => target() && reply(target()!)),
        g: jumpToEnd,
        "shift+g": jumpToEnd,
        ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i + 1), uncovered(() => choose(i))])),
      },
      { when: "notEditing" },
    ));
  });
  // The same moves with Alt work while typing, so the cursor never has to leave the composer.
  // (not on the terminal page, where Alt+letter is the shell's: readline's Alt+B, Alt+F, Alt+R…)
  effect(() => {
    if (top().name === "terminal") return;
    cleanup(keymap.bind(
      {
        "alt+j": uncovered(() => step(1)),
        "alt+k": uncovered(() => step(-1)),
        "alt+r": uncovered(() => target() && reply(target()!)),
        "alt+g": jumpToEnd,
        ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`alt+${i + 1}`, uncovered(() => choose(i))])),
      },
      { when: "always" },
    ));
  });
  // Escape is NSH's: it closes the newest menu, alert or dialog, else leaves the focused field, else goes back a page. A
  // binding takes the key from all of them, so it exists only while there is something NSH does not do by itself. The command
  // list has its own. Touch devices with a hardware keyboard do not leave a field or a page by themselves.
  const cancel = (): (() => void) | undefined => {
    const top = layers().at(-1);
    if (top) return top.appCloses ? top.close : undefined;
    if (c.slash() != null) return undefined;
    if (drawer()) return () => drawer.set(false);
    if (c.replyTo()) return () => c.replyTo.set(null);
    if (touch && c.focused()) return () => c.blur();
    if (touch && nav.routes().length > 1) return () => nav.pop();
  };
  effect(() => {
    const run = cancel();
    if (run) cleanup(keymap.bind("escape", run, { when: "always" }));
  });

  const sidebar = (inDrawer: boolean) => (
    <Sidebar
      prefs={props.prefs}
      answered={answeredAll}
      hub={hub}
      target={target}
      onPick={pick}
      onIgnore={(ref) => void c.answer(ref, IGNORE)}
      task={() => { const t = top(); return t.name === "task" ? t.id : null; }}
      onTask={openTask}
      machines={() => top().name === "machines" || top().name === "host"}
      onMachines={() => show({ name: "machines" })}
      onSettings={openTeam}
      onRules={() => openRules()}
      prs={() => top().name === "prs" || top().name === "pr"}
      onPrs={openPrs}
      tasks={() => top().name === "tasks"}
      onTasks={() => show({ name: "tasks" })}
      reports={() => top().name === "reports"}
      onReports={() => show({ name: "reports" })}
      channels={channels}
      channel={() => (onChannel() ? scope() : null)}
      onChannel={(slug) => openScope(slug)}
      onHelp={() => help.set(true)}
      onClose={inDrawer ? () => drawer.set(false) : undefined}
      chrome={!inDrawer}
      onCollapse={inDrawer ? undefined : () => setSidebarOpen(false)}
      home={() => onChannel() && !scope()}
      unread={() => reads.main().length}
      onReadAll={reads.all}
      onHome={() => openScope(null)}
    />
  );
  // Only a touchscreen swipes the sidebar in: a pan handler takes every mouse press on the web,
  // so dragging over a message would select nothing.
  const swipeDrawer = () => touch && !wide() && !drawer();
  /** The channel: the timeline and the composer. */
  const channelPage = () => (
    <View style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
      <View testID="channel-swipe" pan={swipeDrawer() ? { x: drawerX } : undefined}
        onPanStart={swipeDrawer() ? () => { Keyboard.dismiss(); drawerDragging.set(true); } : undefined}
        onPanEnd={swipeDrawer() ? finishDrawerPan : undefined}
        style={{ flex: 1, backgroundColor: floating() ? "transparent" : colors.background, paddingBottom: keyboardFrame().height }}>
          <View
            testID="composer-area"
            style={{ flex: 1 }}
          >
            <List
              testID="timeline"
              each={timeline()}
              fadingEdgeLength={{ start: 16, end: 20 }}
              viewabilityConfig={{ minimumViewTime: 300 }}
              onViewableItemsChange={({ viewableItems }) => {
                firstVisibleRow = viewableItems.reduce((m, t) => Math.min(m, t.index ?? Infinity), Infinity);
                lastVisibleRow = viewableItems.reduce((m, t) => Math.max(m, t.index ?? -1), -1);
                visibleMessages.set({ scope: untracked(scope), events: viewableItems.flatMap((t) => "event" in t.item ? [t.item.event] : []) });
              }}
              alignment="bottom"
              maintainVisibleContentPosition={{ autoscrollToBottomThreshold: AT_END }}
              estimatedItemSize={120}
              contentStyle={{ paddingTop: wide() ? 24 : 12, paddingBottom: composerHeight() + 16 }}
              keyExtractor={(row) => row.key}
              ref={(r) => { scroller = r; }}
              onLayout={({ bounds }) => { timelineHeight = Math.max(1, bounds.size.height); }}
              onTouchStartCapture={() => {
                cancelJump();
                // Ends typing, so J / K / R and the digits act on the decision pressed. The web does this by itself.
                if (platform.os !== "android" && platform.os !== "web" && c.focused()) c.blur();
              }}
              style={{ flex: 1 }}
              scrollEventThrottle={100}
              keyboardShouldPersistTaps="handled"
              onScroll={(ev) => {
                const end = ev.contentSize.height - ev.offset.y - ev.size.height <= AT_END;
                if (end !== untracked(atEnd)) atEnd.set(end);
                if (end) unseen.set(0);
                const passed = ev.offset.y > (wide() ? 24 : 12) + CHANNEL_HEAD;
                if (passed !== untracked(headPassed)) headPassed.set(passed);
              }}
              empty={() => <View style={{ width: "100%", maxWidth: size.column + gutter() * 2, alignSelf: "center", paddingHorizontal: gutter(), paddingTop: wide() ? 24 : 12, paddingBottom: composerHeight() + 16 }}>
                <If when={!hub.loaded()}>
                  <View style={{ alignItems: "center", paddingTop: 120, gap: 14 }}>
                    <Spinner size={22} tint={colors.muted} />
                    <Text style={{ fontSize: 15, color: colors.muted }}>{L("Loading channel…", "正在载入频道…")}</Text>
                  </View>
                </If>
                <If when={hub.loaded() && shown().length === 0}>
                  <View style={{ alignItems: "center", paddingTop: wide() ? 120 : 64, paddingBottom: 32, gap: 12 }}>
                    <Mark size={44} />
                    <Text style={{ fontSize: 30, fontWeight: "600", color: colors.text, letterSpacing: -0.4 }}>{greeting()}</Text>
                    <Text style={{ fontSize: 16, lineHeight: 24, color: colors.muted, textAlign: "center" }}>{L("The team works in the background. Decisions that need you appear here.", "团队在后台运转。需要你拍板的事会出现在这里。")}</Text>
                    <If when={!touch}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 }}>
                        <Kbd keys="/" />
                        <Text style={{ fontSize: 14, color: colors.faint }}>{L("Start typing", "开始输入")}</Text>
                        <View style={{ width: 12 }} />
                        <Kbd keys="?" />
                        <Text style={{ fontSize: 14, color: colors.faint }}>{L("All shortcuts", "全部快捷键")}</Text>
                      </View>
                    </If>
                  </View>
                </If>
              </View>}
            >
              {(item) => (
                <View style={{ width: "100%", maxWidth: size.column + gutter() * 2, alignSelf: "center", paddingHorizontal: gutter() }}>
                <Each of={[item()]} key={(r) => r.key}>
                  {(r) => {
                    const row = r();
                    if ("head" in row) {
                      return (
                        <View>
                          <ChannelHeader channels={channels} slug={row.head} />
                          <If when={shown().length === 0}>
                            <View testID="channel-empty" style={{ gap: 6, paddingVertical: 16 }}>
                              <Text style={{ fontSize: 16, fontWeight: "600", color: colors.text }}>{L(`This is the start of #${scoped()?.name ?? row.head}`, `这里是 #${scoped()?.name ?? row.head} 的开始`)}</Text>
                              <Text style={{ fontSize: 14, lineHeight: 21, color: colors.muted }}>{L("Results and decisions for this topic land here. What you say here stays here, out of the main chat.", "这个话题的结果和决策会出现在这里。在这里说的话只留在这里，不进主会话。")}</Text>
                            </View>
                          </If>
                        </View>
                      );
                    }
                    if ("more" in row) {
                      return (
                        <View style={{ alignItems: "center", marginTop: 16, marginBottom: 4 }}>
                          <Button testID="timeline-more" label={L(`Load earlier messages (${row.more})`, `加载更早的消息（还有 ${row.more} 条）`)} variant="secondary" onPress={() => limit.set(untracked(limit) + PAGE)} />
                        </View>
                      );
                    }
                    if ("unread" in row) {
                      return (
                        <View testID="unread" style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 16, marginBottom: 4 }}>
                          <View style={{ flex: 1, height: 1, backgroundColor: alpha(colors.danger, 0.14) }} />
                          <Text style={{ fontSize: 12, fontWeight: "500", color: alpha(colors.danger, 0.8) }}>{L("New messages", "以下为新消息")}</Text>
                          <View style={{ flex: 1, height: 1, backgroundColor: alpha(colors.danger, 0.14) }} />
                        </View>
                      );
                    }
                    if ("day" in row) {
                      return (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 24, marginBottom: 8 }}>
                          <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
                          <Text style={{ fontSize: 13, fontWeight: "500", color: colors.faint }}>{dayLabel(row.day)}</Text>
                          <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
                        </View>
                      );
                    }
                    const arriving = timelineWindow.takeArrival(row.event.id) && !reduceMotion();
                    if (row.event.kind === "owner") {
                      const out = () => outbox().find((o) => o.id === row.event.id);
                      // Just sent: readable in its place from the first frame, with only a small settle. Fading in, or
                      // rising from behind the composer, leaves an empty gap where the message should be: it looks like lag.
                      const sent = arriving && untracked(out) !== undefined;
                      const entrance = arriving ? createMotion({
                        enter: sent
                          ? { keyframes: { translateY: [10, 0], scale: [0.97, 1] }, duration: 160, easing: "easeOut" }
                          : { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" },
                      }) : undefined;
                      return <View testID={sent ? "sent-entrance" : undefined} style={[entrance?.style ?? null, { transformOrigin: "right bottom" }]}><OwnerBubble hub={hub} env={richEnv} docs={docs} event={row.event} refs={refIndex} out={out()} onsent={() => c.sentChecks.justSent().has(row.event.id)} onRetry={() => void c.deliver(row.event.id)} onRecall={() => c.undo(row.event.id)} onRef={pick} /></View>;
                    }
                    const entrance = arriving ? createMotion({
                      enter: { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" },
                    }) : undefined;
                    return (
                      <View style={entrance?.style}>
                        <Message
                          hub={hub}
                          env={richEnv}
                          docs={docs}
                          event={row.event}
                          answered={answered}
                          target={target}
                          aboutContexts={aboutContexts}
                          tasksById={tasksById}
                          prHost={prHost}
                          onAnswer={c.answer}
                          onReply={reply}
                          onCardReply={(t, ev) => c.send(t, ev.ref && /^T-\d{4,}$/.test(ev.ref) ? ev.ref : null)}
                          selection={proposalSelection}
                          taskRef
                          unread={() => reads.loaded() && !isRead(row.event, reads.state())}
                          onToggleRead={() => reads.toggle(row.event)}
                        />
                      </View>
                    );
                  }}
                </Each>
                </View>
              )}
            </List>

            <If when={!atEnd() && shown().length > 0}>
              <View style={{ position: "absolute", left: 0, right: 0, bottom: composerHeight() + 4, paddingVertical: 4, alignItems: "center", pointerEvents: "box-none" }}>
                <View
                  role="button"
                  accessibilityLabel={L("Back to bottom", "回到底部")}
                  onPress={jumpToEnd}
                  hoverStyle={{ opacity: 0.92 }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    height: 38,
                    paddingHorizontal: 16,
                    ...glass(unseen() ? colors.accentFill : colors.surface, 19),
                    backgroundColor: platform.os === "linux" || (platform.os === "android" && Number(platform.version) < 31)
                      ? (unseen() ? colors.accentFill : colors.surface)
                      : (unseen() ? alpha(colors.accentFill, 0.85) : alpha(colors.surface, 0.25)),
                    borderWidth: platform.os === "ios" || platform.os === "macos" ? 0 : 1,
                    boxShadow: "0 4px 16px rgba(0,0,0,0.08)",
                  }}
                >
                  <Icon name="arrow-down" size={15} tint={unseen() ? colors.onAccent : colors.text} />
                  <Text style={{ fontSize: 14, fontWeight: "600", color: unseen() ? colors.onAccent : colors.text }}>
                    {unseen() ? L(`${unseen()} new messages`, `${unseen()} 条新消息`) : L("Back to bottom", "回到底部")}
                  </Text>
                  <If when={!touch}>
                    <Text style={{ fontSize: 12, color: unseen() ? alpha(colors.onAccent, 0.7) : colors.faint }}>G</Text>
                  </If>
                </View>
              </View>
            </If>

            {/* keyed by the message: a second one sent while this shows gets its own */}
            <Each of={c.statusId() ? [c.statusId()!] : []} key={(id) => id}>{() => (
              <View style={{ position: "absolute", left: 0, right: 0, bottom: composerHeight() + (!atEnd() && shown().length > 0 ? 50 : 4), paddingVertical: 4, alignItems: "center", pointerEvents: "none" }}>
                <SendStatusPill state={c.sendStatus() ?? "sent"} />
              </View>
            )}</Each>

          <ComposerView
            c={c}
            hub={hub}
            wide={wide}
            scope={scope}
            scoped={scoped}
            shown={shown}
            onChannel={onChannel}
            onConnection={props.onConnection}
            onManage={openTeam}
            onHeight={(h) => composerHeight.set(h)}
          />
          </View>
      </View>
    </View>
  );
  const gutter = () => (wide() ? 32 : 16);
  const titleOf = (r: Route): string => {
    switch (r.name) {
      case "channel": return scope() ? `# ${scoped()?.name ?? scope()}` : L("Channel", "主会话");
      case "team": return wide() ? L("Team settings", "团队设置") : L("Settings", "设置");
      case "task": return L(`Task ${r.id}`, `任务 ${r.id}`);
      case "tasks": return L("All tasks", "全部任务");
      case "prs": return L("Pull Requests", "合并请求");
      case "pr": return r.id.slice(r.id.lastIndexOf("/") + 1).replace("#", " #");
      case "reports": return L("Reports", "报告");
      case "machines": return L("Machines", "机器");
      case "host": return L(`Machine ${r.host}`, `机器 ${r.host}`);
      case "terminal": return r.task ? L(`Terminal ${r.host} · ${r.task}`, `终端 ${r.host} · ${r.task}`) : L(`Terminal ${r.host}`, `终端 ${r.host}`);
      case "notify": return L("Notifications", "通知");
      case "settings": return phoneSectionTitle(r.section);
      case "member": return displayName(r.id);
      case "routine": return r.routine;
      case "rules": return L("Memory", "记忆");
      case "doc": return r.path.split("/").pop()!.replace(/\.md$/i, "");
    }
  };
  /** The back button's label, the page below's short name. */
  const backTitle = (r: Route | undefined) => (!r ? "" : r.name === "channel" ? L("Channel", "主会话") : r.name === "team" ? L("Settings", "设置") : r.name === "host" ? L("Machines", "机器") : r.name === "rules" ? L("Memory", "记忆") : r.name === "tasks" ? L("All tasks", "全部任务") : r.name === "reports" ? L("Reports", "报告") : titleOf(r));
  const below = (r: Route) => { const rs = nav.routes(); const i = rs.indexOf(r); return i > 0 ? rs[i - 1] : undefined; };
  /** A folded page's compact title in its bar: pressing it scrolls back to the head. Centered in two lines in a phone's system header. */
  const FoldedTitle = (p: { folded: Folded; stacked?: boolean }) => (
    <View
      testID="page-title-folded"
      role="button"
      accessibilityLabel={L(`${p.folded.title}, back to the top`, `${p.folded.title}，回到顶部`)}
      onPress={() => p.folded.reveal()}
      style={p.stacked
        // Native header slots are measured at intrinsic width, so a percentage
        // alone cannot constrain them. Reserve 80pt per side for bar controls
        // and their margins, including when an iPad shows the sidebar.
        ? { width: Math.max(0, chatRoom() - 160), minWidth: 0, alignItems: platform.os === "ios" ? "center" : "flex-start", overflow: "hidden" }
        : { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <Text style={{ flexShrink: 1, minWidth: 0, maxWidth: "100%", fontSize: macHead() ? 14 : 16, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{p.folded.title}</Text>
      <If when={p.folded.detail}>
        <Text testID="page-title-detail" style={{ flexShrink: 4, minWidth: 0, maxWidth: "100%", fontSize: p.stacked || macHead() ? 12.5 : 13.5, color: colors.muted, numberOfLines: 1 }}>{p.folded.detail}</Text>
      </If>
    </View>
  );
  /**
   * The pages the floating pane shows the window's material through: the channel, and on Windows the team settings
   * too (over Acrylic). Other pages keep their fill: one opened from a page slides in over the page below it.
   */
  const seeThrough = (route: Route) => floating() && (route === CHANNEL || (platform.os === "windows" && route.name === "team"));
  /** The page header on desktops and the web; phones use the system header. */
  const Bar = (p: { route: Route }) => (
    <View
      desktop={{ windowDrag: true }}
      onTouchStartCapture={() => { if (platform.os === "macos" && c.focused()) c.blur(); }}
      style={{
        // macOS: one row with the traffic lights and the sidebar header, centred a pane inset plus half a 36 pt row from
        // the window's top (the card starts a pane inset and its 1 pt rim below it), whether the sidebar is shown or not.
        height: floating() ? size.bar - 2 * sidebarInset - 1 : size.bar,
        flexDirection: "row",
        alignItems: "center",
        gap: macHead() ? 4 : 6,
        // folded, the card's bar starts after the traffic lights, which sit over its corner
        paddingLeft: floating()
          ? (sidebarOpen() ? 0 : Math.max(0, titleBar().left - sidebarInset - 1)) + 16
          : (wide() && sidebarOpen() ? 0 : hasWindow ? titleBar().left : 0) + (wide() ? 24 : 8),
        // Opening the reader leaves the header geometry intact. macOS: its small buttons sit as far from the pane's
        // edge as from its top and bottom, give or take.
        paddingRight: (hasWindow ? titleBar().right : 0) + (macHead() ? 8 : wide() ? 16 : 8),
        borderBottomWidth: 0.5,
        // In the floating pane a see-through hairline, as the pane's rim, so the glass shows through it too.
        borderBottomColor: floating() ? alpha(colors.text, isDark() ? 0.1 : 0.06) : surfaceEdge(),
        backgroundColor: seeThrough(p.route) ? "transparent" : colors.background,
      }}
    >
      <If when={!wide() && p.route === CHANNEL}>
        <IconButton icon="menu" label={L("Menu", "菜单")} onPress={() => drawer.set(true)} />
      </If>
      <If when={wide() && !sidebarOpen()}>
        <IconButton icon="sidebar" size={macHead() ? "sm" : undefined} label={L("Show sidebar", "显示侧栏")} shortcut={keymap.label("mod+b")} onPress={() => setSidebarOpen(true)} />
      </If>
      <If when={wide() && p.route.name === "prs" ? undefined : below(p.route)}>
        {(b) => (
          <View
            role="button"
            accessibilityLabel={L(`Back to ${backTitle(b())}`, `返回${backTitle(b())}`)}
            onPress={() => nav.pop()}
            hoverStyle={hovered()}
            // macOS's header: the small buttons' height and type, its fill inside the bar's row
            style={{ height: touch ? 44 : macHead() ? size.controlSm : 32, flexDirection: "row", alignItems: "center", gap: 2, paddingLeft: macHead() ? 2 : 4, paddingRight: macHead() ? 8 : 10, marginLeft: macHead() ? -6 : 0, borderRadius: macHead() ? corner.icon : radius.control, borderCurve: "continuous" }}
          >
            <Icon name="back" size={macHead() ? 16 : 18} tint={colors.accent} />
            <Text style={{ fontSize: macHead() ? 14 : 15, fontWeight: "500", color: colors.accent }}>{backTitle(b())}</Text>
          </View>
        )}
      </If>
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
        <If when={folded(p.route)} else={<Text testID="page-title" style={{ fontSize: macHead() ? 14 : 16, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{titleOf(p.route)}</Text>}>
          {(f) => <FoldedTitle folded={f()} />}
        </If>
      </View>
      <If when={starOf(p.route)}>{(s) => <StarButton star={s()} />}</If>
      <If when={actsOf(p.route)}>{(a) => <TaskActButtons acts={a()} />}</If>
      <If when={p.route === CHANNEL && !shownDoc() && latestDoc()}>
        <IconButton icon="document" size={macHead() ? "sm" : undefined} label={L("Reports", "报告")} onPress={() => show({ name: "reports" })} testID="doc-reopen" />
      </If>
      <If when={!wide() && p.route === CHANNEL}>
        <IconButton icon="sliders" label={L("Settings", "设置")} onPress={openTeam} testID="settings-top" />
      </If>
    </View>
  );
  const content = (r: Route) => {
    switch (r.name) {
      case "channel": return channelPage();
      case "task": return <TaskDetail hub={hub} id={r.id} env={richEnv} docs={docs} wide={wide()} onFold={(f) => taskFolds.update((m) => ({ ...m, [r.id]: f }))} onActions={(a) => taskActs.update((m) => ({ ...m, [r.id]: a }))} onTerminal={(host, task) => nav.push({ name: "terminal", host, task })} onOpenPr={(prId) => openPrPage(prId)} />;
      case "tasks": return <TaskHistory hub={hub} wide={wide()} onTask={openTask} />;
      case "prs": return (
        <PrsPage
          wide={prsBoth()}
          bridge={prBridge}
          selectedId={prId()}
          onSelect={selectPr}
          onBar={setPrBar?.(r)}
        />
      );
      case "pr": return <PrsPage alone onBar={setPrBar?.(r)} wide={false} bridge={prBridge} selectedId={r.id} onSelect={selectPr} onGone={() => nav.remove(r)} />;
      case "reports": return <ReportsPage docs={allReports()} wide={wide()} width={chatRoom()} store={docs} env={richEnv} onOpen={(d) => docs.reading.set({ src: d.src, name: d.name, at: docs.readerAt() })} />;
      case "machines": return <MachinesPage status={hub.status()} connected={hub.conn() === "live"} shown={top() === r && lifecycle() !== "background"} wide={wide()} logo={{ dark: logoDark, light: logoLight }} since={(iso) => since(iso)} accountTitle={accountTitle} onMachine={(host) => nav.push({ name: "host", host })} onTask={openTask} />;
      case "host": return <MachineDetail hub={hub} host={r.host} wide={wide()} settings={settings} prefs={props.prefs} onTask={openTask} onTerminal={() => nav.push({ name: "terminal", host: r.host })} />;
      case "terminal": return <TerminalPage hub={hub} host={r.host} task={r.task} repo={r.repo} wide={wide()} term={term} />;
      case "team":
        return (
          <If
            when={wide()}
            else={<PhoneSettings hub={hub} push={push} settings={settings} prefs={props.prefs} term={term} onOpen={(x) => nav.push(x)} onDisconnect={props.onDisconnect} />}
          >
            <TeamSettings hub={hub} push={push} settings={settings} wide={wide()} prefs={props.prefs} term={term} onRules={() => openRules(true)} onConnection={props.onConnection} onDisconnect={props.onDisconnect} onMachine={(host) => nav.push({ name: "host", host })} onSwitchHub={props.onSwitchHub} />
          </If>
        );
      case "settings": return <PhoneSettingsSection section={r.section} hub={hub} push={push} settings={settings} prefs={props.prefs} term={term} onOpen={(x) => nav.push(x)} onDisconnect={props.onDisconnect} onSwitchHub={props.onSwitchHub} />;
      case "notify": return <PhoneNotify push={push} settings={settings} />;
      case "member": return <PhoneMember id={r.id} settings={settings} />;
      case "routine": return <PhoneRoutine name={r.routine} settings={settings} />;
      case "rules": return <RulesList hub={hub} onOpen={(path) => nav.push({ name: "doc", path })} />;
      case "doc": return <RuleDoc hub={hub} path={r.path} wide={wide()} env={richEnv} />;
    }
  };

  return (
    <View
      testID="drop-window"
      onFileDragEnter={(e?: { uris?: string[] }) => c.dropping.set(e?.uris ?? [])}
      onFileDragLeave={() => c.dropping.set(null)}
      onFileDrop={({ uris }) => {
        c.dropping.set(null);
        // files land in the chat composer: from a task or doc page, go back to the chat first
        if (!onChannel()) nav.popToRoot();
        void c.attachUris(uris);
      }}
      // macOS and Windows: a tint over the window's material (the sidebar material, Acrylic), which shows through
      // around the floating pane
      style={{ flex: 1, flexDirection: "row", backgroundColor: windowMaterial ? alpha(colors.sidebar, platform.os === "macos" ? 0.6 : 0.93) : colors.sidebar, overflow: "hidden" }}
    >
      <If when={platform.os === "macos" && hasWindow}>
        {/* Liquid Glass over the window's material, behind the sidebar and around the floating pane; tinted enough to read
            as the window's base, so the brighter pane and the selected row's raised capsule stand on it (as Rex's) */}
        <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, ...glass(colors.sidebar, 0), backgroundColor: alpha(colors.sidebar, 0.45), borderWidth: 0, boxShadow: "none", pointerEvents: "none" }} />
      </If>
      <If when={wide() && sidebarOpen()}>
        <View onTouchStartCapture={() => { if (platform.os === "macos" && c.focused()) c.blur(); }} style={{ width: size.sidebar, paddingTop: sidebarInset }}>{sidebar(false)}</View>
      </If>
      <If when={!wide() && !touch}>
        <View testID="drawer" pan={drawer() ? { x: drawerX } : undefined} onPanStart={() => { Keyboard.dismiss(); drawerDragging.set(true); }} onPanEnd={finishDrawerPan} style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: drawerWidth(), paddingTop: touch ? safeArea().top : 0, visibility: drawerVisible() || drawerDragging() ? "visible" : "hidden", pointerEvents: drawer() ? "auto" : "none" }}>{sidebar(true)}</View>
      </If>
      <View testID="chat-pane" style={{ flex: 1, minWidth: 0, backgroundColor: colors.background, borderTopLeftRadius: wide() && sidebarOpen() ? 20 : 0, borderBottomLeftRadius: wide() && sidebarOpen() ? 20 : 0, borderCurve: "continuous", borderLeftWidth: !wide() && !touch && (drawer() || drawerDragging()) ? 1 : 0, borderLeftColor: colors.line, overflow: "hidden", translate: [wide() || touch ? 0 : drawerTranslate(), 0], boxShadow: wide() && sidebarOpen() ? "-3px 0 18px rgba(0,0,0,0.08)" : undefined,
        ...(floating() ? { ...paneGlass(), marginLeft: sidebarOpen() ? 0 : sidebarInset } : {}) }}>
      <NavStack state={nav} testID="pages" style={{ flex: 1, minWidth: 0 }}>
        {(route, index) => (
          <NavPage
            testID={`page-${route.name}`}
            // with the sidebar beside it, a page picked there replaces the view at once; a page opened from a page follows the
            // platform: the system's transition on phones and tablets, at once on desktop
            animation={wide() && index() <= 1 ? "none" : "default"}
            title={titleOf(route)}
            header={systemHeader ? undefined : <Bar route={route} />}
            headerBackTitle={route.name === "prs" && platform.os === "ios" ? "PRs" : backTitle(route)}
            headerLeft={systemHeader && route === CHANNEL && !wide() ? <IconButton icon="menu" label={L("Menu", "菜单")} onPress={() => drawer.set(true)} /> : undefined}
            // iOS draws the bar's trailing buttons itself: the channel's gear, a task's Done and Cancel (a lone symbol would press only
            // the first view of headerRight, so a task page must not inherit the channel's gear)
            ios={route === CHANNEL ? { headerLeftSymbol: "sidebar.left", headerRightSymbol: "gearshape" }
              : (starOf(route) || actsOf(route)) && !actsOf(route)?.busy ? { headerRightItems: [
                ...(starOf(route) ? [{ key: "star-task", symbol: starOf(route)!.on ? "star.fill" : "star", label: starLabel(starOf(route)!.on), onPress: () => starOf(route)?.press() }] : []),
                ...(actsOf(route) ? [
                  { key: "finish-task", symbol: "checkmark", label: L("Done", "完成"), onPress: () => actsOf(route)?.finish() },
                  { key: "cancel-task", symbol: "xmark", label: L("Cancel task", "取消任务"), onPress: () => actsOf(route)?.cancel() },
                ] : []),
              ] }
              : prBarOf(route) ? { headerRightItems: prBarOf(route)!.items() } : undefined}
            headerTitle={
              // phones: a folded page's compact title replaces the system title until its head is back in sight
              systemHeader && folded(route) ? <FoldedTitle folded={folded(route)!} stacked /> : prBarOf(route)?.title?.()
            }
            headerRight={systemHeader && route === CHANNEL ? <View style={{ flexDirection: "row", alignItems: "center" }}><IconButton icon="sliders" label={L("Settings", "设置")} onPress={openTeam} testID="settings-top" /></View>
              : systemHeader && (starOf(route) || actsOf(route)) ? <View style={{ flexDirection: "row", alignItems: "center" }}><If when={starOf(route)}>{(s) => <StarButton star={s()} />}</If><If when={actsOf(route)}>{(a) => <TaskActButtons acts={a()} />}</If></View> : prBarOf(route)?.right()}
            // Windows: the page's own opaque fill (the window's color) would hide the Acrylic under the floating pane.
            contentBackground={!(platform.os === "windows" && seeThrough(route))}
            style={{ backgroundColor: seeThrough(route) ? "transparent" : colors.background }}
          >
            {content(route)}
          </NavPage>
        )}
      </NavStack>
      <If when={!wide() && !touch && drawer()}>
        <View testID="drawer-dismiss" role="button" accessibilityLabel={L("Close sidebar", "关闭侧栏")} onPress={() => drawer.set(false)} pan={{ x: drawerX }} onPanStart={() => { Keyboard.dismiss(); drawerDragging.set(true); }} onPanEnd={finishDrawerPan} style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: "rgba(0,0,0,0.08)" }} />
      </If>
      </View>

      {/* A report opened from a message: a dialog over the window, closed with Escape, a press beside it or its close button. */}
      <If when={!touch}>
        <Dialog
          testID="doc-dialog"
          open={!!shownDoc()}
          autoFocus={false}
          animation="fade"
          onOpenChange={({ open }) => { if (!open) docs.reading.set(null); }}
          backdropClass="bg-scrim"
          style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: readerWide() ? 0 : 32, pointerEvents: "box-none" }}
        >
          <View testID="doc-side" style={{
            width: readerWide() ? "100%" : Math.min(windowSize().width - 64, READER_WIDTH + 120), height: "100%", maxHeight: readerWide() ? "100%" : 1000,
            borderRadius: readerWide() ? 0 : corner.dialog, borderCurve: "continuous", borderWidth: readerWide() ? 0 : 0.5, borderColor: colors.border,
            backgroundColor: colors.background, overflow: "hidden", boxShadow: readerWide() ? "none" : "0 18px 48px rgba(0,0,0,0.22)",
          }}>
            {readerPane()}
          </View>
        </Dialog>
      </If>

      {/* A touch screen: the sidebar is a sheet from the left edge, the report reader one from the bottom over the chat. */}
      <If when={touch}>
        <Sheet
          side="left"
          open={drawer() && !wide()}
          onOpenChange={({ open }) => { if (!open) drawer.set(false); }}
          backdropClass="bg-scrim"
          popupStyle={{ width: drawerWidth(), paddingTop: safeArea().top, ...drawerGlass() }}
        >
          <View testID="drawer" pan={{ x: sheetPanX }} onPanEnd={(e) => { sheetPanX.set(0); if (!e.cancelled && e.translation.x < -45) drawer.set(false); }} style={{ flex: 1 }}>
            {sidebar(true)}
          </View>
        </Sheet>
        <Sheet
          side="bottom"
          open={!!shownDoc()}
          onOpenChange={({ open }) => { if (!open) docs.reading.set(null) }}
          closeOnSwipe
          backdropClass="bg-scrim"
          popupStyle={{
            height: windowSize().height - safeArea().top - 8, paddingBottom: safeArea().bottom, overflow: "hidden",
            borderTopLeftRadius: corner.sheet, borderTopRightRadius: corner.sheet, borderCurve: "continuous", backgroundColor: colors.background,
          }}
        >
          <View testID="doc-sheet" style={{ flex: 1 }}>{readerPane()}</View>
        </Sheet>
      </If>

      <PrMergeDialog bridge={prBridge} merge={prMerge} />

      <SettingsToast state={settings.toast} />
      <If when={toast()}>
        {(t) => (
          <Overlay style={{ top: touch ? safeArea().top + 8 : size.bar + 10, left: 0, right: 0, alignItems: "center", paddingHorizontal: 12, pointerEvents: "box-none" }}>
            <ToastStack placement="topCenter" onCancel={() => toast.set(null)}
              motion={reduceMotion() ? { duration: 0 } : undefined}
              style={{ width: "100%", maxWidth: 520 }}>
              <Toast testID="decision-notification" transitionStatus="present" swipeDirection="up"
                accessibilityLabel={L(`New decision ${t().ref}: ${t().text}`, `新决策 ${t().ref}：${t().text}`)}
                onDismissRequest={() => toast.set(null)}
                style={{ width: "100%", flexDirection: "row", alignItems: "flex-start", borderRadius: radius.card,
                  borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
                  boxShadow: "0 4px 16px rgba(0,0,0,0.12)" }}>
                <BaseButton testID="toast" accessibilityLabel={L(`View ${t().ref}`, `查看 ${t().ref}`)}
                  class="focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
                  onPress={() => {
                    const ref = t().ref;
                    toast.set(null);
                    pick(ref);
                  }}
                  style={{ flex: 1, minWidth: 0, minHeight: 44, padding: 12, alignItems: "stretch", gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Indicator status="waiting" />
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: "600", color: colors.muted, numberOfLines: 1 }}>
                      {L(`New decision ${t().ref}`, `新决策 ${t().ref}`)}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 16, color: colors.text, numberOfLines: 2 }}>{shortGitHubRefs(t().text)}</Text>
                </BaseButton>
                <BaseButton testID="dismiss-decision-notification" accessibilityLabel={L("Dismiss notification", "关闭通知")}
                  onPress={() => toast.set(null)} class="focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
                  style={{ width: 44, height: 44, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  <Icon name="close" size={16} tint={colors.muted} />
                </BaseButton>
              </Toast>
            </ToastStack>
          </Overlay>
        )}
      </If>

      <MediaViewer />
      <HelpSheet open={help()} onClose={() => help.set(false)} />
      <If when={c.dropping()}>
        {(files) => <DropTarget files={files()} />}
      </If>
    </View>
  );
}

/** What a file drag over the window shows: the whole window becomes the target, saying what the drop will do. */
export function DropTarget(props: { files: string[] }) {
  const names = () => props.files.map((u) => { const n = u.split(/[\\/]/).pop() ?? ""; try { return decodeURIComponent(n); } catch { return n; } });
  const images = () => names().filter((n) => imageType(undefined, n)).length;
  const docs = () => names().filter((n) => !imageType(undefined, n) && !!textDocName(undefined, n)).length;
  const attachable = () => images() + docs();
  const detail = () => {
    const n = names().length;
    if (n === 0) return L("Images and Markdown/text files are added to the message", "图片和 Markdown/文本文件会添加到消息中");
    if (attachable() === 0) return L("Only images and Markdown/text files can be sent", "只能发送图片和 Markdown/文本文件");
    if (attachable() < n) return L(`${attachable()} of ${n} files can be attached`, `${n} 个文件中有 ${attachable()} 个可以添加`);
    if (n === 1) return names()[0];
    if (docs() === 0) return L(`${n} images`, `${n} 张图片`);
    if (images() === 0) return L(`${n} text files`, `${n} 个文本文件`);
    return L(`${images()} images and ${docs()} text files`, `${images()} 张图片和 ${docs()} 个文本文件`);
  };
  const ok = () => names().length === 0 || attachable() > 0;
  return (
    <View testID="drop-target" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, padding: 12, pointerEvents: "none" }}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, borderRadius: 20, borderCurve: "continuous", borderWidth: 2, borderStyle: "dashed", borderColor: ok() ? colors.accent : colors.faint, backgroundColor: alpha(colors.background, 0.88) }}>
        <View style={{ width: 56, height: 56, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: ok() ? tints.accent : colors.raised }}>
          <Icon name="image" size={28} tint={ok() ? colors.accent : colors.muted} />
        </View>
        <Text style={{ fontSize: 17, fontWeight: "600", color: colors.text }}>{L("Drop to attach", "松开以添加附件")}</Text>
        <Text testID="drop-detail" style={{ fontSize: 14, color: colors.muted, numberOfLines: 1, maxWidth: 360 }}>{detail()}</Text>
      </View>
    </View>
  );
}
