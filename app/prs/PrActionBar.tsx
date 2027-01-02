import type { JSX } from "nsh";
import { cleanup, effect, openUrl, signal, Text, untracked, View } from "nsh";
import { Menu, Submenu } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { L } from "../i18n";
import { isPrMergeRequested, isPrReadyToMerge, isStaleRc, prStarTasks, type PrActionKind, type PrItem, type PrMergeMethod } from "../prs";
import { Button, colors, focusRing, Icon, IconButton, isDark, Spinner, touch, type IconName } from "../ui";
import { flatButtonState, glassSuccessInk, liquidGlassButton } from "../ui/glass";
import { menuBox, menuEnter, MenuPanel, menuRow, menuRowCorner, menuRowHover, MenuRow, MenuSep } from "../ui/menu";
import { starColor, starLabel } from "../ui/star";
import { mergeLabel, prActionOn, prActionOnLabel, prHeld, prPending, type PrMerge } from "./merge";
import type { PrsBar, PrsHubBridge } from "./PrCommon";

function mergeMethodLabel(m: PrMergeMethod) {
  return m === "squash" ? L("Squash and merge", "Squash 合并")
    : m === "rebase" ? L("Rebase and merge", "Rebase 合并")
      : L("Create a merge commit", "Merge commit");
}

