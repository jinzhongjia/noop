import { openUrl, Scroll, Text, View, type Signal, type ViewStyle } from "nsh";
import { alpha, Badge, Button, colors, focusRing, Icon, IconButton, Indicator, isDark, mono, Spinner, tints, touch } from "../ui";
import { L } from "../i18n";
import { hasPrRisk, isStaleRc, prStarTasks, type PrItem, type PrActionKind, type PrMergeMethod, type PrPrivateReport, type PrSnapshot } from "../prs";
import { starColor, starLabel } from "../ui/star";
import { agoPhrase, agoShort, cleanProse, cleanTitle, type PrsHubBridge } from "./PrList";
import { PrActionBar } from "./PrActionBar";
import { PrDialogs } from "./PrDialogs";

/** High-contrast scannable pill matching the owner's workflow (green Approved / red Request Changes). */
export function PrVerdictPill(props: { pr: PrItem }) {
  const kind = () => {
    const p = props.pr;
    if (p.isDraft) return "draft" as const;
    if (p.reviewStatus === "approved") return "approved" as const;
    if (p.reviewStatus === "changes_requested") return "rc" as const;
    if (p.reviewStatus === "needs_decision") return "decision" as const;
    return "none" as const;
  };
  const rcLabel = () =>
    isStaleRc(props.pr)
      ? L(`Request Changes · ${props.pr.staleRcDays}d`, `需要修改 · ${props.pr.staleRcDays} 天`)
      : L("Request Changes", "需要修改");
  const pill = (bg: string, fg: string, icon: Parameters<typeof Icon>[0]["name"] | null, label: string) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 24,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderCurve: "circular",
        backgroundColor: bg,
      }}
    >
      <If when={icon !== null}>
        <Icon name={icon!} size={13} tint={fg} />
      </If>
      <Text style={{ fontSize: 12, fontWeight: "600", color: fg }}>{label}</Text>
    </View>
  );
  return (
    <>
      <If when={kind() === "draft"}>{pill(alpha(colors.text, 0.06), colors.muted, null, L("Draft", "草稿"))}</If>
      <If when={kind() === "approved"}>{pill(tints.up, colors.up, "check-circle", L("Approved", "已通过"))}</If>
      <If when={kind() === "rc"}>{pill(tints.danger, colors.danger, "x-circle", rcLabel())}</If>
      <If when={kind() === "decision"}>{pill(tints.warn, colors.warn, "clock", L("Needs call", "待拍板"))}</If>
    </>
  );
}

