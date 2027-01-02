import { computed, List, signal, Text, untracked, View } from "nsh";
import { Menu } from "nsh/base";
import { alpha, Button, colors, focusRing, hovered, Icon, type IndicatorStatus, MenuLabel, menuBox, menuEnter, MenuPanel, MenuRow, menuRow, MenuSep, radius, SearchField, size, TaskMark } from "../ui";
import { L } from "../i18n";
import { dayRangeLabel, groupByDay, type TaskInfo } from "../hub";
import type { Hub } from "../net/hub-client";
import { starColor } from "../ui/star";
import { clock, STATE_OF } from "./task-meta";

const MONO = "monospace";

const HISTORY_PAGE = 50;

/** The history's status filter: id, label and the dot it shows (cloud/src/tools.ts HISTORY_FILTERS holds the states). */
export const HISTORY_FILTER = (): [string, string, IndicatorStatus][] => [
  ["", L("All tasks", "全部任务"), "idle"],
  ["active", L("In progress", "进行中"), "running"],
  ["blocked", L("Needs your decision", "等你决定"), "waiting"],
  ["waiting", L("Queued or waiting", "排队或等待"), "queued"],
  ["done", L("Done", "完成"), "done"],
  ["failed", L("Failed or cancelled", "失败或取消"), "error"],
];
/** The history's order: id and label (cloud/src/tools.ts taskHistory sorts). */
export const HISTORY_SORT = (): [string, string][] => [
  ["", L("Recently updated", "最近更新")],
  ["created", L("Recently created", "最近创建")],
];
export const historyFilterLabel = (id: string) => HISTORY_FILTER().find((f) => f[0] === id)?.[1] ?? "";

/** The filter button beside the history's search: a menu of states, each marked with its dot; tinted while a filter is on. */
export function StatusFilter(props: { value: string; onPick: (id: string) => void; sort: string; onSort: (id: string) => void }) {
  const on = () => !!props.value;
  return (
    <Menu
      align="end"
      offset={6}
      margin={8}
      popupStyle={menuBox()} popupStartingStyle={menuEnter()}
      trigger={
        <View
          role="button"
          testID="task-filter"
          accessibilityLabel={on() ? L(`Filter: ${historyFilterLabel(props.value)}`, `筛选：${historyFilterLabel(props.value)}`) : L("Filter by status", "按状态筛选")}
          hoverStyle={hovered()}
          focusVisibleStyle={focusRing()}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, height: size.control, minWidth: size.control, paddingHorizontal: on() ? 10 : 0, borderRadius: radius.control, borderCurve: "continuous", borderWidth: 0.5,
            borderColor: on() ? alpha(colors.accent, 0.4) : alpha(colors.text, 0.14), backgroundColor: on() ? alpha(colors.accent, 0.1) : "transparent" }}
        >
          <Icon name="filter" size={15} tint={on() ? colors.accent : colors.muted} />
          <If when={on()}><Text style={{ fontSize: 13, fontWeight: "500", color: colors.accent }}>{historyFilterLabel(props.value)}</Text></If>
        </View>
      }
    >
      <MenuPanel style={{ minWidth: 200 }}>
        <MenuLabel label={L("Status", "状态")} />
        <Each of={HISTORY_FILTER()}>
          {(f) => (
            <MenuRow testID={`task-filter-${f()[0] || "all"}`} label={f()[1]} checked={f()[0] === props.value}
              lead={f()[0] ? <TaskMark state={f()[0]} /> : <Icon name="layers" size={menuRow.icon} tint={colors.muted} />}
              onSelect={() => f()[0] !== props.value && props.onPick(f()[0])} />
          )}
        </Each>
        <MenuSep />
        <MenuLabel label={L("Sort by", "排序")} />
        <Each of={HISTORY_SORT()}>
          {(o) => (
            <MenuRow testID={`task-sort-${o()[0] || "updated"}`} label={o()[1]} checked={o()[0] === props.sort}
              icon={o()[0] ? "plus" : "pencil"}
              onSelect={() => o()[0] !== props.sort && props.onSort(o()[0])} />
          )}
        </Each>
      </MenuPanel>
    </Menu>
  );
}

