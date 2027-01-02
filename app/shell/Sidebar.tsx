import { safeArea, Scroll, signal, Storage, Text, untracked, View, computed, effect, Image } from "nsh";
import type { Signal } from "nsh";
import { isAvailable as hasWindow, titleBar } from "nsh/desktop";
import { L } from "../i18n";
import { alpha, Badge, Button, colors, Count, Icon, IconButton, Indicator, Input as TextField, isDark, MenuRow, radius, SidebarRow, size, TaskMark, touch } from "../ui";
import { desktopChrome, EDGE_FADE, fadeBottom, fadeTop, sidebarInset } from "../ui/chrome";
import logoDark from "../logo-dark.png";
import logoLight from "../logo-light.png";
import { answeredIds, isQueued, needsLabel, waiting, type TaskInfo } from "../hub";
import { fleetTotals } from "../state/machines";
import { prCounts } from "../prs";
import type { Hub } from "../net/hub-client";
import type { Channels } from "../state/channels";
import { CHANNELS_SHOWN } from "../state/channels";
import type { Prefs } from "../state/prefs";
import { KEYS } from "../state/prefs";
import { UserMenu } from "./UserMenu";
import { starColor, starLabel } from "../ui/star";
import { confirmEndTask, STATE_OF, since, toggleStar } from "../tasks/task-meta";

const MONO = "monospace";
/** Starred tasks the sidebar lists before "Show N more". */
const STARS_SHOWN = 8;

/** A section heading; pass `open` to make the section collapsible by clicking the heading. */
function SideHeading(props: { title: string; count?: number | string; accent?: boolean; open?: Signal<boolean>; testID?: string }) {
  const o = props.open;
  return (
    <View testID={props.testID} onPress={o ? () => o.set(!o()) : undefined} role={o ? "button" : undefined} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 20, paddingTop: 18, paddingBottom: 6, cursor: o ? "pointer" : undefined }}>
      <Text style={{ flexShrink: 1, fontSize: 12, fontWeight: "600", color: colors.muted, letterSpacing: 0.4 }}>{props.title}</Text>
      <If when={o}><Icon name={o?.() ? "chevron-up" : "chevron-down"} size={12} tint={colors.faint} /></If>
      <View style={{ flex: 1 }} />
      <If when={props.count}>
        <If when={props.accent} else={<Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{String(props.count)}</Text>}>
          <Count value={props.count!} />
        </If>
      </If>
    </View>
  );
}

function SideEmpty(props: { text: string }) {
  return <Text style={{ fontSize: 13.5, color: colors.faint, paddingHorizontal: 20, paddingVertical: 6 }}>{props.text}</Text>;
}

