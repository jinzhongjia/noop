import { computed, keyboardFrame, openUrl, safeArea, Scroll, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { L } from "../i18n";
import {
  hasPrRisk, isStaleRc, prStarTasks, shortRepoName, type PrActionKind, type PrDiscussionItem, type PrItem,
} from "../prs";
import {
  alpha, Badge, Button, colors, composerField, composerRow, controlMetrics, focusRing, Icon, IconButton, isDark, mono, Segmented, Spinner, ThinkingDots, tints, touch,
} from "../ui";
import { starColor, starLabel } from "../ui/star";
import { agoPhrase, agoShort, ChatFiles, cleanProse, cleanTitle, descriptionBody, EvidenceRow, GithubAvatar, PrMarkdown, PrVerdictPill } from "./PrCommon";
import { prActionOn, prHeld, prPending } from "./merge";
import { PrActionBar } from "./PrActionBar";
import { PrDialogs } from "./PrDialogs";
import type { PrsController } from "./PrsPage";

export function PrDetail(props: { c: PrsController; pr: () => PrItem }) {
  const c = props.c;
  const b = c.bridge;
  const pr = props.pr;
  const wide = () => c.props.wide;
  const inBar = () => c.inBar();
  const conflict = () => pr().mergeable === "CONFLICTING";
  const on = (action: PrActionKind) => prActionOn(pr(), action);
  const solving = () => on("resolve_conflict");
  const fixing = () => on("fix_review");
  /** A press is on its way, or the review is being changed: the PR's actions wait. */
  const held = () => !!c.busyOp() || prHeld(b, pr().id);
  const merging = () => prPending(b, pr().id) === "merge";
  const overriding = () => prPending(b, pr().id) === "override";
  // a kept merge request has its own line under the title: the banner is for what is going on right now
  const pending = () => (merging() && !pr().merge) || overriding();
  const runningOp = () => (b.prs().ops ?? []).find((o) => o.prId === pr().id && o.state === "running");
  const lastOp = () => (b.prs().ops ?? []).find((o) => o.prId === pr().id);
  const ci = () => pr().ci;
  const ciLabel = () => {
    const ci0 = ci();
    return ci0.state === "none" ? L("No CI checks reported", "暂无 CI 检查")
      : ci0.state === "passed" ? L(`CI passed (${ci0.passed}/${ci0.total})`, `CI 全部通过（${ci0.passed}/${ci0.total}）`)
        : ci0.state === "failed" ? L(`CI · ${ci0.failed} failed, ${ci0.passed}/${ci0.total} passed`, `CI · ${ci0.failed} 项失败，${ci0.passed}/${ci0.total} 通过`)
          : L(`CI running · ${ci0.passed}/${ci0.total} passed`, `CI 运行中 · ${ci0.passed}/${ci0.total} 已通过`);
  };
  const ciTint = () => {
    const s = ci().state;
    return s === "passed" ? colors.up : s === "failed" ? colors.danger : s === "pending" ? colors.pending : colors.faint;
  };
  const verdictCaption = () => {
    const p = pr();
    const round = p.ledger?.round ? L(` · Round ${p.ledger.round}`, ` · 第 ${p.ledger.round} 轮`) : "";
    if (p.reviewSource === "owner") return L("Set by you", "由你改判");
    if (p.reviewSource === "ledger") return L(`Reviewed by Noop${round}`, `Noop 内部评审${round}`);
    if (p.reviewSource === "github") return L(`Reviewed on GitHub${round}`, `GitHub 评审${round}`);
    return L("Awaiting review", "待评审");
  };
  const discussions = (): PrDiscussionItem[] => {
    const list = pr().discussions ?? [];
    if (list.length > 0) return [...list].sort((a, c0) => (Date.parse(c0.at) || 0) - (Date.parse(a.at) || 0));
    if (pr().latestReview?.body) {
      return [{
        id: "latest-review",
        kind: "review",
        author: pr().latestReview!.author,
        state: pr().latestReview!.state,
        body: pr().latestReview!.body,
        at: pr().latestReview!.at,
      }];
    }
    return [];
  };
  const detailLinkCount = () =>
    (pr().linkedTasks?.length ?? 0) + (pr().privateReports?.length ?? 0) + (pr().decisionId ? 1 : 0);
  const focusedTask = () => c.prTaskList().find((t) => t.id === c.focusedTaskId());
  const discussionBadge = (d: PrDiscussionItem): { label: string; fg: string; bg: string } | null => {
    if (d.state === "APPROVED") return { label: "Approved", fg: colors.up, bg: tints.up };
    if (d.state === "CHANGES_REQUESTED") return { label: "Request Changes", fg: colors.danger, bg: tints.danger };
    if (d.kind === "inline") return { label: d.path ? d.path.split("/").pop()! : L("Inline", "行内评论"), fg: colors.muted, bg: alpha(colors.text, 0.06) };
    if (d.author === pr().author) return { label: L("Author", "作者"), fg: colors.muted, bg: alpha(colors.text, 0.06) };
    return null;
  };
  const diffSubtitle = () =>
    `${pr().headRef} → ${pr().baseRef} · +${pr().additions} −${pr().deletions} · ${pr().changedFiles} ${L("files", "个文件")}`;
  const hasPrivateContent = () =>
    !!pr().ledger || !!pr().ledgerPath || (pr().privateReports?.length ?? 0) > 0;
  // Opaque, the wash mixed into the page: the description's fade ends in exactly this color.
  const cardColor = () => `color-mix(in srgb, ${isDark() ? "#ffffff 5%" : "#000000 3.2%"}, ${colors.background})`;
  const cardElevation = () => ({ backgroundColor: cardColor(), borderWidth: 0 });
  const descBody = computed(() => descriptionBody(pr().body));
  const cardTitle = (label: string) => (
    <Text style={{ fontSize: 13, lineHeight: 18, fontWeight: "600", color: colors.text, flexShrink: 0 }}>{label}</Text>
  );
  const openOnGithub = () => void openUrl(pr().url).catch(() => {});
  const colMaxWidth = () => (c.zoomed() ? 1080 : 780);
  const colPadX = () => (c.zoomed() ? 36 : wide() ? 24 : 16);
  const prIndex = () => c.filtered().findIndex((x) => x.id === pr().id);
  const stepPr = (delta: number) => {
    const list = c.filtered();
    const next = list[prIndex() + delta];
    if (next) c.selectPr(next.id);
  };
  const toolbarButtons = () => 2 + (b.stars?.ready() ? 1 : 0) + (c.zoomed() && c.filtered().length > 1 ? 2 : 0);
  const StarButton = (p: { sm?: boolean }) => {
    const star = () => prStarTasks(pr(), (id) => !!b.stars?.has(id));
    const canStar = () => star().tasks.length > 0;
    const starText = () => (canStar() ? `${starLabel(star().on)} · ${star().tasks.map((t) => t.id).join(", ")}` : L("No linked task to star yet", "还没有关联任务，不能加星标"));
    return (
      <If when={!!b.stars?.ready()}>
        <IconButton
          testID="pr-star"
          icon={star().on ? "star-filled" : "star"}
          size={p.sm ? "sm" : undefined}
          tone={star().on ? starColor() : undefined}
          disabled={!canStar()}
          label={starText()}
          onPress={() => { for (const t of star().tasks) void b.stars?.toggle(t); }}
        />
      </If>
    );
  };

  return (
    // Ends above the keyboard, as the channel does: else iOS moves the whole page up to clear the composer.
    <View style={{ flex: 1, minWidth: 0, backgroundColor: colors.background, paddingBottom: keyboardFrame().height }}>
    <View testID="prs-detail" style={{ flex: 1, minWidth: 0, overflow: "hidden", backgroundColor: colors.background }}>
      {/* Pinned Sticky Top Header: Author/Meta + PR Title + Status + Compact Tabs */}
      <View
        testID="pr-sticky-header"
        style={{
          position: "relative",
          borderBottomWidth: 0.5,
          borderBottomColor: colors.line,
          backgroundColor: colors.background,
          paddingHorizontal: colPadX(),
          paddingTop: wide() ? 13 : 10,
          paddingBottom: 12,
        }}
      >
        {/* Fixed top-right toolbar anchored to prs-detail's top-right edge so Zoom button never shifts under the cursor */}
        <If when={wide()}>
          <View style={{ position: "absolute", top: 13, right: 20, zIndex: 2, flexDirection: "row", alignItems: "center", gap: 2 }}>
            <If when={c.zoomed() && c.filtered().length > 1}>
              <IconButton testID="pr-zoom-prev" icon="chevron-up" size="sm" disabled={prIndex() <= 0} label={L("Previous PR", "上一条 PR")} onPress={() => stepPr(-1)} />
              <IconButton testID="pr-zoom-next" icon="chevron-down" size="sm" disabled={prIndex() < 0 || prIndex() >= c.filtered().length - 1} label={L("Next PR", "下一条 PR")} onPress={() => stepPr(1)} />
            </If>
            <StarButton sm />
            <IconButton testID="pr-open-github" icon="external-link" size="sm" label={L("Open on GitHub", "在 GitHub 中打开")} onPress={openOnGithub} />
            <IconButton
              testID="pr-detail-zoom"
              icon={c.zoomed() ? "minimize" : "maximize"}
              size="sm"
              selected={c.zoomed()}
              pop={false}
              label={c.zoomed() ? L("Restore split view", "还原分栏") : L("Expand detail", "放大阅读")}
              onPress={() => c.detailZoomed.set(!c.detailZoomed())}
            />
          </View>
        </If>
        <View style={{ maxWidth: colMaxWidth(), width: "100%", alignSelf: "center", gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, minHeight: wide() ? controlMetrics(true).height : undefined, paddingRight: wide() ? toolbarButtons() * (controlMetrics(true).height + 2) + 10 : 0 }}>
            <GithubAvatar login={pr().author} avatarUrl={pr().authorAvatar} size={18} />
            <Text style={{ fontSize: 13, fontWeight: "500", color: colors.muted, flexShrink: 0 }}>{pr().author}</Text>
            <Text style={{ fontSize: 13, color: colors.faint, flexShrink: 0 }}>·</Text>
            <Text style={{ fontSize: 13, color: colors.faint, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>{inBar() ? pr().repo : `${pr().repo} #${pr().number}`}</Text>
            <Text style={{ fontSize: 13, color: colors.faint, flexShrink: 0 }}>·</Text>
            <Text style={{ fontSize: 13, color: colors.faint, flexShrink: 0 }}>{agoPhrase(pr().updatedAt)}</Text>
            <If when={!wide() && !inBar()}>
              <View style={{ marginLeft: "auto", flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 2 }}>
                <StarButton sm />
                <IconButton testID="pr-open-github" icon="external-link" size="sm" label={L("Open on GitHub", "在 GitHub 中打开")} onPress={openOnGithub} />
              </View>
            </If>
          </View>

          <Text
            testID="pr-detail-title"
            role="header"
            style={{ fontSize: touch ? 20 : 22, lineHeight: touch ? 26 : 29, fontWeight: "700", letterSpacing: -0.4, color: colors.text, userSelect: "text", numberOfLines: 2 }}
          >
            {cleanTitle(pr().title)}
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <PrVerdictPill pr={pr()} />
              <If when={conflict()}>
                <Badge label={L("Merge conflict", "存在代码冲突")} variant="warn" pill />
              </If>
              <If when={pr().reviewStale}>
                <Badge label={L("New commits since review", "评审后有新提交")} variant="warn" pill />
              </If>
              <If when={pr().labelUnverified}>
                <Badge label={L("Unverified label", "未验证标签")} variant="warn" pill />
              </If>
              <Text style={{ fontSize: 12.5, color: colors.faint }}>{verdictCaption()}</Text>
            </View>
            <PrActionBar
              bridge={b}
              pr={pr}
              wide={wide()}
              inBar={inBar()}
              busyOp={c.busyOp}
              merge={c.merge}
              onBar={c.props.onBar}
              onOpenEditTitle={c.openEditTitle}
              onOpenOverride={c.openOverride}
              onOpenChat={() => c.detailTab.set("chat")}
              runAction={c.runAction}
            />
          </View>

          <If when={!!pr().merge}>
            <View testID="pr-merge-note" style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name={pr().merge?.state === "held" ? "alert-triangle" : "git-merge"} size={13} weight={2} tint={pr().merge?.state === "held" ? colors.warn : colors.up} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18, color: colors.muted }}>
                {`${pr().merge?.note ?? ""}${pr().merge?.taskId ? ` · ${pr().merge?.taskId}` : ""}`}
              </Text>
            </View>
          </If>

          <View style={{ marginTop: 2 }}>
            <Segmented<"overview" | "chat" | "details">
              fill
              accessibilityLabel={L("PR detail sections", "PR 详情分区")}
              value={c.detailTab()}
              onChange={(v) => c.detailTab.set(v as "overview" | "chat" | "details")}
              options={[
                { value: "overview", label: L("Overview", "详情"), count: discussions().length || undefined, testID: "pr-tab-overview" },
                { value: "chat", label: L("Chat", "会话"), count: c.chatMessages().length || undefined, testID: "pr-tab-chat" },
                { value: "details", label: L("Links", "关联"), count: detailLinkCount() || undefined, testID: "pr-tab-details" },
              ]}
            />
          </View>
        </View>
      </View>

      {/* No fading edges: the header's hairline ends the top, and the scrim under the composer the bottom. */}
      <Scroll
        testID="pr-detail-scroll"
        ref={(r) => c.setDetailScroll(r)}
        onLayout={({ bounds }) => c.onDetailLayout(bounds.size.height)}
        onScroll={(ev) => c.onDetailScroll(ev.offset.y)}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, minWidth: 0 }}
      >
        <View
          onLayout={({ bounds }) => c.onDetailContent(bounds.size.height)}
          style={{
            width: "100%",
            maxWidth: colMaxWidth() + 2 * colPadX(),
            alignSelf: "center",
            minWidth: 0,
            overflow: "hidden",
            paddingHorizontal: colPadX(),
            paddingTop: 16,
            paddingBottom: c.composerHeight() + 26,
            gap: 16,
          }}
        >
          {/* Exception-only Risk Callout (borderless soft tonal fill, silent when clean!) */}
          <If when={hasPrRisk(pr())}>
            <View
              testID="pr-risk-banner"
              style={{ gap: 8, paddingVertical: 11, paddingHorizontal: 14, borderRadius: 12, borderCurve: "continuous", borderWidth: 0, backgroundColor: pr().risks.perfRegression ? tints.danger : tints.warn }}
            >
              <If when={pr().risks.apiChange}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ marginTop: 2 }}><Icon name="shield-alert" size={15} tint={colors.warn} /></View>
                  <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 20, color: colors.text }}>
                    {cleanProse(pr().risks.apiSummary || L("Changes the public API: confirm it is needed before merging.", "有公开 API 变更，合并前请确认是否必要。"))}
                  </Text>
                </View>
              </If>
              <If when={pr().risks.perfRegression}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ marginTop: 2 }}><Icon name="gauge" size={15} tint={colors.danger} /></View>
                  <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 20, color: colors.text }}>
                    {cleanProse(pr().risks.perfSummary || L("The review found a slower or unmeasured path.", "评审发现有变慢或没有实测的路径。"))}
                  </Text>
                </View>
              </If>
            </View>
          </If>

          {/* Active Agent Task compact single-line pill */}
          <If when={!!pr().activeTask}>
            <View
              role="button"
              onPress={() => b.onOpenTask(pr().activeTask!.id)}
              hoverStyle={{ opacity: 0.92 }}
              focusVisibleStyle={focusRing()}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 12, borderCurve: "continuous", backgroundColor: tints.info, cursor: "default" }}
            >
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>
                {pr().activeTask!.title}
              </Text>
              <Text testID="pr-active-task-id" style={{ fontSize: 12, fontWeight: "500", color: colors.info, fontFamily: mono }}>{pr().activeTask!.id}</Text>
              <Icon name="chevron" size={14} tint={colors.info} />
            </View>
          </If>

          {/* TAB 1: GitHub-style Overview: Internal review, collapsible description, reviews */}
          <If when={c.detailTab() === "overview"}>
            <View testID="pr-overview-pane" style={{ width: "100%", minWidth: 0, gap: 16 }}>
              <If when={!!pr().ledger}>
                <View
                  style={{
                    borderRadius: 12, borderCurve: "continuous", paddingHorizontal: 14, paddingVertical: 12, gap: 8,
                    backgroundColor: pr().ledger?.verdict === "approve" ? tints.up
                      : pr().ledger?.verdict === "changes_requested" ? tints.danger
                        : isDark() ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.032)",
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    {cardTitle(L("Internal review", "内部评审"))}
                    <If when={(pr().ledgerRounds?.length ?? 0) > 1}>
                      <View role="button" onPress={() => c.roundsExpanded.set(!c.roundsExpanded())} focusVisibleStyle={focusRing()} style={{ marginLeft: "auto", cursor: "default" }}>
                        <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>
                          {c.roundsExpanded() ? L("Hide earlier", "收起历史") : L(`${pr().ledgerRounds!.length - 1} earlier`, `前 ${pr().ledgerRounds!.length - 1} 轮`)}
                        </Text>
                      </View>
                    </If>
                  </View>

                  <PrMarkdown testID="pr-ledger-summary" text={cleanProse(pr().ledger!.summary)} compact />

                  <If when={c.roundsExpanded() && (pr().ledgerRounds?.length ?? 0) > 1}>
                    <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 0.5, borderTopColor: colors.line }}>
                      <Each of={pr().ledgerRounds!.slice(1)} key={(r, i) => `${r.date}-${r.headSha ?? i}`}>
                        {(r) => (
                          <View style={{ gap: 2 }}>
                            <Text style={{ fontSize: 11.5, fontWeight: "500", color: colors.faint }}>{`${r().date}${r().round ? ` · Round ${r().round}` : ""}`}</Text>
                            <Text style={{ fontSize: 13, lineHeight: 19, color: colors.muted }}>{cleanProse(r().summary)}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              {/* PR Description card: ~1 page of Markdown by default, expandable inline when longer */}
              <View
                testID="pr-description-pane"
                ref={(r) => c.setDescCard(r)}
                style={{ width: "100%", minWidth: 0, borderRadius: 12, borderCurve: "continuous", overflow: "hidden", ...cardElevation() }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8 }}>
                  {cardTitle(L("Description", "描述"))}
                  <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 11.5, lineHeight: 18, color: colors.faint, fontFamily: mono, numberOfLines: 1 }}>{diffSubtitle()}</Text>
                </View>

                <View
                  style={{
                    width: "100%", minWidth: 0, paddingHorizontal: 14,
                    paddingBottom: c.descLong() ? 0 : 14,
                    ...(!c.descExpanded() && (c.descLong() || !c.descHeight()) ? { maxHeight: 320, overflow: "hidden" } : {}),
                  }}
                >
                  <View
                    style={{ width: "100%", minWidth: 0, flexShrink: 0 }}
                    onLayout={({ bounds }) => { if (bounds.size.height > 0) c.descHeight.set(Math.round(bounds.size.height)); }}
                  >
                    <If when={descBody().length > 0} else={
                      <If when={!pr().detailFetchedAt} else={
                        <Text style={{ fontSize: 13.5, lineHeight: 21, color: colors.muted }}>{L("No description provided.", "未填写描述。")}</Text>
                      }>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
                          <Spinner size={13} tint={colors.faint} />
                          <Text style={{ fontSize: 13.5, color: colors.muted }}>{L("Loading…", "加载中…")}</Text>
                        </View>
                      </If>
                    }>
                      <PrMarkdown testID="pr-desc-text" text={descBody()} />
                    </If>
                  </View>
                  <If when={c.descLong() && !c.descExpanded()}>
                    <View
                      testID="pr-desc-fade"
                      style={{
                        position: "absolute", left: 0, right: 0, bottom: 0, height: 72, pointerEvents: "none",
                        backgroundImage: `linear-gradient(to bottom, ${alpha(cardColor(), 0)}, ${cardColor()} 84%)`,
                      }}
                    />
                  </If>
                </View>

                <If when={c.descLong()}>
                  <View
                    role="button"
                    testID="pr-desc-toggle"
                    accessibilityLabel={c.descExpanded() ? L("Collapse description", "收起描述") : L("Expand description", "展开全文")}
                    accessibilityState={{ expanded: c.descExpanded() }}
                    onPress={c.toggleDescription}
                    onMouseEnter={() => c.setDescHover(true)}
                    onMouseLeave={() => c.setDescHover(false)}
                    activeStyle={{ opacity: 0.7 }}
                    focusVisibleStyle={focusRing()}
                    style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, height: touch ? 44 : 38, cursor: "default" }}
                  >
                    <Text style={{ fontSize: 12.5, lineHeight: 18, fontWeight: "500", color: c.descHover() ? colors.text : colors.muted }}>
                      {c.descExpanded() ? L("Show less", "收起") : L("Show more", "展开全文")}
                    </Text>
                    <Icon name={c.descExpanded() ? "chevron-up" : "chevron-down"} size={14} tint={c.descHover() ? colors.text : colors.muted} />
                  </View>
                </If>
              </View>

              {/* GitHub Reviews, Comments & Inline Replies — each reply in its own card, newest first */}
              <View testID="pr-discussions" style={{ gap: 12 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  {cardTitle(L("Reviews", "评审"))}
                  <If when={!pr().detailFetchedAt && discussions().length === 0}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Spinner size={11} tint={colors.faint} />
                      <Text style={{ fontSize: 11.5, color: colors.faint }}>{L("Loading replies…", "加载回复中…")}</Text>
                    </View>
                  </If>
                </View>

                <If when={discussions().length > 0} else={
                  <If when={!!pr().detailFetchedAt}>
                    <Text style={{ fontSize: 13.5, color: colors.muted, lineHeight: 20 }}>
                      {L("No review comments or replies on GitHub yet.", "GitHub 上暂无评审意见或讨论回复。")}
                    </Text>
                  </If>
                }>
                  <View style={{ gap: 12 }}>
                    <Each of={discussions()} key={(d) => d.id}>
                      {(d) => {
                        const badge = () => discussionBadge(d());
                        const kindLabel = () =>
                          d().kind === "inline" ? L("Inline comment", "行内评论")
                            : d().kind === "review" ? L("Review", "评审")
                              : L("Comment", "评论");
                        return (
                          <View testID={`pr-discussion-${d().id}`} style={{ borderRadius: 12, borderCurve: "continuous", paddingHorizontal: 14, paddingVertical: 12, gap: 10, ...cardElevation() }}>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                              <GithubAvatar login={d().author} avatarUrl={d().avatarUrl} size={28} />
                              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.text }}>{d().author}</Text>
                                  <If when={badge()}>
                                    {(bg) => (
                                      <View style={{ paddingHorizontal: 7, paddingVertical: 1.5, borderRadius: 999, backgroundColor: bg().bg }}>
                                        <Text style={{ fontSize: 11, fontWeight: "500", color: bg().fg, fontFamily: d().kind === "inline" ? mono : undefined }}>{bg().label}</Text>
                                      </View>
                                    )}
                                  </If>
                                </View>
                                <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{`${kindLabel()} · ${agoPhrase(d().at)}`}</Text>
                              </View>
                            </View>
                            <If when={d().body.trim().length > 0}>
                              <PrMarkdown text={d().body.trim()} compact />
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
            </View>
          </If>

          {/* TAB 2: Live Embedded Task Conversation */}
          <If when={c.detailTab() === "chat"}>
            <View testID="pr-chat-pane" style={{ width: "100%", minWidth: 0, gap: 14 }}>
              <If when={c.prTaskList().length > 0}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Each of={c.prTaskList()} key={(t) => t.id}>
                    {(t) => {
                      const active = () => c.focusedTaskId() === t().id;
                      return (
                        <View
                          role="button"
                          testID={`pr-chat-task-${t().id}`}
                          onPress={() => c.activeChatTaskId.set(t().id)}
                          hoverStyle={{ opacity: 0.85 }}
                          focusVisibleStyle={focusRing()}
                          style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: active() ? alpha(colors.text, isDark() ? 0.14 : 0.09) : alpha(colors.text, isDark() ? 0.05 : 0.035), cursor: "default" }}
                        >
                          <If when={t().state === "active"}><Spinner size={10} tint={colors.info} /></If>
                          <Text style={{ fontSize: 12, fontWeight: active() ? "600" : "500", fontFamily: mono, color: active() ? colors.text : colors.muted }}>{t().id}</Text>
                        </View>
                      );
                    }}
                  </Each>
                  <If when={!!c.focusedTaskId()}>
                    <View
                      role="button"
                      testID="pr-chat-open-task"
                      onPress={() => b.onOpenTask(c.focusedTaskId())}
                      hoverStyle={{ opacity: 0.8 }}
                      focusVisibleStyle={focusRing()}
                      style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4, paddingHorizontal: 6, cursor: "default" }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>{L("Open task", "完整任务页")}</Text>
                      <Icon name="chevron" size={12} tint={colors.accent} />
                    </View>
                  </If>
                </View>
              </If>

              <If when={focusedTask()}>
                {(t) => <Text testID="pr-chat-task-title" style={{ fontSize: 13.5, lineHeight: 20, fontWeight: "600", color: colors.text, userSelect: "text" }}>{t().title}</Text>}
              </If>

              <If when={c.taskHistory().loading && c.chatMessages().length === 0}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 }}>
                  <Spinner size={13} tint={colors.faint} />
                  <Text style={{ fontSize: 13.5, color: colors.muted }}>{L("Loading task conversation…", "正在加载任务会话…")}</Text>
                </View>
              </If>

              <If when={!c.taskHistory().loading && c.chatMessages().length === 0}>
                <View style={{ paddingVertical: 20, gap: 6 }}>
                  <Text style={{ fontSize: 14, color: colors.muted, lineHeight: 22 }}>
                    {c.focusedTaskId()
                      ? L(`Nothing said in ${c.focusedTaskId()} yet. Ask below and the answer comes here.`, `${c.focusedTaskId()} 还没有对话。在下面问它，会直接在这里回复。`)
                      : L(`Ask about ${shortRepoName(pr().repo)}#${pr().number} and the answer comes here. Say what to change and the work starts.`, `在下面问 ${shortRepoName(pr().repo)}#${pr().number} 的任何问题，会直接在这里回复；说清要改什么，就开始处理。`)}
                  </Text>
                </View>
              </If>

              <If when={c.chatMessages().length > 0}>
                <View style={{ gap: 12 }}>
                  <Each of={c.chatMessages()} key={(m) => m.id}>
                    {(m) => {
                      const isOwner = () => m().from === "owner";
                      return (
                        <If
                          when={isOwner()}
                          else={
                            <View style={{ gap: 4, paddingVertical: 2 }}>
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.text }}>{c.nameOf(m().from)}</Text>
                                <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{agoPhrase(m().ts)}</Text>
                              </View>
                              <PrMarkdown text={m().text.trim()} compact />
                              <ChatFiles files={m().attachments ?? []} bridge={b} />
                              <If when={c.proposal() === m().id}>
                                <View style={{ alignSelf: "flex-start", marginTop: 4 }}>
                                  <Button testID="pr-act" size="sm" variant="secondary" label={L("Do this", "按这个执行")} onPress={() => { c.setDraft(pr().id, m().proposal!); c.setActing(true); c.focusComposer(); }} />
                                </View>
                              </If>
                            </View>
                          }
                        >
                          <View style={{ alignItems: "flex-end", gap: 3 }}>
                            <View style={{ maxWidth: "85%", paddingHorizontal: 14, paddingVertical: 9, borderRadius: 16, borderCurve: "continuous", backgroundColor: isDark() ? "rgba(255,255,255,0.10)" : "rgba(15,23,42,0.065)" }}>
                              <Text style={{ fontSize: 13.5, lineHeight: 20, color: colors.text, userSelect: "text" }}>{m().text.trim()}</Text>
                            </View>
                            <ChatFiles files={m().attachments ?? []} bridge={b} />
                            <Text style={{ fontSize: 11, color: colors.faint, paddingRight: 4, fontVariant: ["tabular-nums"] }}>{agoPhrase(m().ts)}</Text>
                          </View>
                        </If>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <If when={!!c.waitingFor()}>
                <View testID="pr-thinking" style={{ gap: 4, paddingVertical: 2 }}>
                  <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.text }}>{c.nameOf("hub")}</Text>
                  <ThinkingDots />
                </View>
              </If>

              <If when={pr().activeTask?.state === "active" && pr().activeTask?.step}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4 }}>
                  <Spinner size={12} tint={colors.info} />
                  <Text style={{ flex: 1, fontSize: 12.5, color: colors.muted, numberOfLines: 1 }}>{pr().activeTask!.step}</Text>
                </View>
              </If>
            </View>
          </If>

          {/* TAB 3: Linked Tasks, Private Reports, CI Checks & Timeline */}
          <If when={c.detailTab() === "details"}>
            <View testID="pr-details-pane" style={{ width: "100%", minWidth: 0, gap: 16 }}>
              <View style={{ gap: 8 }}>
                <View style={{ borderRadius: 14, borderCurve: "continuous", overflow: "hidden", ...cardElevation() }}>
                  <EvidenceRow
                    first
                    icon={pr().isDraft ? "git-pr-draft" : "git-pr"}
                    iconTint={pr().isDraft ? colors.faint : pr().reviewStatus === "approved" ? colors.up : colors.info}
                    title={`PR #${pr().number}`}
                    subtitle={diffSubtitle()}
                    trailing={pr().repo}
                    onPress={openOnGithub}
                  />
                  <Each of={pr().linkedTasks ?? []} key={(t) => t.id}>
                    {(t) => (
                      <EvidenceRow
                        testID={`pr-linked-task-${t().id}`}
                        icon="layers"
                        iconTint={t().state === "active" ? colors.info : colors.muted}
                        title={t().title}
                        subtitle={t().summary ? cleanProse(t().summary!) : `${t().agent} · ${t().state}`}
                        trailing={t().id}
                        onPress={() => b.onOpenTask(t().id)}
                      />
                    )}
                  </Each>
                  <Each of={pr().privateReports ?? []} key={(r) => r.path}>
                    {(r) => (
                      <EvidenceRow
                        testID={`pr-private-report-${r().name}`}
                        icon="document"
                        title={r().name}
                        subtitle={r().subtitle?.startsWith("reviews/") ? L("Private internal review notes", "Noop 私有内部评审记录") : r().subtitle}
                        onPress={() => c.openPrivateReport(r())}
                      />
                    )}
                  </Each>
                  <If when={!!pr().decisionId}>
                    <EvidenceRow
                      icon="message-square"
                      iconTint={colors.warn}
                      title={L("Open decision card", "关联待拍板决策卡")}
                      trailing={pr().decisionId}
                      onPress={() => b.onOpenDecision(pr().decisionId!)}
                    />
                  </If>
                  <EvidenceRow
                    testID="pr-ci-toggle"
                    icon={ci().state === "passed" ? "check-circle" : ci().state === "failed" ? "x-circle" : "clock"}
                    iconTint={ciTint()}
                    title={ciLabel()}
                    trailing={ci().checks.length ? (c.ciExpanded() ? L("Hide", "收起") : L("Details", "展开")) : undefined}
                    chevron={false}
                    onPress={ci().checks.length ? () => c.ciExpanded.set(!c.ciExpanded()) : undefined}
                  />
                  <If when={c.ciExpanded() && ci().checks.length > 0}>
                    <View style={{ paddingHorizontal: 16, paddingBottom: 12, paddingTop: 6, gap: 6, backgroundColor: colors.inset, borderTopWidth: 0.5, borderTopColor: colors.line }}>
                      <Each of={ci().checks} key={(chk, i) => `${chk.name}-${i}`}>
                        {(chk) => (
                          <View
                            role={chk().url ? "button" : undefined}
                            onPress={chk().url ? () => void openUrl(chk().url!).catch(() => {}) : undefined}
                            style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2, cursor: "default" }}
                          >
                            <Icon name={chk().status === "passed" ? "check" : chk().status === "failed" ? "close" : "clock"} size={12} tint={chk().status === "passed" ? colors.up : chk().status === "failed" ? colors.danger : colors.pending} />
                            <Text style={{ flex: 1, fontSize: 12.5, color: chk().status === "failed" ? colors.text : colors.muted, numberOfLines: 1 }}>{chk().name}</Text>
                            <Text style={{ fontSize: 11.5, color: colors.faint }}>{chk().status}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>

                <If when={hasPrivateContent()}>
                  <Text style={{ fontSize: 12, color: colors.faint, paddingHorizontal: 4 }}>
                    {L("Internal review notes stay private in Noop and are never posted to GitHub.", "内部 Review 报告仅在 Noop 内可见，不会对外发布到 GitHub。")}
                  </Text>
                </If>
              </View>

              <If when={(pr().story?.length ?? 0) > 0}>
                <View style={{ gap: 10, paddingTop: 4 }}>
                  <Text role="header" style={{ fontSize: 13.5, fontWeight: "600", color: colors.text }}>{L("How we got here", "经过")}</Text>
                  <View style={{ gap: 10 }}>
                    <Each of={pr().story!} key={(s, i) => `${s.at}-${s.taskId ?? i}`}>
                      {(s) => (
                        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                          <Text style={{ width: 50, fontSize: 12, lineHeight: 20, color: colors.faint, fontVariant: ["tabular-nums"] }}>{s().at.length > 10 ? agoShort(s().at) : s().at}</Text>
                          <View style={{ width: 6, height: 6, borderRadius: 3, borderWidth: 1.5, borderColor: s().kind === "override" ? colors.warn : colors.faint, marginTop: 7, flexShrink: 0 }} />
                          <Text style={{ flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 20, color: colors.muted }}>{cleanProse(s().text)}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </If>
            </View>
          </If>

          {/* Live feedback banner */}
          <If when={pending() || c.fb() || runningOp() || (lastOp()?.state === "error")}>
            <View
              style={{
                paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, borderCurve: "continuous",
                backgroundColor: !pending() && (c.fb()?.tone === "danger" || lastOp()?.state === "error") ? tints.danger : c.fb()?.tone === "success" ? tints.up : tints.info,
                flexDirection: "row", alignItems: "center", gap: 8,
              }}
            >
              <If when={pending() || !!runningOp()}><Spinner size={13} tint={merging() ? colors.up : overriding() ? colors.warn : colors.info} /></If>
              <Text style={{ flex: 1, fontSize: 13, color: !pending() && (c.fb()?.tone === "danger" || lastOp()?.state === "error") ? colors.danger : c.fb()?.tone === "success" ? colors.up : colors.text }}>
                {merging() && pending()
                  ? (runningOp()?.message ?? L("Merging on GitHub…", "正在向 GitHub 提交合并…"))
                  : overriding()
                    ? (runningOp()?.message ?? L("Updating review state on GitHub…", "正在向 GitHub 更新评审状态…"))
                    : (runningOp()?.message ?? c.fb()?.text ?? lastOp()?.message ?? "")}
              </Text>
            </View>
          </If>
        </View>
      </Scroll>

      {/* What scrolls under the composer fades into the page, so no cut line of text shows below the capsule */}
      <View
        testID="pr-composer-scrim"
        style={{
          position: "absolute", left: 0, right: 14, bottom: 0,
          height: 96 + (touch && keyboardFrame().height === 0 ? safeArea().bottom : 0),
          pointerEvents: "none",
          backgroundImage: `linear-gradient(to bottom, ${alpha(colors.background, 0)}, ${alpha(colors.background, 0.86)} 45%, ${colors.background} 80%)`,
        }}
      />

      {/* Floating Liquid Glass Composer */}
      <View
        onLayout={({ bounds }) => c.setComposerHeight(bounds.size.height)}
        style={{
          position: "absolute", left: 0, right: 0, bottom: 0,
          paddingHorizontal: colPadX(),
          paddingBottom: touch ? (keyboardFrame().height > 0 ? 8 : Math.max(12, safeArea().bottom + 8)) : 16,
          paddingTop: 6,
          pointerEvents: "box-none",
        }}
      >
        <If when={c.acting()}>
          <View testID="pr-act-hint" style={{ maxWidth: colMaxWidth(), width: "100%", alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 6, minHeight: 24, paddingHorizontal: 4, marginBottom: 6 }}>
            <Text style={{ flexShrink: 1, fontSize: 13, color: colors.muted }}>{L("Sending starts the work. Edit it first if you like.", "发送后就开始执行，可以先改。")}</Text>
            <Button size="sm" variant="ghost" label={L("Cancel", "取消")} onPress={() => c.setDraft(pr().id, "")} />
          </View>
        </If>
        <View testID="pr-composer" style={{ maxWidth: colMaxWidth(), width: "100%", alignSelf: "center", ...composerRow(c.composerFocused()) }}>
          <BaseInput
            testID="pr-composer-input"
            ref={(r) => c.setComposerInput(r)}
            autoComplete="off"
            multiline
            value={c.composerText()}
            onFocus={() => c.setComposerFocused(true)}
            onBlur={() => c.setComposerFocused(false)}
            onChange={({ value }) => c.setDraft(pr().id, value)}
            submitBehavior={touch ? "newline" : "submit"}
            onSubmit={() => void c.sendComposer(pr())}
            placeholder={
              pr().activeTask
                ? L(`Follow up in ${pr().activeTask!.id}…`, `在 ${pr().activeTask!.id} 中继续说…`)
                : L(`Ask about #${pr().number}…`, `针对 #${pr().number} 提问或指示…`)
            }
            class="placeholder:text-faint"
            style={{ ...composerField(), maxHeight: 128 }}
          />
          <IconButton
            testID="pr-composer-send"
            variant="primary"
            icon="arrow-up"
            label={L("Send to Agent", "发送给 Agent")}
            disabled={!c.composerText().trim() || c.composerSending()}
            onPress={() => void c.sendComposer(pr())}
          />
        </View>
      </View>

      <PrDialogs c={c} pr={pr} />
    </View>
    </View>
  );
}