/** 全部任务: every task the team has, newest first, a page at a time. */
export function TaskHistory(props: { hub: Hub; wide: boolean; onTask: (id: string) => void }) {
  const tasks = signal<TaskInfo[]>([]);
  const total = signal<number | null>(null);
  const error = signal("");
  const loading = signal(false);
  const query = signal("");
  const searched = signal(""); // the query the shown results are for
  const searching = signal(false); // a first page is on its way (the field's spinner), not a "Load more"
  const state = signal(""); // the status filter: "" for every task, else a HISTORY_FILTER id
  const sort = signal(""); // the order: "" newest change first, "created" newest task first
  let asked = 0; // the newest request; an older answer that lands late is dropped
  let cursorPage = true; // the server supports `before`; older Workers ignore it and are detected below
  async function load(reset: boolean) {
    const mine = ++asked;
    loading.set(true);
    const offset = reset ? 0 : untracked(tasks).length;
    const q = reset ? untracked(query).trim() : untracked(searched);
    if (reset) { searched.set(q); searching.set(true); }
    const last = untracked(tasks).at(-1);
    const before = last ? (untracked(sort) === "created" ? last.created ?? last.updated : last.updated ?? last.created) : "";
    const existing = new Set(untracked(tasks).map((t) => t.id));
    for (;;) {
      const params = new URLSearchParams({ limit: String(HISTORY_PAGE), q, state: untracked(state), sort: untracked(sort) });
      if (!reset && cursorPage && before) params.set("before", before);
      else params.set("offset", String(offset));
      const r = await props.hub.api("GET", `/api/tasks?${params.toString()}`);
      if (mine !== asked) return;
      if (!r.ok) {
        loading.set(false);
        searching.set(false);
        error.set(r.status ? L(`Couldn’t load (${r.status})`, `读取失败（${r.status}）`) : L("Can’t reach the server", "连不上服务器"));
        return;
      }
      const page = (r.data.tasks as TaskInfo[] | undefined) ?? [];
      // An older Worker ignores `before` and repeats the first page: fall back to offset paging once.
      if (!reset && cursorPage && before && page.some((t) => existing.has(t.id))) {
        cursorPage = false;
        continue;
      }
      loading.set(false);
      searching.set(false);
      error.set("");
      tasks.set(reset ? page : [...untracked(tasks), ...page]);
      total.set(Number(r.data.total ?? 0));
      return;
    }
  }
  void load(true);
  const grouped = computed(() => groupByDay(tasks(), (t: TaskInfo) => t.updated ?? ""));
  type HistoryRow =
    | { key: "header"; kind: "header" }
    | { key: string; kind: "day"; newest: string; oldest: string }
    | { key: string; kind: "task"; task: TaskInfo };
  const rowsList = computed((): HistoryRow[] => {
    const out: HistoryRow[] = [{ key: "header", kind: "header" }];
    for (const g of grouped()) {
      out.push({ key: `day:${g.key}`, kind: "day", newest: g.newest, oldest: g.oldest });
      for (const t of g.items) out.push({ key: `task:${t.id}`, kind: "task", task: t });
    }
    return out;
  });
  const header = () => (
    <View style={{ gap: 12 }}>
      {/* searched on Return, not on every keystroke: each search reads every task on the server */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <SearchField
          style={{ flex: 1 }}
          testID="task-search"
          value={query()}
          onChange={query.set}
          onSubmit={() => void load(true)}
          onClear={() => { query.set(""); if (searched()) void load(true); }}
          placeholder={L("Search by ID, title or member", "搜索编号、标题或成员")}
          clearLabel={L("Clear search", "清除搜索")}
          loading={searching()}
          hint={query().trim() !== searched()}
        />
        <StatusFilter value={state()} onPick={(v) => { state.set(v); void load(true); }} sort={sort()} onSort={(v) => { sort.set(v); void load(true); }} />
      </View>
      <If when={error()}><Text style={{ fontSize: 14, color: colors.danger }}>{error()}</Text></If>
      <If when={state() && !searched() && total() !== null && !error()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text testID="task-filter-count" style={{ fontSize: 13, color: colors.faint }}>
            {total() === 0 ? L(`No ${historyFilterLabel(state()).toLowerCase()} tasks`, `没有${historyFilterLabel(state())}的任务`) : L(`${total()} ${historyFilterLabel(state()).toLowerCase()}`, `${total()} 个${historyFilterLabel(state())}`)}
          </Text>
          <View role="button" testID="task-filter-clear" onPress={() => { state.set(""); void load(true); }} hoverStyle={hovered()} focusVisibleStyle={focusRing()} style={{ paddingHorizontal: 4, paddingVertical: 2, borderRadius: 4 }}>
            <Text style={{ fontSize: 13, color: colors.muted, cursor: "pointer" }}>{L("Show all", "显示全部")}</Text>
          </View>
        </View>
      </If>
      <If when={searched() && total() !== null && !error()}>
        <Text style={{ fontSize: 13, color: colors.faint }}>
          {total() === 0
            ? L(`No tasks match “${searched()}”`, `没有与“${searched()}”匹配的任务`)
            : L(`${total()} ${total() === 1 ? "task matches" : "tasks match"} “${searched()}”`, `${total()} 个任务与“${searched()}”匹配`)}
        </Text>
      </If>
      <If when={!searched() && total() === 0 && !loading()}><Text style={{ fontSize: 14, color: colors.faint }}>{L("No tasks yet", "还没有任务")}</Text></If>
    </View>
  );
  const rowView = (row: HistoryRow) => {
    if (row.kind === "header") return header();
    if (row.kind === "day") {
      return <Text style={{ fontSize: 13, fontWeight: "500", color: colors.faint, marginTop: 8, marginBottom: 4 }}>{dayRangeLabel(row.newest, row.oldest)}</Text>;
    }
    const t = row.task;
    return (
      <View
        role="button"
        testID="task-row"
        accessibilityLabel={`${t.id} ${t.title}`}
        onPress={() => props.onTask(t.id)}
        hoverStyle={hovered()}
        focusVisibleStyle={focusRing()}
        style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 10, paddingVertical: 10, marginHorizontal: -10, borderRadius: 10 }}
      >
        {/* the dot sits on the title's line, the way a list marker does */}
        <View style={{ height: 21, justifyContent: "center" }}><TaskMark state={t.state} /></View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
            <Text style={{ flex: 1, minWidth: 0, fontSize: 15, lineHeight: 21, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>{t.title}</Text>
            <If when={props.hub.stars.has(t.id)}><View testID={`task-row-star-${t.id}`} style={{ alignSelf: "center" }}><Icon name="star-filled" size={12} tint={starColor()} /></View></If>
            <Text style={{ flexShrink: 0, fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{clock(t.updated ?? "")}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
            <Text style={{ flexShrink: 0, fontSize: 13, lineHeight: 18, color: STATE_OF()[t.state ?? ""]?.[1] ?? colors.muted }}>{STATE_OF()[t.state ?? ""]?.[0] ?? ""}</Text>
            <Text style={{ flexShrink: 0, fontFamily: MONO, fontSize: 12, color: colors.faint }}>{t.id}</Text>
            <If when={t.summary}><Text style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18, color: colors.muted, numberOfLines: 1 }}>{t.summary}</Text></If>
          </View>
        </View>
      </View>
    );
  };
  return (
    <View style={{ flex: 1 }}>
      <List
        testID="task-history"
        each={rowsList()}
        keyExtractor={(row) => row.key}
        estimatedItemSize={72}
        fadingEdgeLength={16}
        style={{ flex: 1 }}
        contentStyle={{ paddingHorizontal: props.wide ? 32 : 16, paddingVertical: 20 }}
      >
        {(item) => (
          <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", paddingBottom: item().kind === "header" ? 12 : 0 }}>
            {rowView(item())}
          </View>
        )}
      </List>
      <If when={total() !== null && tasks().length < total()!}>
        <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", paddingHorizontal: props.wide ? 32 : 16, paddingVertical: 12 }}>
          <Button testID="task-more" label={loading() ? L("Loading…", "读取中…") : L(`Load more (${total()! - tasks().length} left)`, `加载更多（还有 ${total()! - tasks().length} 个）`)} variant="secondary" disabled={loading()} onPress={() => void load(false)} />
        </View>
      </If>
    </View>
  );
}
