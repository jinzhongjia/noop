import { List, reduceMotion, Text, View, type InputRef, type Signal, type ViewStyle } from "nsh";
import { L } from "../i18n";
import {
  isStaleRc, prCounts, prStarTasks, shortRepoName, type PrFilter, type PrItem, type PrSnapshot,
} from "../prs";
import {
  alpha, Button, colors, corner, duration, focusRing, Icon, IconButton, Indicator, isDark, SearchField, Segmented, Spinner, tints, touch,
} from "../ui";
import { starColor } from "../ui/star";

export type PrsHubBridge = {
  prs: () => PrSnapshot;
  api: (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;
  onRefresh: (force?: boolean) => Promise<void>;
  onOpenTask: (id: string) => void;
  onOpenDocFile: (path: string) => void;
  onOpenMediaDoc: (path: string, name: string) => void;
  /** The owner's starred tasks: a PR's star is its task's. Absent or not ready (an older hub): no star is offered. */
  stars?: { ready: () => boolean; has: (id: string) => boolean; toggle: (t: { id: string; title: string; agent: string; state: string }) => Promise<void> };
  onOpenDecision: (id: string) => void;
  onOpenGithubSettings?: () => void;
  onToast?: (msg: string, tone?: "success" | "danger") => void;
};
/** Clean display copy: strip markdown inline backticks and leading status emojis so the UI stays refined and editorial. */
export function cleanTitle(raw: string): string {
  return raw.replace(/`([^`]+)`/g, "$1").trim();
}

export function cleanProse(raw: string): string {
  return raw
    .replace(/^[\s✅❌⚠️💡🟢🔴🟡]+/u, "")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

export function agoShort(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return L("just now", "刚刚");
  if (min < 60) return L(`${min}m`, `${min}分钟前`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr}h`, `${hr}小时前`);
  const d = Math.floor(hr / 24);
  return L(`${d}d`, `${d}天前`);
}

