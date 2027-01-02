import type { JSX } from "nsh";
import { List, reduceMotion, Text, View, type InputRef, type Signal, type ViewStyle } from "nsh";
import { L } from "../i18n";
import {
  isStaleRc, prCounts, prStarTasks, shortRepoName, type PrFilter, type PrItem, type PrSnapshot,
} from "../prs";
import {
  alpha, Button, colors, corner, duration, focusRing, Icon, IconButton, isDark, SearchField, Segmented, Spinner, tints, touch,
} from "../ui";
import { starColor } from "../ui/star";
import { mergeLabel, prPending } from "./merge";
import { cleanTitle, PrRepoMenu, repoPrCount, type PrsHubBridge } from "./PrCommon";

export function PrList(props: {
  bridge: PrsHubBridge;
  wide: boolean;
  /** The page's navigation bar carries the project menu, search and refresh (iOS). */
  inBar: boolean;
  filter: () => PrFilter;
  pickFilter: (next: PrFilter) => void;
  reposList: () => string[];
  activeRepo: () => string;
  pickRepo: (repo: string) => void;
  query: Signal<string>;
  searchOpen: Signal<boolean>;
  setSearchRef: (r: InputRef) => void;
  toggleSearch: () => void;
  refreshList: () => void;
  listButtons: () => JSX.Element;
  repoItems: () => PrItem[];
  filtered: () => PrItem[];
  counts: () => ReturnType<typeof prCounts>;
  current: () => PrItem | null;
  onSelect: (id: string | null) => void;
}) {
  const snap = () => props.bridge.prs();
  const { filter, query, searchOpen } = props;

  const prRow = (pr: () => PrItem) => {
    const isSel = () => props.wide && props.current()?.id === pr().id;
    const conflict = () => pr().mergeable === "CONFLICTING";
    /** The author answered a Request Changes: the next step is the review's. */
    const pushedSince = () => pr().reviewStatus === "changes_requested" && pr().reviewStale;
    const starred = () => prStarTasks(pr(), (id) => !!props.bridge.stars?.has(id)).on;
    const pendingOp = () => prPending(props.bridge, pr().id);
    const merging = () => pendingOp() === "merge";
    const overriding = () => pendingOp() === "override";
    const statusIcon = (): { fg: string; icon: Parameters<typeof Icon>[0]["name"]; weight: number } => {
      const p = pr();
      // Distinct scannable semantics: Approved = green, Open = blue, RC = red, Needs call = amber, Draft = grey.
      if (p.isDraft) return { fg: colors.faint, icon: "git-pr-draft", weight: 2.2 };
      if (p.reviewStatus === "approved") return { fg: colors.up, icon: "check-circle", weight: 2.5 };
      if (p.reviewStatus === "changes_requested") return { fg: colors.danger, icon: "x-circle", weight: 2.5 };
      if (p.reviewStatus === "needs_decision") return { fg: colors.warn, icon: "clock", weight: 2.35 };
      return { fg: colors.info, icon: "git-pr", weight: 2.3 };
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
        onPress={() => props.onSelect(pr().id)}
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
          opacity: pendingOp() ? 0.72 : 1,
          cursor: "default",
          transitionProperty: "background-color, opacity",
          transitionDuration: reduceMotion() ? 0 : duration.quick,
          ...rowBg(),
        }}
      >
        {/* Crisp 14px bold hollow-ring status icon, or live spinner while merging / updating review on GitHub */}
        <View style={{ marginTop: 2.5, flexShrink: 0 }}>
          <If when={!!pendingOp()} else={<Icon name={statusIcon().icon} size={14} weight={statusIcon().weight} tint={statusIcon().fg} />}>
            <Spinner size={14} tint={merging() ? colors.up : colors.warn} />
          </If>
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

          {/* Quiet metadata + uniform 12px exception micro-icons */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 15 }}>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 11.5,
                lineHeight: 15,
                color: colors.faint,
                fontVariant: ["tabular-nums"],
                numberOfLines: 1,
              }}
            >
              {`#${pr().number} · ${pr().author} · ${agoShortSafe(pr().updatedAt)}`}
            </Text>
            <If when={!!pendingOp() || !!pr().merge || pr().activeTask?.state === "active" || conflict() || pr().risks.perfRegression || pr().risks.apiChange || isStaleRc(pr()) || pushedSince() || starred()}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, height: 15, flexShrink: 0 }}>
                <If when={merging()}>
                  <Text testID={`pr-row-merging-${pr().number}`} style={{ fontSize: 11, fontWeight: "600", color: colors.up }}>
                    {mergeLabel(pr())}
                  </Text>
                </If>
                <If when={pr().merge?.state === "held" && !pendingOp()}>
                  <Text testID={`pr-row-held-${pr().number}`} style={{ fontSize: 11, fontWeight: "600", color: colors.warn }}>
                    {L("Not merged", "未合并")}
                  </Text>
                </If>
                <If when={overriding()}>
                  <Text testID={`pr-row-overriding-${pr().number}`} style={{ fontSize: 11, fontWeight: "600", color: colors.warn }}>
                    {L("Updating…", "更新中…")}
                  </Text>
                </If>
                <If when={!pendingOp() && !pr().merge && pr().activeTask?.state === "active"}>
                  <Spinner size={11} tint={colors.info} />
                </If>
                <If when={pushedSince() && !pendingOp()}>
                  <Text testID={`pr-row-pushed-${pr().number}`} style={{ fontSize: 11, fontWeight: "600", color: colors.info }}>
                    {L("New commits", "有新提交")}
                  </Text>
                </If>
                <If when={conflict() && !merging()}>
                  <Icon name="alert-triangle" size={12} weight={2} tint={colors.warn} />
                </If>
                <If when={pr().risks.perfRegression}>
                  <Icon name="gauge" size={12} weight={2} tint={colors.danger} />
                </If>
                <If when={pr().risks.apiChange}>
                  <Icon name="shield-alert" size={12} weight={2} tint={colors.warn} />
                </If>
                <If when={isStaleRc(pr())}>
                  <Icon name="clock" size={12} weight={2} tint={colors.danger} />
                </If>
                <If when={starred()}>
                  <View testID={`pr-row-star-${pr().number}`}><Icon name="star-filled" size={12} tint={starColor()} /></View>
                </If>
              </View>
            </If>
          </View>
        </View>
      </View>
    );
  };

  const agoShortSafe = (iso: string | undefined) => {
    if (!iso) return "";
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return "";
    const min = Math.floor(ms / 60_000);
    if (min < 1) return L("just now", "刚刚");
    if (min < 60) return L(`${min}m`, `${min}分钟前`);
    const hr = Math.floor(min / 60);
    if (hr < 24) return L(`${hr}h`, `${hr}小时前`);
    return L(`${Math.floor(hr / 24)}d`, `${Math.floor(hr / 24)}天前`);
  };

  const repoMenu = (align: "start" | "center", trigger: JSX.Element) => (
    <PrRepoMenu
      repos={props.reposList()}
      active={props.activeRepo()}
      snap={snap()}
      pickRepo={props.pickRepo}
      align={align}
      trigger={trigger}
    />
  );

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
        {/* Nex-style Liquid Glass capsule Segmented TabBar (Ready first, remembers last tab) */}
        <Segmented<PrFilter>
          fill
          accessibilityLabel={L("Filter pull requests", "筛选 PR")}
          value={filter()}
          onChange={(v) => props.pickFilter(v as PrFilter)}
          options={[
            { value: "ready", label: L("Ready", "可合并"), count: props.counts().ready, testID: "prs-filter-ready" },
            { value: "conflicts", label: L("Conflicts", "冲突"), count: props.counts().conflicts, testID: "prs-filter-conflicts" },
            { value: "changes", label: L("To fix", "待修改"), count: props.counts().changes, testID: "prs-filter-changes" },
            { value: "pending", label: L("Review", "待审"), count: props.counts().pending, testID: "prs-filter-pending" },
          ]}
        />

        {/* Pressed and not merged yet: out of the way of what still needs a press, one tap away */}
        <If when={props.counts().merging > 0 || filter() === "merging"}>
          <View
            role="button"
            testID="prs-filter-merging"
            accessibilityLabel={L("Pull requests being merged", "正在合并的 PR")}
            accessibilityState={{ selected: filter() === "merging" }}
            onPress={() => props.pickFilter(filter() === "merging" ? "ready" : "merging")}
            hoverStyle={{ backgroundColor: alpha(colors.text, isDark() ? 0.08 : 0.05) }}
            activeStyle={{ backgroundColor: alpha(colors.text, isDark() ? 0.12 : 0.085) }}
            focusVisibleStyle={focusRing()}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              height: touch ? 36 : 28,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderCurve: "continuous",
              cursor: "default",
              backgroundColor: filter() === "merging" ? tints.up : "transparent",
            }}
          >
            <Icon name="git-merge" size={13} weight={2.2} tint={colors.up} />
            <Text style={{ flex: 1, minWidth: 0, fontSize: touch ? 14 : 12.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>
              {L("Noop is merging", "Noop 正在合并")}
            </Text>
            <Text style={{ fontSize: 12, color: colors.muted, fontVariant: ["tabular-nums"] }}>{String(props.counts().merging)}</Text>
          </View>
        </If>

        {/* Single compact row: per-project Dropdown Menu (no cross-repo "All" view) + search & single-repo refresh */}
        <If when={!props.inBar}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28 }}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" }}>
              <If when={props.reposList().length > 0}>
                {repoMenu("start", (
                  <View
                    role="button"
                    testID="prs-repo-menu"
                    accessibilityLabel={L("Switch repository", "切换项目")}
                    hoverStyle={{ backgroundColor: colors.glassHover }}
                    activeStyle={{ backgroundColor: colors.glassPressed }}
                    focusVisibleStyle={focusRing()}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      height: 26,
                      paddingLeft: 8,
                      paddingRight: 7,
                      borderRadius: 7,
                      borderCurve: "continuous",
                      backgroundColor: alpha(colors.text, isDark() ? 0.08 : 0.05),
                      maxWidth: "100%",
                      cursor: "default",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12.5,
                        fontWeight: "600",
                        color: colors.text,
                        numberOfLines: 1,
                      }}
                    >
                      {props.activeRepo() ? shortRepoName(props.activeRepo()) : L("Select repo", "选择项目")}
                    </Text>
                    <Icon name="chevron-down" size={12} tint={colors.muted} />
                  </View>
                ))}
              </If>
            </View>
            {props.listButtons()}
          </View>
        </If>

        {/* On-demand search field (auto-focuses when opened) */}
        <If when={searchOpen() || !!query()}>
          <SearchField
            pill
            autoFocus
            inputRef={(r) => props.setSearchRef(r)}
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
        each={props.filtered()}
        keyExtractor={(pr) => pr.id}
        estimatedItemSize={74}
        fadingEdgeLength={16}
        contentStyle={{ paddingTop: 2, paddingBottom: 24 }}
        style={{ flex: 1 }}
        empty={() => {
          const initialSyncing = () => !!snap().refreshing && props.repoItems().length === 0 && !query();
          return (
            <View style={{ padding: 36, alignItems: "center", gap: 10 }}>
              <If when={initialSyncing()} else={<Icon name="git-pr" size={24} tint={colors.faint} />}>
                <Spinner size={20} tint={colors.muted} />
              </If>
              <Text style={{ fontSize: 13.5, color: colors.muted, textAlign: "center", lineHeight: 20 }}>
                {initialSyncing()
                  ? props.activeRepo()
                    ? L(`Fetching PRs for ${shortRepoName(props.activeRepo())}…`, `正在同步 ${shortRepoName(props.activeRepo())} 的 PR…`)
                    : L("Fetching open pull requests…", "正在同步 GitHub PR…")
                  : props.repoItems().length || !!query()
                    ? L("Nothing in this view.", "当前筛选下没有 PR。")
                    : props.activeRepo()
                      ? L(`No open pull requests in ${shortRepoName(props.activeRepo())}.`, `${shortRepoName(props.activeRepo())} 暂无待处理 PR。`)
                      : L("No open pull requests yet. Configure GitHub repositories in Settings.", "暂无待处理 PR。可在全局设置的 GitHub 中管理关联仓库。")}
              </Text>
              <If when={!initialSyncing() && !props.reposList().length && !!props.bridge.onOpenGithubSettings}>
                <Button size="sm" variant="secondary" pill icon="sliders" label={L("GitHub settings…", "前往 GitHub 设置…")} onPress={() => props.bridge.onOpenGithubSettings?.()} />
              </If>
            </View>
          );
        }}
      >
        {(item) => prRow(item)}
      </List>
    </View>
  );
  return listColumn();
}