/** One refined row in the inset-grouped Evidence card (Noob-style calm hierarchy). */
export function EvidenceRow(props: {
  icon: Parameters<typeof Icon>[0]["name"];
  iconTint?: string;
  title: string;
  subtitle?: string;
  trailing?: string;
  first?: boolean;
  onPress?: () => void;
  chevron?: boolean;
  testID?: string;
}) {
  return (
    <View
      role={props.onPress ? "button" : undefined}
      testID={props.testID}
      onPress={props.onPress}
      hoverStyle={props.onPress ? { backgroundColor: colors.glassHover } : undefined}
      activeStyle={props.onPress ? { backgroundColor: colors.glassPressed } : undefined}
      focusVisibleStyle={props.onPress ? focusRing() : undefined}
      style={{
        minHeight: touch ? 52 : 48,
        paddingHorizontal: 16,
        paddingVertical: 11,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        cursor: "default",
      }}
    >
      {/* Inset hairline divider aligned to text column */}
      <If when={!props.first}>
        <View style={{ position: "absolute", top: 0, left: 44, right: 0, height: 0.5, backgroundColor: colors.line }} />
      </If>
      <View style={{ width: 18, alignItems: "center" }}>
        <Icon name={props.icon} size={16} tint={props.iconTint ?? colors.muted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: touch ? 15 : 13.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>{props.title}</Text>
        <If when={props.subtitle}>
          <Text style={{ fontSize: touch ? 13 : 12.5, color: colors.muted, numberOfLines: 1 }}>{props.subtitle}</Text>
        </If>
      </View>
      <If when={props.trailing}>
        <Text style={{ fontSize: 12.5, color: colors.faint, fontFamily: /^[TD]-/.test(props.trailing!) ? mono : undefined, fontVariant: ["tabular-nums"] }}>{props.trailing}</Text>
      </If>
      <If when={props.chevron !== false && !!props.onPress}>
        <Icon name="chevron" size={14} tint={colors.faint} />
      </If>
    </View>
  );
}

export function PrDetail(props: {
  pr: () => PrItem;
  wide: boolean;
  snap: () => PrSnapshot;
  feedback: () => { tone: "info" | "success" | "danger"; text: string; opId?: string } | null;
  busyOp: () => string | null;
  descExpanded: Signal<boolean>;
  ciExpanded: Signal<boolean>;
  roundsExpanded: Signal<boolean>;
  mergeMethod: Signal<PrMergeMethod>;
  onBack: () => void;
  onOpenTask: (id: string) => void;
  onOpenDocFile: (path: string) => void;
  onOpenMediaDoc: (path: string, name: string) => void;
  onOpenDecision: (id: string) => void;
  onEditTitle: (pr: PrItem) => void;
  onOpenMergeConfirm: (pr: PrItem) => void;
  onOpenEditTitle: (pr: PrItem) => void;
  onOpenOverride: (pr: PrItem) => void;
  onOpenCustom: () => void;
  onCustomSubmit: () => void;
  runAction: (pr: PrItem, action: PrActionKind, note?: string) => Promise<void> | void;
  mergeConfirmOpen: Signal<boolean>;
  mergeSubjectDraft: Signal<string>;
  mergeBodyDraft: Signal<string>;
  editTitleOpen: Signal<boolean>;
  editTitleDraft: Signal<string>;
  overrideOpen: Signal<boolean>;
  overrideTarget: Signal<"approved" | "changes_requested">;
  overrideReason: Signal<string>;
  overrideDispatch: Signal<boolean>;
  customOpen: Signal<boolean>;
  customNote: Signal<string>;
  onMerge: (pr: PrItem, opts: { subject: string; body: string }) => void;
  onEditTitleSubmit: (pr: PrItem) => void;
  onOverrideSubmit: (pr: PrItem) => void;
  stars?: PrsHubBridge["stars"];
}) {
  const pr = props.pr;
  const star = () => prStarTasks(pr(), (id) => !!props.stars?.has(id));
  const canStar = () => star().tasks.length > 0;
  const starText = () => (canStar() ? `${starLabel(star().on)} · ${star().tasks.map((t) => t.id).join(", ")}` : L("No linked task to star yet", "还没有关联任务，不能加星标"));
  const pressStar = () => { for (const t of star().tasks) void props.stars?.toggle(t); };
  const StarButton = (p: { sm?: boolean }) => (
    <If when={!!props.stars?.ready()}>
      <IconButton testID="pr-star" icon={star().on ? "star-filled" : "star"} size={p.sm ? "sm" : undefined} tone={star().on ? starColor() : undefined} disabled={!canStar()} label={starText()} onPress={pressStar} />
    </If>
  );
  const descExpanded = props.descExpanded;
  const ciExpanded = props.ciExpanded;
  const roundsExpanded = props.roundsExpanded;
  const onOpenPrivateReport = (r: PrPrivateReport) => {
    if (r.kind === "media") props.onOpenMediaDoc(r.path, r.name);
    else props.onOpenDocFile(r.path);
  };

  const conflict = () => pr().mergeable === "CONFLICTING";
    const hasRisk = () => hasPrRisk(pr());
    const runningOp = () => (props.snap().ops ?? []).find((o) => o.prId === pr().id && o.state === "running");
    const lastOp = () => (props.snap().ops ?? []).find((o) => o.prId === pr().id);
    // History = every ledger round except the entry the summary already shows (matched by identity, not position:
    // an owner override can be displayed while a newer ordinary review sits above it).
    const earlierRounds = () => {
      const shown = pr().ledger;
      const rounds = pr().ledgerRounds ?? [];
      if (!shown) return rounds.slice(1);
      const same = (r: (typeof rounds)[number]) =>
        r.date === shown.date && r.round === shown.round && r.headSha === shown.headSha && r.summary === shown.summary;
      const i = rounds.findIndex(same);
      return i < 0 ? rounds : rounds.filter((_, j) => j !== i);
    };
    const ci = () => pr().ci;
    const ciLabel = () => {
      const c = ci();
      return c.state === "none" ? L("No CI checks reported", "暂无 CI 检查")
        : c.state === "passed" ? L(`CI passed (${c.passed}/${c.total})`, `CI 全部通过（${c.passed}/${c.total}）`)
          : c.state === "failed" ? L(`CI · ${c.failed} failed, ${c.passed}/${c.total} passed`, `CI · ${c.failed} 项失败，${c.passed}/${c.total} 通过`)
            : L(`CI running · ${c.passed}/${c.total} passed`, `CI 运行中 · ${c.passed}/${c.total} 已通过`);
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
    const githubReviewClean = () => (pr().latestReview?.body ? cleanProse(pr().latestReview!.body) : "");
    const showGithubQuote = () => {
      const quote = githubReviewClean();
      if (!quote) return false;
      const ledgerSum = pr().ledger?.summary ? cleanProse(pr().ledger!.summary) : "";
      return quote !== ledgerSum;
    };
    const diffSubtitle = () =>
      `${pr().headRef} → ${pr().baseRef} · +${pr().additions} −${pr().deletions} · ${pr().changedFiles} ${L("files", "个文件")}`;
    const hasPrivateContent = () =>
      !!pr().ledger || !!pr().ledgerPath || (pr().privateReports?.length ?? 0) > 0;
    const cardElevation = (): ViewStyle => ({
      backgroundColor: isDark() ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.032)",
      borderWidth: 0,
    });

    return (
      <View testID="prs-detail" style={{ flex: 1, minWidth: 0, backgroundColor: colors.background }}>
        <Scroll
          fadingEdgeLength={{ start: 14, end: 18 }}
          style={{ flex: 1 }}
          contentStyle={{
            paddingHorizontal: props.wide ? 24 : 16,
            paddingTop: props.wide ? 20 : 12,
            paddingBottom: 24,
            maxWidth: 780,
            width: "100%",
            alignSelf: "center",
            gap: 16,
          }}
        >
          {/* Mobile back bar */}
          <If when={!props.wide}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Button size="sm" variant="ghost" icon="back" label={L("Pull Requests", "返回列表")} onPress={() => props.onBack()} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <StarButton sm />
                <Button size="sm" variant="ghost" icon="external-link" label="GitHub" onPress={() => void openUrl(pr().url).catch(() => {})} />
              </View>
            </View>
          </If>

          {/* 1. Calm Editorial Header */}
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: "500", color: colors.muted }}>{pr().author}</Text>
              <Text style={{ fontSize: 13, color: colors.faint }}>·</Text>
              <Text style={{ fontSize: 13, color: colors.faint }}>{`${pr().repo} #${pr().number}`}</Text>
              <Text style={{ fontSize: 13, color: colors.faint }}>·</Text>
              <Text style={{ fontSize: 13, color: colors.faint }}>{agoPhrase(pr().updatedAt)}</Text>
              <If when={props.wide}>
                <View style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 2 }}>
                  <StarButton sm />
                  <IconButton
                    testID="pr-edit-title-btn"
                    icon="pencil"
                    size="sm"
                    label={L("Edit PR title", "修改 PR 标题")}
                    onPress={() => props.onEditTitle(pr())}
                  />
                  <IconButton
                    testID="pr-open-github"
                    icon="external-link"
                    size="sm"
                    label={L("Open on GitHub", "在 GitHub 中打开")}
                    onPress={() => void openUrl(pr().url).catch(() => {})}
                  />
                </View>
              </If>
            </View>

            <Text
              testID="pr-detail-title"
              role="header"
              style={{
                fontSize: touch ? 22 : 24,
                lineHeight: touch ? 29 : 32,
                fontWeight: "700",
                letterSpacing: -0.45,
                color: colors.text,
                userSelect: "text",
              }}
            >
              {cleanTitle(pr().title)}
            </Text>

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 2 }}>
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
              <Text style={{ fontSize: 13, color: colors.faint }}>{verdictCaption()}</Text>
            </View>
          </View>

          {/* 2. Exception-only Risk Callout (borderless soft tonal fill, silent when clean!) */}
          <If when={hasRisk()}>
            <View
              testID="pr-risk-banner"
              style={{
                gap: 8,
                paddingVertical: 11,
                paddingHorizontal: 14,
                borderRadius: 12,
                borderCurve: "continuous",
                borderWidth: 0,
                backgroundColor: pr().risks.perfRegression ? tints.danger : tints.warn,
              }}
            >
              <If when={pr().risks.apiChange}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ marginTop: 2 }}><Icon name="shield-alert" size={15} tint={colors.warn} /></View>
                  <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 20, color: colors.text }}>
                    <Text style={{ fontWeight: "600", color: colors.warn }}>{L("Public API change — ", "涉及 Public API 变更：")}</Text>
                    {cleanProse(pr().risks.apiSummary || L("Confirm the API surface is necessary before merging.", "合并前请确认 API 设计是否必要且简洁。"))}
                  </Text>
                </View>
              </If>
              <If when={pr().risks.perfRegression}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ marginTop: 2 }}><Icon name="gauge" size={15} tint={colors.danger} /></View>
                  <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 20, color: colors.text }}>
                    <Text style={{ fontWeight: "600", color: colors.danger }}>{L("Performance concern — ", "性能回退警示：")}</Text>
                    {cleanProse(pr().risks.perfSummary || L("Slower path or unmeasured hot path noted in review.", "评审中发现变慢或未实测热路径。"))}
                  </Text>
                </View>
              </If>
            </View>
          </If>

          {/* Active Agent Task live pill (only when an agent is actively working on this PR) */}
          <If when={!!pr().activeTask}>
            <View
              role="button"
              onPress={() => props.onOpenTask(pr().activeTask!.id)}
              hoverStyle={{ opacity: 0.92 }}
              focusVisibleStyle={focusRing()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingHorizontal: 14,
                paddingVertical: 11,
                borderRadius: 12,
                borderCurve: "continuous",
                backgroundColor: tints.info,
                cursor: "default",
              }}
            >
              <Indicator status={pr().activeTask!.state === "active" ? "running" : "queued"} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 13.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>
                  {pr().activeTask!.title}
                </Text>
                <Text style={{ fontSize: 12, color: colors.muted, numberOfLines: 1 }}>
                  {pr().activeTask!.step || `${pr().activeTask!.agent} · ${pr().activeTask!.state}`}
                </Text>
              </View>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.info }}>{pr().activeTask!.id}</Text>
              <Icon name="chevron" size={14} tint={colors.info} />
            </View>
          </If>

          {/* 3. Private Noop Review Conclusion — calm editorial prose right on the canvas */}
          <View style={{ gap: 10 }}>
            <If when={pr().ledger} else={
              <If when={showGithubQuote()} else={
                <Text style={{ fontSize: 14.5, lineHeight: 23, color: colors.muted }}>
                  {L("No internal Noop review yet. You can ask the reviewer to verify this PR.", "尚无 Noop 内部评审结论，可让 Agent 审查并产出私有分析报告。")}
                </Text>
              }>
                <Text testID="pr-ledger-summary" style={{ fontSize: 15, lineHeight: 24, color: colors.text, userSelect: "text" }}>
                  {githubReviewClean()}
                </Text>
              </If>
            }>
              <Text testID="pr-ledger-summary" style={{ fontSize: 15, lineHeight: 24, color: colors.text, userSelect: "text" }}>
                {cleanProse(pr().ledger!.summary)}
              </Text>
            </If>

            {/* Optional GitHub reviewer note quoted softly beneath */}
            <If when={!!pr().ledger && showGithubQuote()}>
              <View style={{ paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: colors.line, gap: 2 }}>
                <Text style={{ fontSize: 13.5, lineHeight: 20, color: colors.muted, numberOfLines: 3, userSelect: "text" }}>
                  {`${pr().latestReview!.author}: ${githubReviewClean()}`}
                </Text>
              </View>
            </If>

            {/* Compact PR description (quiet secondary voice, expandable on demand) */}
            <If when={pr().excerpt || pr().body}>
              <View style={{ gap: 4 }}>
                <Text
                  testID="pr-desc-text"
                  style={{
                    fontSize: 13.5,
                    lineHeight: 21,
                    color: colors.muted,
                    numberOfLines: descExpanded() ? undefined : 3,
                    userSelect: "text",
                  }}
                >
                  {cleanProse(descExpanded() ? pr().body : (pr().excerpt || pr().body))}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 14, marginTop: 2 }}>
                  <If when={pr().body.length > 180}>
                    <View
                      role="button"
                      onPress={() => descExpanded.set(!descExpanded())}
                      focusVisibleStyle={focusRing()}
                      style={{ cursor: "default" }}
                    >
                      <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>
                        {descExpanded() ? L("Show less", "收起描述") : L("Read full description", "展开完整描述")}
                      </Text>
                    </View>
                  </If>
                </View>
              </View>
            </If>

            <If when={earlierRounds().length > 0}>
              <View
                role="button"
                onPress={() => roundsExpanded.set(!roundsExpanded())}
                focusVisibleStyle={focusRing()}
                style={{ cursor: "default" }}
              >
                <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.muted }}>
                  {roundsExpanded()
                    ? L("Hide earlier rounds", "收起历史轮次")
                    : L(`${earlierRounds().length} earlier rounds`, `查看前 ${earlierRounds().length} 轮评审`)}
                </Text>
              </View>
            </If>

            <If when={roundsExpanded() && earlierRounds().length > 0}>
              <View style={{ gap: 10, paddingTop: 4 }}>
                <Each of={earlierRounds()} key={(r, i) => `${r.date}-${r.headSha ?? i}`}>
                  {(r) => (
                    <View style={{ paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: colors.line, gap: 2 }}>
                      <Text style={{ fontSize: 12, color: colors.faint }}>
                        {`${r().date}${r().round ? ` · ${L(`Round ${r().round}`, `第 ${r().round} 轮`)}` : ""}`}
                      </Text>
                      <Text style={{ fontSize: 13, lineHeight: 19, color: colors.muted }}>{cleanProse(r().summary)}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>

          {/* 4. Signature Inset-Grouped Evidence Card (Noob's calm visual anchor) */}
          <View style={{ gap: 8 }}>
            <View style={{ borderRadius: 14, borderCurve: "continuous", overflow: "hidden", ...cardElevation() }}>
              <EvidenceRow
                first
                icon="git-pr"
                title={`PR #${pr().number}`}
                subtitle={diffSubtitle()}
                trailing={pr().repo}
                onPress={() => void openUrl(pr().url).catch(() => {})}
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
                    onPress={() => props.onOpenTask(t().id)}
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
                    onPress={() => onOpenPrivateReport(r())}
                  />
                )}
              </Each>
              <If when={!!pr().decisionId}>
                <EvidenceRow
                  icon="message-square"
                  iconTint={colors.warn}
                  title={L("Open decision card", "关联待拍板决策卡")}
                  trailing={pr().decisionId}
                  onPress={() => props.onOpenDecision(pr().decisionId!)}
                />
              </If>
              {/* Quiet collapsed CI row — never blocks merge */}
              <EvidenceRow
                testID="pr-ci-toggle"
                icon={ci().state === "passed" ? "check-circle" : ci().state === "failed" ? "x-circle" : "clock"}
                iconTint={ciTint()}
                title={ciLabel()}
                trailing={ci().checks.length ? (ciExpanded() ? L("Hide", "收起") : L("Details", "展开")) : undefined}
                chevron={false}
                onPress={ci().checks.length ? () => ciExpanded.set(!ciExpanded()) : undefined}
              />
              <If when={ciExpanded() && ci().checks.length > 0}>
                <View style={{ paddingHorizontal: 16, paddingBottom: 12, paddingTop: 6, gap: 6, backgroundColor: colors.inset, borderTopWidth: 0.5, borderTopColor: colors.line }}>
                  <Each of={ci().checks} key={(c, i) => `${c.name}-${i}`}>
                    {(c) => (
                      <View
                        role={c().url ? "button" : undefined}
                        onPress={c().url ? () => void openUrl(c().url!).catch(() => {}) : undefined}
                        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2, cursor: "default" }}
                      >
                        <Icon
                          name={c().status === "passed" ? "check" : c().status === "failed" ? "close" : "clock"}
                          size={12}
                          tint={c().status === "passed" ? colors.up : c().status === "failed" ? colors.danger : colors.pending}
                        />
                        <Text style={{ flex: 1, fontSize: 12.5, color: c().status === "failed" ? colors.text : colors.muted, numberOfLines: 1 }}>{c().name}</Text>
                        <Text style={{ fontSize: 11.5, color: colors.faint }}>
                          {c().status === "passed" ? L("passed", "通过") : c().status === "failed" ? L("failed", "失败") : c().status === "pending" ? L("pending", "进行中") : c().status}
                        </Text>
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

          {/* 5. Concise Timeline ("How we got here" / "经过") */}
          <If when={(pr().story?.length ?? 0) > 0}>
            <View style={{ gap: 10, paddingTop: 4 }}>
              <Text role="header" style={{ fontSize: 13.5, fontWeight: "600", color: colors.text }}>
                {L("How we got here", "经过")}
              </Text>
              <View style={{ gap: 10 }}>
                <Each of={pr().story!} key={(s, i) => `${s.at}-${s.taskId ?? i}`}>
                  {(s) => (
                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                      <Text style={{ width: 50, fontSize: 12, lineHeight: 20, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                        {s().at.length > 10 ? agoShort(s().at) : s().at}
                      </Text>
                      <View style={{ width: 6, height: 6, borderRadius: 3, borderWidth: 1.5, borderColor: s().kind === "override" ? colors.warn : colors.faint, marginTop: 7, flexShrink: 0 }} />
                      <Text style={{ flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 20, color: colors.muted }}>
                        {cleanProse(s().text)}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          {/* Live feedback banner */}
          <If when={props.feedback() || runningOp() || (lastOp()?.state === "error")}>
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 10,
                borderCurve: "continuous",
                backgroundColor: props.feedback()?.tone === "danger" || lastOp()?.state === "error" ? tints.danger : props.feedback()?.tone === "success" ? tints.up : tints.info,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <If when={!!runningOp()}><Spinner size={13} tint={colors.info} /></If>
              <Text style={{ flex: 1, fontSize: 13, color: props.feedback()?.tone === "danger" || lastOp()?.state === "error" ? colors.danger : props.feedback()?.tone === "success" ? colors.up : colors.text }}>
                {runningOp()?.message ?? props.feedback()?.text ?? lastOp()?.message ?? ""}
              </Text>
            </View>
          </If>
        </Scroll>

        <PrActionBar
          pr={pr}
          wide={props.wide}
          busyOp={props.busyOp}
          mergeMethod={props.mergeMethod}
          onMergeConfirm={props.onOpenMergeConfirm}
          onEditTitle={props.onOpenEditTitle}
          onOverride={props.onOpenOverride}
          onCustom={props.onOpenCustom}
          runAction={props.runAction}
        />
        <PrDialogs
          pr={pr}
          busyOp={props.busyOp}
          mergeConfirmOpen={props.mergeConfirmOpen}
          mergeSubjectDraft={props.mergeSubjectDraft}
          mergeBodyDraft={props.mergeBodyDraft}
          mergeMethod={() => props.mergeMethod()}
          editTitleOpen={props.editTitleOpen}
          editTitleDraft={props.editTitleDraft}
          overrideOpen={props.overrideOpen}
          overrideTarget={props.overrideTarget}
          overrideReason={props.overrideReason}
          overrideDispatch={props.overrideDispatch}
          customOpen={props.customOpen}
          customNote={props.customNote}
          onMerge={props.onMerge}
          onEditTitle={props.onEditTitleSubmit}
          onOverride={props.onOverrideSubmit}
          onCustomSubmit={props.onCustomSubmit}
        />
      </View>
  );
}