export function agoPhrase(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return L("just now", "刚刚");
  if (min < 60) return L(`${min}m ago`, `${min} 分钟前`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr}h ago`, `${hr} 小时前`);
  const d = Math.floor(hr / 24);
  return L(`${d}d ago`, `${d} 天前`);
}

/** Quiet inline repo filter link — zero pill clutter. */
function RepoLink(props: { label: string; active: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      hoverStyle={{ opacity: 0.85 }}
      focusVisibleStyle={focusRing()}
      style={{ paddingVertical: 2, paddingHorizontal: 6, borderRadius: 5, backgroundColor: props.active ? alpha(colors.text, 0.07) : "transparent", cursor: "default" }}
    >
      <Text style={{ fontSize: 12, fontWeight: props.active ? "600" : "400", color: props.active ? colors.text : colors.faint }}>
        {props.label}
      </Text>
    </View>
  );
}

export function PrList(props: {
  bridge: PrsHubBridge;
  wide: boolean;
  filter: Signal<PrFilter>;
  repoFilter: Signal<string>;
  query: Signal<string>;
  searchOpen: Signal<boolean>;
  counts: () => ReturnType<typeof prCounts>;
  filtered: () => PrItem[];
  reposWithPrs: () => string[];
  current: () => PrItem | null;
  pickPr: (id: string | null) => void;
}) {
  const b = props.bridge;
  const snap = () => b.prs();
  const { filter, repoFilter, query, searchOpen, counts, filtered, reposWithPrs, current, pickPr } = props;
  let searchRef: InputRef | undefined;

  const prRow = (pr: () => PrItem) => {
    const isSel = () => props.wide && current()?.id === pr().id;
    const conflict = () => pr().mergeable === "CONFLICTING";
    const statusIcon = (): { fg: string; icon: Parameters<typeof Icon>[0]["name"]; weight: number } => {
      const p = pr();
      if (p.isDraft) return { fg: colors.faint, icon: "git-pr-draft", weight: 2.2 };
      if (p.reviewStatus === "approved") return { fg: colors.up, icon: "check-circle", weight: 2.5 };
      if (p.reviewStatus === "changes_requested") return { fg: colors.danger, icon: "x-circle", weight: 2.5 };
      if (p.reviewStatus === "needs_decision") return { fg: colors.warn, icon: "clock", weight: 2.35 };
      if (p.activeTask) return { fg: colors.info, icon: "git-pr", weight: 2.3 };
      return { fg: colors.muted, icon: "git-pr", weight: 2.2 };
    };
    const rowBg = (): ViewStyle =>
      isSel()
        ? {
            backgroundColor: alpha(colors.text, isDark() ? 0.10 : 0.065),
          }
        : {};
    return (
      <View
        role="button"
        testID={`pr-row-${pr().repo.replace("/", "-")}-${pr().number}`}
        accessibilityLabel={`${pr().repo}#${pr().number} ${cleanTitle(pr().title)}`}
        accessibilityState={{ selected: isSel() }}
        onPress={() => pickPr(pr().id)}
        hoverStyle={isSel() ? undefined : { backgroundColor: alpha(colors.text, isDark() ? 0.045 : 0.03) }}
        activeStyle={{ backgroundColor: alpha(colors.text, isDark() ? 0.12 : 0.085) }}
        focusVisibleStyle={focusRing()}
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: touch ? 12 : 10,
          marginHorizontal: 8,
          marginVertical: 2,
          borderRadius: 10,
          borderCurve: "continuous",
          cursor: "default",
          transitionProperty: "background-color",
          transitionDuration: reduceMotion() ? 0 : duration.quick,
          ...rowBg(),
        }}
      >
        {/* Crisp 14px bold hollow-ring status icon (CircleCheck / CircleX / Clock / GitPR) */}
        <View style={{ marginTop: 2.5, flexShrink: 0 }}>
          <Icon name={statusIcon().icon} size={14} weight={statusIcon().weight} tint={statusIcon().fg} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text
            style={{
              fontSize: touch ? 15 : 13.5,
              lineHeight: touch ? 20 : 18.5,
              fontWeight: (pr().reviewStatus === "approved" && !conflict()) || isSel() ? "600" : "500",
              color: colors.text,
              numberOfLines: 2,
            }}
          >
            {cleanTitle(pr().title)}
          </Text>

          {/* Quiet metadata + compact exception micro-icons */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 11.5,
                color: colors.faint,
                fontVariant: ["tabular-nums"],
                numberOfLines: 1,
              }}
            >
              {`${shortRepoName(pr().repo)}#${pr().number} · ${agoShort(pr().updatedAt)}`}
            </Text>
            <If when={!!pr().activeTask}>
              <Indicator status="running" />
            </If>
            <If when={conflict()}>
              <Icon name="alert-triangle" size={13} tint={colors.warn} />
            </If>
            <If when={pr().risks.perfRegression}>
              <Icon name="gauge" size={13} tint={colors.danger} />
            </If>
            <If when={pr().risks.apiChange}>
              <Icon name="shield-alert" size={13} tint={colors.warn} />
            </If>
            <If when={isStaleRc(pr())}>
              <Icon name="clock" size={13} tint={colors.danger} />
            </If>
            <If when={prStarTasks(pr(), (id) => !!b.stars?.has(id)).on}>
              <View testID={`pr-row-star-${pr().number}`}><Icon name="star-filled" size={12} tint={starColor()} /></View>
            </If>
          </View>
        </View>
      </View>
    );
  };

  const listColumn = () => (
    <View
      testID="prs-list-column"
      style={{
        width: props.wide ? 336 : undefined,
        flex: props.wide ? undefined : 1,
        flexShrink: 0,
        minWidth: 0,
        backgroundColor: colors.background,
        borderRightWidth: props.wide ? 0.5 : 0,
        borderRightColor: colors.line,
      }}
    >
      {/* Compact filter + repo/search toolbar — zero redundant summary noise */}
      <View style={{ paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8, gap: 8 }}>
        {/* Nex-style Liquid Glass capsule Segmented TabBar */}
        <Segmented<PrFilter>
          fill
          accessibilityLabel={L("Filter pull requests", "筛选 PR")}
          value={filter()}
          onChange={filter.set}
          options={[
            { value: "all", label: L("All", "全部"), count: counts().total, testID: "prs-filter-all" },
            { value: "ready", label: L("Ready", "可合并"), count: counts().ready, testID: "prs-filter-ready" },
            { value: "conflicts", label: L("Conflicts", "冲突"), count: counts().conflicts, testID: "prs-filter-conflicts" },
            { value: "stale_rc", label: L("Stale", "滞留"), count: counts().staleRc, testID: "prs-filter-stale" },
          ]}
        />

        {/* Single compact row: repo links on the left, search + refresh icons on the right */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 26 }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 2 }}>
            <If when={reposWithPrs().length > 1 || !!repoFilter()}>
              <RepoLink label={L("All", "全部")} active={repoFilter() === ""} onPress={() => repoFilter.set("")} />
              <Each of={reposWithPrs()} key={(r) => r}>
                {(r) => (
                  <RepoLink label={shortRepoName(r())} active={repoFilter() === r()} onPress={() => repoFilter.set(repoFilter() === r() ? "" : r())} />
                )}
              </Each>
            </If>
          </View>
          <IconButton
            testID="prs-search-toggle"
            icon="search"
            size="sm"
            selected={searchOpen() || !!query()}
            label={L("Search PRs", "搜索 PR")}
            onPress={() => {
              if (searchOpen() && !query()) {
                searchOpen.set(false);
              } else if (searchOpen()) {
                searchRef?.focus();
              } else {
                searchOpen.set(true);
                setTimeout(() => searchRef?.focus(), 20);
              }
            }}
          />
          <IconButton
            testID="prs-refresh"
            icon="refresh"
            size="sm"
            label={L("Refresh PRs", "刷新 PR 列表")}
            disabled={!!snap().refreshing}
            onPress={() => void b.onRefresh(true)}
          />
        </View>

        {/* On-demand search field (auto-focuses when opened) */}
        <If when={searchOpen() || !!query()}>
          <SearchField
            pill
            autoFocus
            inputRef={(r) => { searchRef = r; }}
            testID="prs-search"
            value={query()}
            onChange={query.set}
            onSubmit={() => {}}
            onClear={() => { query.set(""); searchOpen.set(false); }}
            placeholder={L("Filter by #number, title or author…", "按 #编号、标题或作者筛选…")}
          />
        </If>
      </View>

      <If when={snap().error}>
        <View style={{ marginHorizontal: 14, marginBottom: 8, padding: 10, borderRadius: corner.item, backgroundColor: tints.danger }}>
          <Text style={{ fontSize: 12, color: colors.danger }}>{snap().error}</Text>
        </View>
      </If>

      {/* Virtualized PR List */}
      <List
        testID="prs-list"
        each={filtered()}
        keyExtractor={(pr) => pr.id}
        estimatedItemSize={74}
        fadingEdgeLength={16}
        contentStyle={{ paddingTop: 2, paddingBottom: 24 }}
        style={{ flex: 1 }}
        empty={() => (
          <View style={{ padding: 36, alignItems: "center", gap: 10 }}>
            <If when={snap().refreshing} else={<Icon name="git-pr" size={24} tint={colors.faint} />}>
              <Spinner size={20} tint={colors.muted} />
            </If>
            <Text style={{ fontSize: 13.5, color: colors.muted, textAlign: "center", lineHeight: 20 }}>
              {snap().refreshing
                ? L("Fetching open pull requests…", "正在同步 GitHub PR…")
                : snap().items.length
                  ? L("Nothing in this view.", "当前筛选下没有 PR。")
                  : L("No open pull requests yet. Configure GitHub repositories in Settings.", "暂无待处理 PR。可在全局设置的 GitHub 中管理关联仓库。")}
            </Text>
            <If when={!snap().refreshing && !snap().items.length && !!b.onOpenGithubSettings}>
              <Button size="sm" variant="secondary" pill icon="sliders" label={L("GitHub settings…", "前往 GitHub 设置…")} onPress={() => b.onOpenGithubSettings?.()} />
            </If>
          </View>
        )}
      >
        {(item) => prRow(item)}
      </List>
    </View>
  );
  return listColumn();
}