export function PrActionBar(props: {
  bridge: PrsHubBridge;
  pr: () => PrItem;
  wide: boolean;
  inBar: boolean;
  busyOp: () => string | null;
  merge: PrMerge;
  onBar?: (bar: PrsBar | null) => void;
  onOpenEditTitle: (pr: PrItem) => void;
  onOpenOverride: (pr: PrItem) => void;
  onOpenChat: () => void;
  runAction: (pr: PrItem, action: PrActionKind, note?: string) => Promise<void> | void;
}) {
  const b = props.bridge;
  const pr = props.pr;
  const merge = props.merge;
  const mergeMethod = merge.method;
  const splitHover = signal<"left" | "right" | null>(null);
  const conflict = () => pr().mergeable === "CONFLICTING";
  const on = (action: PrActionKind) => prActionOn(pr(), action);
  const solving = () => on("resolve_conflict");
  const fixing = () => on("fix_review");
  /** A press is on its way, or the review is being changed: the PR's actions wait. */
  const held = () => !!props.busyOp() || prHeld(b, pr().id);
  const ready = () => isPrReadyToMerge(pr());
  const staleRc = () => isStaleRc(pr());
  const merging = () => prPending(b, pr().id) === "merge";
  const star = () => prStarTasks(pr(), (id) => !!b.stars?.has(id));
  const canStar = () => star().tasks.length > 0;
  const starText = () => (canStar() ? `${starLabel(star().on)} · ${star().tasks.map((t) => t.id).join(", ")}` : L("No linked task to star yet", "还没有关联任务，不能加星标"));
  const pressStar = () => { for (const t of star().tasks) void b.stars?.toggle(t); };
  const StarButton = (p: { sm?: boolean }) => (
    <If when={!!b.stars?.ready()}>
      <IconButton testID="pr-star" icon={star().on ? "star-filled" : "star"} size={p.sm ? "sm" : undefined} tone={star().on ? starColor() : undefined} disabled={!canStar()} label={starText()} onPress={pressStar} />
    </If>
  );

  type MoreAction = { id: string; icon: IconName; symbol: string; label: string; disabled?: boolean; run: () => void };
  /** What the menu leads with: taking a merge request back, or merging a PR nobody approved. */
  const mergeActions = (): MoreAction[] => [
    ...(isPrMergeRequested(pr())
      ? [{ id: "pr-cancel-merge-item", icon: "x-circle", symbol: "xmark.circle", label: on("cancel_merge") ? prActionOnLabel("cancel_merge") : L("Cancel merge", "取消合并"), disabled: held() || on("cancel_merge"), run: () => void props.runAction(pr(), "cancel_merge") } as MoreAction]
      : []),
    ...(!ready() && !conflict() && !pr().isDraft && !merging()
      ? [{
        id: "pr-bypass-merge-item", icon: "git-merge", symbol: "arrow.triangle.merge",
        label: L("Merge without approval…", "跳过评审直接合并…"), disabled: held(), run: () => merge.confirm(pr()),
      } as MoreAction]
      : []),
  ];
  const picksMethod = () => !conflict() && !pr().isDraft && pr().allowedMethods.length > 1;
  const moreActions = (): MoreAction[] => [
    { id: "pr-edit-title-item", icon: "pencil", symbol: "pencil", label: L("Edit title…", "修改标题…"), run: () => props.onOpenEditTitle(pr()) },
    {
      id: "pr-override-btn", icon: "sliders", symbol: "slider.horizontal.3",
      label: pr().reviewStatus === "approved" ? L("Request changes…", "改为打回…") : L("Approve…", "改为通过…"), disabled: held(), run: () => props.onOpenOverride(pr()),
    },
    { id: "pr-review-btn", icon: "refresh", symbol: "arrow.clockwise", label: on("review") ? prActionOnLabel("review") : L("Re-review", "重新审查"), disabled: held() || on("review"), run: () => void props.runAction(pr(), "review") },
    ...(pr().ci.state === "failed" && !conflict()
      ? [{ id: "pr-fix-ci-btn", icon: "alert-triangle", symbol: "exclamationmark.triangle", label: on("fix_ci") ? prActionOnLabel("fix_ci") : L("Fix CI", "修复 CI"), disabled: held() || on("fix_ci"), run: () => void props.runAction(pr(), "fix_ci") } as MoreAction]
      : []),
  ];
  const openOnGithub = () => void openUrl(pr().url).catch(() => {});
  const ActionRow = (p: { a: MoreAction }) => (
    <MenuRow testID={p.a.id} icon={p.a.icon} label={p.a.label} disabled={p.a.disabled} onSelect={() => p.a.run()} />
  );
  const moreMenu = (trigger: JSX.Element) => (
    <Menu
      placement="bottom"
      align="end"
      offset={6}
      margin={8}
      popupStyle={menuBox()}
      popupStartingStyle={menuEnter("bottom")}
      trigger={trigger}
    >
      <MenuPanel style={{ minWidth: 156 }}>
        <Each of={mergeActions()} key={(a) => a.id}>{(a) => <ActionRow a={a()} />}</Each>
        <If when={picksMethod()}>
          <Submenu
            offset={4}
            trigger={
              <View
                testID="pr-merge-method"
                hoverStyle={menuRowHover()}
                activeStyle={menuRowHover()}
                style={{
                  minHeight: menuRow.height,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: menuRow.gap,
                  paddingHorizontal: menuRow.padX,
                  borderRadius: menuRowCorner,
                  borderCurve: "continuous",
                  cursor: "default",
                }}
              >
                <Icon name="git-merge" size={menuRow.icon} tint={colors.muted} />
                <Text style={{ flex: 1, minWidth: 0, ...menuRow.label, color: colors.text, numberOfLines: 1 }}>{L("Merge method", "合并方式")}</Text>
                <Text style={{ fontSize: 12, color: colors.muted }}>{mergeMethod()}</Text>
                <Icon name="chevron" size={12} tint={colors.faint} />
              </View>
            }
            back={
              <View
                style={{
                  minHeight: menuRow.height,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: menuRow.gap,
                  paddingHorizontal: menuRow.padX,
                  borderRadius: menuRowCorner,
                  borderCurve: "continuous",
                }}
              >
                <Icon name="back" size={menuRow.icon} tint={colors.muted} />
                <Text style={{ ...menuRow.label, color: colors.text }}>{L("Back", "返回")}</Text>
              </View>
            }
          >
            <MenuPanel style={{ minWidth: 180 }}>
              <Each of={pr().allowedMethods} key={(m) => m}>
                {(m) => (
                  <MenuRow
                    testID={`pr-method-${m()}`}
                    label={mergeMethodLabel(m())}
                    checked={mergeMethod() === m()}
                    onSelect={() => mergeMethod.set(m())}
                  />
                )}
              </Each>
            </MenuPanel>
          </Submenu>
          <MenuSep />
        </If>
        <Each of={moreActions()} key={(a) => a.id}>{(a) => <ActionRow a={a()} />}</Each>
        <If when={props.inBar}>
          <MenuSep />
          <MenuRow
            testID="pr-open-github"
            icon="external-link"
            label={L("Open on GitHub", "在 GitHub 中打开")}
            onSelect={openOnGithub}
          />
        </If>
      </MenuPanel>
    </Menu>
  );

  const moreItems = (): MenuItem[] => {
    const item = (a: MoreAction): MenuItem => ({ label: a.label, symbol: a.symbol, disabled: a.disabled, onSelect: a.run });
    const merges = mergeActions().map(item);
    if (picksMethod()) merges.push({
      label: L("Merge method", "合并方式"), symbol: "arrow.triangle.merge",
      submenu: [...pr().allowedMethods.map((m): MenuItem => ({ label: mergeMethodLabel(m), checked: mergeMethod() === m, onSelect: () => mergeMethod.set(m) }))],
    });
    return [
      ...merges,
      ...(merges.length ? [{ type: "separator" } as const] : []),
      ...moreActions().map(item),
      { type: "separator" },
      { label: L("Open on GitHub", "在 GitHub 中打开"), symbol: "arrow.up.right.square", onSelect: openOnGithub },
    ];
  };
  // The next step stays on the page, in its color: a bar button of the system's takes none.
  effect(() => {
    if (!props.inBar || !props.onBar) return;
    untracked(() => props.onBar!({
      items: () => [{ key: "pr-more-btn", symbol: "ellipsis", label: L("More actions", "更多操作"), menu: moreItems() },
        ...(b.stars?.ready() ? [{ key: "pr-star", symbol: star().on ? "star.fill" : "star", label: starText(), disabled: !canStar(), onPress: pressStar }] : [])],
      right: () => <View style={{ flexDirection: "row", alignItems: "center" }}><StarButton />{moreMenu(
        <View role="button" testID="pr-more-btn" accessibilityLabel={L("More actions", "更多操作")} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <Icon name="ellipsis" size={20} tint={colors.text} />
        </View>,
      )}</View>,
    }));
    cleanup(() => untracked(() => props.onBar?.(null)));
  });

  return (
    <View testID="pr-action-bar" style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
      {/* Primary action adapts strictly to PR state: only Approved PRs get the green Merge primary button */}
      <If when={conflict() && !merging()} else={
        <If when={staleRc() && !merging()} else={
          <If when={ready() || merging()} else={
            <Button
              testID="pr-ask-review-btn"
              size="sm"
              variant="secondary"
              pill
              glass
              label={on("review")
                ? prActionOnLabel("review")
                : fixing() ? prActionOnLabel("fix_review")
                : pr().reviewStatus === "changes_requested"
                  ? L("Re-review", "重新审查")
                  : L("Ask Agent to review", "派 Agent 审查")}
              loading={on("review") || fixing()}
              disabled={held() || on("review") || fixing()}
              onPress={() => void props.runAction(pr(), "review")}
            />
          }>
            <View
              role="button"
              testID="pr-merge-btn"
              accessibilityLabel={merging() ? L("Merging pull request…", "正在合并 PR…") : L("Merge pull request", "合并 PR")}
              accessibilityState={{ disabled: merging() || held() }}
              onPress={() => !merging() && !held() && merge.confirm(pr())}
              hoverStyle={merging() || held() ? undefined : (flatButtonState("success", "hover") ?? { opacity: 0.92 })}
              activeStyle={merging() || held() ? undefined : { transform: [{ scale: 0.98 }], ...(flatButtonState("success", "press") ?? { opacity: 0.88 }) }}
              focusVisibleStyle={focusRing()}
              style={{
                minWidth: 92,
                height: touch ? 34 : 30,
                paddingHorizontal: 18,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                opacity: merging() || held() ? 0.65 : 1,
                cursor: "default",
                ...liquidGlassButton("success", merging() || held()),
              }}
            >
              <If when={merging()}>
                <Spinner size={12} tint={glassSuccessInk()} />
              </If>
              <Text style={{ fontSize: 13, fontWeight: "600", color: glassSuccessInk(), numberOfLines: 1 }}>
                {merging() ? mergeLabel(pr()) : L("Merge", "合并")}
              </Text>
            </View>
          </If>
        }>
          <Button
            testID="pr-followup-stale-btn"
            size="sm"
            variant="primary"
            pill
            glass
            label={on("followup_stale") ? prActionOnLabel("followup_stale") : L("Push to Approve", "派 Agent 推进通过")}
            loading={on("followup_stale")}
            disabled={held() || on("followup_stale")}
            onPress={() => void props.runAction(pr(), "followup_stale")}
          />
        </If>
      }>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            height: touch ? 34 : 30,
            padding: 2,
            overflow: "hidden",
            opacity: held() && !solving() ? 0.5 : 1,
            ...liquidGlassButton(solving() ? "secondary" : "primary", held() && !solving()),
          }}
        >
          <View
            role="button"
            testID="pr-resolve-conflict-btn"
            accessibilityLabel={solving() ? prActionOnLabel("resolve_conflict") : L("Resolve conflicts", "派 Agent 解决冲突")}
            accessibilityState={{ disabled: held() || solving() }}
            onPress={() => !held() && !solving() && void props.runAction(pr(), "resolve_conflict")}
            onMouseEnter={() => splitHover.set("left")}
            onMouseLeave={() => splitHover.set(null)}
            hoverStyle={solving() ? undefined : { backgroundColor: isDark() ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.14)" }}
            activeStyle={solving() ? undefined : { opacity: 0.82 }}
            focusVisibleStyle={focusRing()}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: "100%",
              paddingLeft: 12,
              paddingRight: 9,
              borderRadius: 999,
              borderCurve: "circular",
              cursor: "default",
              transitionProperty: "background-color, opacity",
              transitionDuration: 120,
            }}
          >
            <If when={solving()}>
              <Spinner size={12} tint={colors.muted} />
            </If>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: solving() ? colors.muted : colors.onAccent, numberOfLines: 1 }}>
              {solving() ? prActionOnLabel("resolve_conflict") : L("Resolve conflicts", "解决冲突")}
            </Text>
          </View>
          <View
            style={{
              width: 0.5,
              height: 13,
              backgroundColor: solving() ? colors.line : isDark() ? "rgba(13,17,23,0.22)" : "rgba(255,255,255,0.28)",
              opacity: splitHover() ? 0 : 1,
              transitionProperty: "opacity",
              transitionDuration: 120,
            }}
          />
          <Menu
            placement="bottom"
            align="end"
            offset={6}
            margin={8}
            popupStyle={menuBox()}
            popupStartingStyle={menuEnter("bottom")}
            trigger={
              <View
                role="button"
                testID="pr-conflict-more"
                accessibilityLabel={L("More conflict actions", "更多解冲突选项")}
                onMouseEnter={() => splitHover.set("right")}
                onMouseLeave={() => splitHover.set(null)}
                hoverStyle={{ backgroundColor: solving() ? colors.glassHover : isDark() ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.14)" }}
                activeStyle={{ opacity: 0.78 }}
                focusVisibleStyle={focusRing()}
                style={{
                  height: "100%",
                  paddingLeft: 7,
                  paddingRight: 9,
                  borderRadius: 999,
                  borderCurve: "circular",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "default",
                  transitionProperty: "background-color, opacity",
                  transitionDuration: 120,
                }}
              >
                <Icon name="chevron-down" size={12} tint={solving() ? colors.text : colors.onAccent} />
              </View>
            }
          >
            <MenuPanel style={{ minWidth: 164 }}>
              <MenuRow
                testID="pr-resolve-and-merge-btn"
                icon="git-merge"
                label={solving() ? L("Merge once resolved", "解决后合并") : L("Resolve & merge", "解决冲突并合并")}
                disabled={held() || on("resolve_conflict_and_merge")}
                onSelect={() => void props.runAction(pr(), "resolve_conflict_and_merge")}
              />
            </MenuPanel>
          </Menu>
        </View>
      </If>

      <If when={!props.inBar}>
        {moreMenu(
          <View
            role="button"
            testID="pr-more-btn"
            accessibilityLabel={L("More actions", "更多操作")}
            hoverStyle={flatButtonState("secondary", "hover") ?? { opacity: 0.92 }}
            activeStyle={{ transform: [{ scale: 0.96 }], ...(flatButtonState("secondary", "press") ?? { opacity: 0.88 }) }}
            focusVisibleStyle={focusRing()}
            style={{
              width: touch ? 34 : 30,
              height: touch ? 34 : 30,
              alignItems: "center",
              justifyContent: "center",
              cursor: "default",
              ...liquidGlassButton("secondary", held()),
            }}
          >
            <Icon name="ellipsis" size={15} tint={colors.text} />
          </View>,
        )}
      </If>
    </View>
  );
}