export function Sidebar(props: {
  hub: Hub;
  prefs: Prefs;
  /** Cards the owner answered, including replies still in the outbox, so 待你决定 updates the moment one is sent. */
  answered?: () => Set<string>;
  target: () => string | null;
  onPick: (ref: string) => void;
  /** Set a question aside: it leaves 待你决定 and is not asked again. */
  onIgnore: (ref: string) => void;
  task: () => string | null;
  onTask: (id: string) => void;
  /** The Machines page, or one machine's, is shown. */
  machines: () => boolean;
  onMachines: () => void;
  onSettings: () => void;
  onRules: () => void;
  prs: () => boolean;
  onPrs: () => void;
  tasks: () => boolean;
  onTasks: () => void;
  reports: () => boolean;
  onReports: () => void;
  channels: Channels;
  channel: () => string | null;
  onChannel: (slug: string) => void;
  onHelp: () => void;
  onClose?: () => void;
  chrome?: boolean;
  onCollapse?: () => void;
  home: () => boolean;
  onHome: () => void;
  /** Unread messages in the channel on this device, and reading them all. */
  unread: () => number;
  onReadAll: () => void;
}) {
  /** Archived channels stay folded under one row; the open one stays in place so the selection doesn't vanish. */
  const showArchived = signal(false);
  const archivedChannels = () => props.channels.list().filter((c) => c.status === "archived" && c.slug !== props.channel());
  const s = () => props.hub.status();
  const fleet = computed(() => fleetTotals(s()));
  const prStats = computed(() => prCounts(props.hub.prs().items));
  const activeList = computed(() => s()?.active ?? []);
  const recentList = computed(() => s()?.recent ?? []);
  const activeIds = computed(() => new Set(activeList().map((a) => a.id)));
  const queued = computed(() => recentList().filter((t) => !activeIds().has(t.id) && isQueued(t.state)));
  const recent = computed(() => recentList().filter((t) => !activeIds().has(t.id) && !isQueued(t.state)).slice(0, 6));
  const channelUnread = computed(() => {
    const m = new Map<string, number>();
    for (const c of props.channels.list()) m.set(c.slug, props.channels.unread(c));
    return m;
  });
  const unreadOf = (slug: string) => channelUnread().get(slug) ?? 0;
  const channelUnreadTotal = computed(() => {
    let n = 0;
    for (const v of channelUnread().values()) n += v;
    return n;
  });
  // the hub closes a decision on its next tick: one the channel already shows answered leaves the list now
  // 排队 starts open and 最近 collapsed; the heading toggles each (owner, T-0987; 排队 open by default, T-1097).
  const queuedOpen = signal(true);
  const recentOpen = signal(false);
  // Channels fold like Slack sections: folded, only the open channel and ones with unread stay (owner, T-9158).
  // Folded by default; opened, the most recently active few show and the quiet rest sit under "More" (owner, T-10851).
  // the fold is remembered: once opened (or folded again) it stays that way across launches
  const channelsOpen = signal(false);
  const channelsPrefReady = signal(false);
  void Storage.getItem(KEYS.channelsOpen).then((v) => {
    if (v === "1") channelsOpen.set(true);
    channelsPrefReady.set(true);
  }).catch(() => channelsPrefReady.set(true));
  effect(() => {
    const open = channelsOpen();
    if (!channelsPrefReady()) return;
    if (open) Storage.setItem(KEYS.channelsOpen, "1");
    else Storage.removeItem(KEYS.channelsOpen);
  });
  const showMoreChannels = signal(false);
  const activeChannels = () => props.channels.list().filter((c) => c.status !== "archived" || c.slug === props.channel());
  const visibleChannels = () => {
    const all = activeChannels();
    if (!channelsOpen()) return all.filter((c) => c.slug === props.channel() || unreadOf(c.slug) > 0);
    if (showMoreChannels() || all.length <= CHANNELS_SHOWN + 1) return all;
    return all.filter((c, i) => i < CHANNELS_SHOWN || c.slug === props.channel() || unreadOf(c.slug) > 0);
  };
  const hiddenChannels = () => (channelsOpen() ? activeChannels().length - visibleChannels().length : 0);
  const waits = computed(() => { const done = props.answered?.() ?? answeredIds(props.hub.events()); return waiting(s()).filter((d) => !done.has(d.id)); });
  const starItem = (t: Pick<TaskInfo, "id" | "title" | "agent" | "state">) => (props.hub.stars.ready()
    ? <MenuRow testID={`side-star-${t.id}`} icon={props.hub.stars.has(t.id) ? "star-filled" : "star"} label={starLabel(props.hub.stars.has(t.id))} onSelect={() => void toggleStar(props.hub.stars, t)} /> : null);
  // a long list stays out of the way of the sections below it
  const starsOpen = signal(true), allStars = signal(false);
  const shownStars = () => (!starsOpen() ? [] : allStars() ? props.hub.stars.list() : props.hub.stars.list().slice(0, STARS_SHOWN));
  // the sidebar's right-click menu: end a task that can't go on without opening it
  const endTask = async (id: string, done: boolean) => {
    const running = (s()?.active ?? []).some((a) => a.id === id);
    if (await confirmEndTask(id, done, running)) await props.hub.api("POST", "/api/tasks/cancel", done ? { id, done: true } : { id }).catch(() => {});
  };
  const taskItems = (id: string) => [
    <MenuRow testID={`side-done-${id}`} icon="check" label={L("Mark as done", "标记完成")} onSelect={() => void endTask(id, true)} />,
    <MenuRow testID={`side-cancel-${id}`} icon="close" danger label={L("Cancel task", "取消任务")} onSelect={() => void endTask(id, false)} />,
  ];
  const queue = () => {
    const q = s()?.tasks;
    return [
      { key: "proposed", label: L("To approve", "待批准"), n: q?.proposed },
      { key: "inbox", label: L("Queued", "排队"), n: q?.inbox },
      { key: "blocked", label: L("Blocked", "阻塞"), n: q?.blocked },
      { key: "failed", label: L("Failed", "失败"), n: q?.failed },
      { key: "done", label: L("Done", "完成"), n: q?.done },
    ];
  };
  const rowText = () => ({ flex: 1, minWidth: 0, fontSize: 14.5, color: colors.text, numberOfLines: 1 }) as const;
  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <View
        desktop={{ windowDrag: true }}
        // the floating panel starts below the window's top: its row stays centered on the title bar, level with the window controls
        style={{ height: props.chrome ? size.bar - sidebarInset : size.bar, paddingBottom: props.chrome ? sidebarInset : 0, flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: (props.chrome && hasWindow ? Math.max(0, titleBar().left - sidebarInset) : 0) + 18, paddingRight: 10 }}
      >
        {/* The app icon's shaded ribbon 8 without its dark tile: cream over a dark appearance, ink over a light one. It sits
            in the rows' icon column, and the name starts where their labels do. */}
        <Image src={isDark() ? logoDark : logoLight} accessibilityLabel="" style={{ width: 18, height: 18, marginLeft: 2, marginRight: -2 }} />
        <Text style={{ flex: 1, fontSize: props.chrome && desktopChrome ? 14 : 16, fontWeight: "600", color: colors.text }}>Noop</Text>
        <If when={props.onClose}>
          <IconButton icon="close" label={L("Close menu", "收起菜单")} onPress={() => props.onClose?.()} />
        </If>
        <If when={props.onCollapse}>
          <IconButton icon="sidebar" size={props.chrome && desktopChrome ? "sm" : undefined} label={L("Hide sidebar", "隐藏侧栏")} tooltip={false} onPress={() => props.onCollapse?.()} />
        </If>
      </View>
      {/* The list fades out under the header and above the account row (`EDGE_FADE`), neither parted from it by a
          hairline, rather than being cut off at its edges; its ends clear the fades, so its first and last rows read in
          full at rest. The top fade is on a view around the scroll: a view takes one mask. */}
      <View style={{ flex: 1, minWidth: 0, maskImage: fadeTop() }}>
      <Scroll testID="sidebar-scroll" style={{ flex: 1, minWidth: 0, maskImage: fadeBottom() }}>
        {/* Keep intrinsic text widths from expanding the scrollable content. */}
        <View style={{ width: "100%", minWidth: 0, overflow: "hidden", paddingBottom: 16 }}>
          <View style={{ paddingTop: EDGE_FADE }}>
            <SidebarRow onPress={props.onHome} selected={props.home()} title={L("Channel", "主会话")} menu={<>
              <MenuRow testID="read-all" disabled={!props.unread()} label={L("Mark all as read", "全部标为已读")} onSelect={props.onReadAll} />
            </>}>
              <Icon name="chat" size={17} tint={props.home() ? colors.text : colors.muted} />
              <Text style={{ ...rowText(), fontWeight: "600" }}>{L("Channel", "主会话")}</Text>
              <If when={waits().length && !props.unread()}>
                <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{L(`${waits().length} to decide`, `${waits().length} 待决定`)}</Text>
              </If>
              <If when={props.unread()}>
                <Count testID="channel-unread" accessibilityLabel={L(`${props.unread()} unread`, `${props.unread()} 条未读`)} value={props.unread()} />
              </If>
            </SidebarRow>
            <SidebarRow onPress={props.onPrs} selected={props.prs()} title={L("Pull Requests", "合并请求")}>
              <Icon name="git-pr" size={17} tint={props.prs() ? colors.text : prStats().ready ? colors.up : colors.muted} />
              <Text testID="sidebar-prs" style={{ ...rowText(), color: props.prs() ? colors.text : colors.muted }}>{L("Pull Requests", "合并请求")}</Text>
              <If when={prStats().ready > 0} else={
                <If when={prStats().conflicts > 0}>
                  <Badge label={String(prStats().conflicts)} variant="warn" size="sm" pill />
                </If>
              }>
                <Badge testID="sidebar-prs-ready" label={String(prStats().ready)} variant="success" solid size="sm" pill />
              </If>
            </SidebarRow>
            <SidebarRow onPress={props.onMachines} selected={props.machines()} title={L(`Machines, ${fleet().online} online, ${fleet().working} at work`, `机器，${fleet().online} 台在线，${fleet().working} 个在工作`)}>
              <Icon name="machines" size={17} tint={props.machines() ? colors.text : colors.muted} />
              <Text testID="sidebar-machines" style={{ ...rowText(), color: props.machines() ? colors.text : colors.muted }}>{L("Machines", "机器")}</Text>
              <If when={s()}>
                <Text testID="sidebar-machines-note" style={{ fontSize: 12, color: fleet().online ? colors.faint : colors.warn, fontVariant: ["tabular-nums"] }}>
                  {fleet().working ? L(`${fleet().working} at work`, `${fleet().working} 个在工作`) : L(`${fleet().online} online`, `${fleet().online} 台在线`)}
                </Text>
              </If>
            </SidebarRow>
            <SidebarRow onPress={props.onReports} selected={props.reports()} title={L("Reports", "报告")}>
              <Icon name="document" size={17} tint={props.reports() ? colors.text : colors.muted} />
              <Text testID="sidebar-reports" style={{ ...rowText(), color: colors.muted }}>{L("Reports", "报告")}</Text>
            </SidebarRow>
            <SidebarRow onPress={props.onTasks} selected={props.tasks()} title={L("All tasks", "全部任务")}>
              <Icon name="layers" size={17} tint={colors.muted} />
              <Text style={{ ...rowText(), color: colors.muted }}>{L("All tasks", "全部任务")}</Text>
            </SidebarRow>
          </View>
          <SideHeading title={L("Needs your decision", "待你决定")} count={waits().length || undefined} accent />
          <Each of={waits()} key={(d) => d.id}>
            {(d) => (
              <SidebarRow onPress={() => props.onPick(d().id)} title={d().id} menu={<>
                <MenuRow testID={`side-ignore-${d().id}`} label={L("Ignore, you decide", "忽略，你来定")} onSelect={() => props.onIgnore(d().id)} />
                {d().task ? taskItems(d().task!) : null}
              </>}>
                <Indicator status="waiting" />
                <Text style={rowText()}>{d().question || d().id}</Text>
                <Text style={{ fontFamily: MONO, fontSize: 12, color: colors.faint }}>{d().id}</Text>
              </SidebarRow>
            )}
          </Each>
          <If when={!waits().length}>
            <SideEmpty text={L("Nothing to do. The team is on it.", "没有待办，团队在自己推进")} />
          </If>

          <If when={props.hub.stars.list().length}>
            <SideHeading testID="side-stars" open={starsOpen} title={L("Starred", "星标")} count={props.hub.stars.list().length} />
            <Each of={shownStars()} key={(t) => t.id}>
              {(t) => (
                <SidebarRow onPress={() => props.onTask(t().id)} selected={props.task() === t().id} title={`${t().id} · ${STATE_OF()[t().state ?? ""]?.[0] ?? ""}`}
                  menu={<MenuRow testID={`side-unstar-${t().id}`} icon="star-filled" label={starLabel(true)} onSelect={() => void toggleStar(props.hub.stars, { ...t(), agent: t().agent ?? "" })} />}>
                  <TaskMark state={t().state} />
                  <Text testID={`star-${t().id}`} style={rowText()}>{t().title}</Text>
                  <Icon name="star-filled" size={12} tint={starColor()} />
                </SidebarRow>
              )}
            </Each>
            <If when={starsOpen() && !allStars() && props.hub.stars.list().length > STARS_SHOWN}>
              <SidebarRow onPress={() => allStars.set(true)} title={L("Show all starred tasks", "显示全部星标任务")}>
                <Text testID="stars-more" style={{ ...rowText(), fontSize: 13.5, color: colors.muted }}>{L(`Show ${props.hub.stars.list().length - STARS_SHOWN} more`, `还有 ${props.hub.stars.list().length - STARS_SHOWN} 个`)}</Text>
              </SidebarRow>
            </If>
          </If>

          <SideHeading title={L("In progress", "进行中")} count={activeList().length || undefined} />
          <Each of={activeList()} key={(a) => a.id}>
            {(a) => (
                              <SidebarRow onPress={() => props.onTask(a().id)} selected={props.task() === a().id} title={`${a().id} · ${a().agent}${a().host ? ` @ ${a().host}` : ""}`} menu={<>{starItem(a())}{taskItems(a().id)}</>}>
                  <Indicator status="running" />
                  <Text style={rowText()}>{a().title}</Text>
                  <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{since(a().started)}</Text>
                </SidebarRow>
            )}
          </Each>
          <If when={!activeList().length}>
            <SideEmpty text={L("Idle", "空闲")} />
          </If>

          <If when={queued().length}>
            <SideHeading testID="side-queued" open={queuedOpen} title={L("Queued", "排队")} count={queued().length} />
            <Each of={queuedOpen() ? queued() : []} key={(a) => a.id}>
              {(a) => (
                                <SidebarRow onPress={() => props.onTask(a().id)} selected={props.task() === a().id} title={`${a().id} · ${STATE_OF()[a().state ?? ""]?.[0] ?? ""}`} menu={<>{starItem(a())}{taskItems(a().id)}</>}>
                  <TaskMark state={a().state} />
                  <Text style={{ ...rowText(), color: colors.muted }}>{a().title}</Text>
                  <Text style={{ maxWidth: "50%", minWidth: 0, flexShrink: 1, numberOfLines: 1, fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{a().state === "waiting" ? L("Waiting on subtasks", "等子任务") : a().state === "parked" ? L("Waiting", "等待") : a().state === "nohost" ? L(`Waiting for ${needsLabel((a() as { needs?: string }).needs)}`, `等 ${needsLabel((a() as { needs?: string }).needs)}`) : L("Queued", "排队中")}</Text>
                </SidebarRow>
              )}
            </Each>
          </If>
          <If when={recent().length}>
            <SideHeading testID="side-recent" open={recentOpen} title={L("Recent", "最近")} />
            <Each of={!recentOpen() ? [] : recent()} key={(a) => a.id}>
              {(a) => (
                <SidebarRow onPress={() => props.onTask(a().id)} selected={props.task() === a().id} title={`${a().id} · ${STATE_OF()[a().state ?? ""]?.[0] ?? ""}`} menu={props.hub.stars.ready() ? starItem(a())! : undefined}>
                  <TaskMark state={a().state} />
                  <Text style={{ ...rowText(), color: colors.muted }}>{a().title}</Text>
                  <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{since(a().updated)}</Text>
                </SidebarRow>
              )}
            </Each>
          </If>

          <If when={props.channels.list().length}>
            <SideHeading testID="side-channels" open={channelsOpen} title={L("Channels", "Channels")} count={channelUnreadTotal() || undefined} accent />
            <Each of={visibleChannels()} key={(c) => c.slug}>
              {(c) => (
                <SidebarRow onPress={() => props.onChannel(c().slug)} selected={props.channel() === c().slug} title={c().goal || c().name}>
                  <Text style={{ width: 17, textAlign: "right", fontSize: 15, color: colors.faint }}>#</Text>
                  <Text testID={`side-channel-${c().slug}`} style={{ ...rowText(), color: c().status === "archived" || c().stale ? colors.faint : unreadOf(c().slug) ? colors.text : colors.muted, fontWeight: unreadOf(c().slug) ? "600" : "400" }}>{c().name}</Text>
                  <If when={unreadOf(c().slug)} else={
                    <If when={c().status !== "archived" && c().stale}>
                      <Text style={{ fontSize: 12.5, color: colors.faint }}>{L("Quiet 7d", "7 天无动静")}</Text>
                    </If>
                  }>
                    <Text testID={`side-channel-unread-${c().slug}`} style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent, fontVariant: ["tabular-nums"] }}>{String(unreadOf(c().slug))}</Text>
                  </If>
                </SidebarRow>
              )}
            </Each>
            <If when={channelsOpen() && (showMoreChannels() || hiddenChannels() > 0)}>
              <SidebarRow onPress={() => showMoreChannels.set(!showMoreChannels())} title={L("More channels", "更多 Channel")}>
                <View style={{ width: 17, alignItems: "flex-end" }}><Icon name={showMoreChannels() ? "chevron-down" : "chevron"} size={12} tint={colors.faint} /></View>
                <Text testID="side-channels-more" style={{ ...rowText(), color: colors.faint }}>{showMoreChannels() ? L("Show less", "收起") : L("More", "更多")}</Text>
                <If when={!showMoreChannels()}>
                  <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{String(hiddenChannels())}</Text>
                </If>
              </SidebarRow>
            </If>
            <If when={channelsOpen() && archivedChannels().length}>
              <SidebarRow onPress={() => showArchived.set(!showArchived())} title={L("Archived channels", "已归档的 Channel")}>
                <View style={{ width: 17, alignItems: "flex-end" }}><Icon name={showArchived() ? "chevron-down" : "chevron"} size={12} tint={colors.faint} /></View>
                <Text testID="side-channels-archived" style={{ ...rowText(), color: colors.faint }}>{L("Archived", "已归档")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{String(archivedChannels().length)}</Text>
              </SidebarRow>
              <If when={showArchived()}>
                <Each of={archivedChannels()} key={(c) => c.slug}>
              {(c) => (
                <SidebarRow onPress={() => props.onChannel(c().slug)} selected={props.channel() === c().slug} title={c().goal || c().name}>
                  <Text style={{ width: 17, textAlign: "right", fontSize: 15, color: colors.faint }}>#</Text>
                  <Text testID={`side-channel-${c().slug}`} style={{ ...rowText(), color: c().status === "archived" || c().stale ? colors.faint : unreadOf(c().slug) ? colors.text : colors.muted, fontWeight: unreadOf(c().slug) ? "600" : "400" }}>{c().name}</Text>
                  <If when={unreadOf(c().slug)} else={
                    <If when={c().status !== "archived" && c().stale}>
                      <Text style={{ fontSize: 12.5, color: colors.faint }}>{L("Quiet 7d", "7 天无动静")}</Text>
                    </If>
                  }>
                    <Text testID={`side-channel-unread-${c().slug}`} style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent, fontVariant: ["tabular-nums"] }}>{String(unreadOf(c().slug))}</Text>
                  </If>
                </SidebarRow>
              )}
                </Each>
              </If>
            </If>
          </If>

          <If when={queue().some((q) => q.n && q.key !== "done" && q.key !== "proposed")}>
            <Text style={{ fontSize: 13, color: colors.faint, paddingHorizontal: 20, paddingTop: 18, fontVariant: ["tabular-nums"] }}>
              {queue().filter((q) => q.n && q.key !== "done" && q.key !== "proposed").map((q) => `${q.label} ${q.n}`).join(" · ")}
            </Text>
          </If>
        </View>
      </Scroll>
      </View>
      {/* The account row follows the list's fade with no gap above it: the list fades straight into it. */}
      <View
        style={{
          minHeight: touch ? 56 : undefined,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 10,
          paddingBottom: touch ? safeArea().bottom : 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <UserMenu hub={props.hub} onSettings={props.onSettings} onRules={props.onRules} reads={props.channels.reads} prefs={props.prefs} />
        </View>
      </View>
    </View>
  );
}

/** One channel: its goal (editable), archive, and the tasks and cards that belong to it, newest first. */
/** A channel's head above its conversation: name and purpose together, actions out of the way. The conversation itself is the main chat's. */
export function ChannelHeader(props: { channels: Channels; slug: string }) {
  const ch = () => props.channels.list().find((c) => c.slug === props.slug);
  const editing = signal(false);
  const goal = signal("");
  const name = signal("");
  const busy = signal(false);
  const saveGoal = async () => {
    busy.set(true);
    const n = untracked(name).trim(), g = untracked(goal).trim(), c = ch()!;
    const patch = { ...(n && n !== c.name ? { name: n } : {}), ...(g !== c.goal ? { goal: g } : {}) };
    if (!Object.keys(patch).length || (await props.channels.save(props.slug, patch))) editing.set(false);
    busy.set(false);
  };
  return (
    <View testID="channel-page" style={{ paddingTop: 8, paddingBottom: 12 }}>
        <If when={ch()} else={<Text style={{ fontSize: 14, color: colors.faint }}>{L("Loading…", "读取中…")}</Text>}>
          {/* header: a channel reads like a room, name and purpose together, actions out of the way */}
          <View testID="channel-header" style={{ flexDirection: "row", alignItems: "flex-start", gap: 14, paddingBottom: 8 }}>
            <View style={{ width: 44, height: 44, borderRadius: radius.card, alignItems: "center", justifyContent: "center", backgroundColor: alpha(colors.accent, 0.12) }}>
              <Text style={{ fontSize: 22, fontWeight: "700", color: colors.accent }}>#</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text style={{ flexShrink: 1, fontSize: 20, fontWeight: "700", color: colors.text, numberOfLines: 1 }}>{ch()!.name}</Text>
                <If when={ch()!.status === "archived"}><View testID="channel-archived"><Badge label={L("Archived", "已归档")} variant="warn" /></View></If>
                <If when={ch()!.status === "active" && ch()!.stale}><View testID="channel-stale"><Badge label={L("Quiet 7 days", "7 天无动静")} /></View></If>
              </View>
              <If when={editing()} else={
                <Text testID="channel-goal" style={{ fontSize: 14.5, lineHeight: 21, color: ch()!.goal ? colors.muted : colors.faint, userSelect: "text" }}>{ch()!.goal || L("No goal yet", "还没有目标")}</Text>
              }>
                <View style={{ gap: 8, paddingTop: 4 }}>
                  <TextField
                    testID="channel-name-input"
                    value={name()}
                    onChange={name.set}
                    onSubmit={() => void saveGoal()}
                    placeholder={L("Channel name", "Channel 名称")}
                  />
                  <TextField
                    testID="channel-goal-input"
                    autoCorrect
                    value={goal()}
                    onChange={goal.set}
                    onSubmit={() => void saveGoal()}
                    placeholder={L("What this channel is for: the team assigns work by it", "这个 channel 是做什么的，团队按它归类工作")}
                  />
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <Button testID="channel-save-goal" variant="primary" label={L("Save", "保存")} disabled={busy()} onPress={() => void saveGoal()} />
                    <Button testID="channel-cancel-goal" variant="ghost" label={L("Cancel", "取消")} onPress={() => editing.set(false)} />
                  </View>
                </View>
              </If>
            </View>
            <View style={{ flexDirection: "row", gap: 4 }}>
              <If when={!editing()}>
                <Button testID="channel-edit-goal" variant="ghost" label={L("Edit", "编辑")} onPress={() => { name.set(ch()!.name); goal.set(ch()!.goal); editing.set(true); }} />
              </If>
              <Button testID="channel-archive" variant="ghost" label={ch()!.status === "archived" ? L("Unarchive", "取消归档") : L("Archive", "归档")}
                onPress={() => void props.channels.save(props.slug, { archived: ch()!.status !== "archived" })} />
            </View>
          </View>
        </If>
    </View>
  );
}
