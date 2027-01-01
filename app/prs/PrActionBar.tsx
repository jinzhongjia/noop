import { signal, Text, View, type Signal } from "nsh";
import { Menu, Submenu } from "nsh/base";
import { glassSuccessInk, liquidGlassButton } from "../ui/glass";
import { menuBox, menuEnter, MenuPanel, menuRow, menuRowCorner, menuRowHover, MenuRow, MenuSep } from "../ui/menu";
import { Button, colors, focusRing, Icon, isDark, Spinner, touch } from "../ui";
import { L } from "../i18n";
import { isPrReadyToMerge, isStaleRc, type PrActionKind, type PrItem, type PrMergeMethod } from "../prs";

function mergeMethodLabel(m: PrMergeMethod) {
  return m === "squash" ? L("Squash and merge", "Squash 合并")
    : m === "rebase" ? L("Rebase and merge", "Rebase 合并")
      : L("Create a merge commit", "Merge commit");
}

export function PrActionBar(props: {
  pr: () => PrItem;
  wide: boolean;
  busyOp: () => string | null;
  mergeMethod: Signal<PrMergeMethod>;
  onMergeConfirm: (pr: PrItem) => void;
  onEditTitle: (pr: PrItem) => void;
  onOverride: (pr: PrItem) => void;
  onCustom: () => void;
  runAction: (pr: PrItem, action: PrActionKind, note?: string) => Promise<void> | void;
}) {
  const pr = props.pr;
  const busyOp = props.busyOp;
  const mergeMethod = props.mergeMethod;
  const splitHover = signal<"left" | "right" | null>(null);
  const conflict = () => pr().mergeable === "CONFLICTING";
  const ready = () => isPrReadyToMerge(pr());
  const staleRc = () => isStaleRc(pr());
  const ci = () => pr().ci;
  return (
        <View
          testID="pr-action-bar"
          style={{
            borderTopWidth: 0.5,
            borderTopColor: colors.line,
            backgroundColor: colors.background,
            paddingHorizontal: props.wide ? 24 : 16,
            paddingVertical: 12,
          }}
        >
          <View
            style={{
              maxWidth: 780,
              width: "100%",
              alignSelf: "center",
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            {/* Primary action adapts cleanly to PR state */}
            <If when={conflict()} else={
              <If when={staleRc()} else={
                /* Ready / Normal PR: standalone emerald Liquid Glass Merge button with confident minWidth */
                <View
                  role="button"
                  testID="pr-merge-btn"
                  accessibilityLabel={L("Merge pull request", "合并 PR")}
                  onPress={() => !(pr().isDraft || !!busyOp()) && props.onMergeConfirm(pr())}
                  activeStyle={{ transform: [{ scale: 0.98 }], opacity: 0.88 }}
                  focusVisibleStyle={focusRing()}
                  style={{
                    minWidth: 112,
                    height: touch ? 38 : 34,
                    paddingHorizontal: 22,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    opacity: pr().isDraft || !!busyOp() ? 0.5 : 1,
                    cursor: "default",
                    ...liquidGlassButton(ready() ? "success" : "secondary", pr().isDraft || !!busyOp()),
                  }}
                >
                  <If when={busyOp() === "merge"}>
                    <Spinner size={13} tint={ready() ? glassSuccessInk() : colors.text} />
                  </If>
                  <Text style={{ fontSize: 13.5, fontWeight: "600", color: ready() ? glassSuccessInk() : colors.text, numberOfLines: 1 }}>
                    {L("Merge", "合并")}
                  </Text>
                </View>
              }>
                {/* Stale Request Changes (>7d): Primary push-to-approve pill */}
                <Button
                  testID="pr-followup-stale-btn"
                  variant="primary"
                  pill
                  glass
                  label={L("Push to Approve", "派 Agent 推进通过")}
                  loading={busyOp() === "followup_stale"}
                  disabled={!!busyOp()}
                  onPress={() => void props.runAction(pr(), "followup_stale")}
                />
              </If>
            }>
              {/* Conflict workflow: SplitButton (left = Resolve conflicts, right ∨ = Resolve & merge) */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  height: touch ? 38 : 34,
                  padding: 2,
                  overflow: "hidden",
                  opacity: !!busyOp() ? 0.5 : 1,
                  ...liquidGlassButton("primary", !!busyOp()),
                }}
              >
                <View
                  role="button"
                  testID="pr-resolve-conflict-btn"
                  accessibilityLabel={L("Resolve conflicts", "派 Agent 解决冲突")}
                  onPress={() => !busyOp() && void props.runAction(pr(), "resolve_conflict")}
                  onMouseEnter={() => splitHover.set("left")}
                  onMouseLeave={() => splitHover.set(null)}
                  hoverStyle={{ backgroundColor: isDark() ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.14)" }}
                  activeStyle={{ opacity: 0.82 }}
                  focusVisibleStyle={focusRing()}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    height: "100%",
                    paddingLeft: 14,
                    paddingRight: 11,
                    borderRadius: 999,
                    borderCurve: "circular",
                    cursor: "default",
                    transitionProperty: "background-color, opacity",
                    transitionDuration: 120,
                  }}
                >
                  <If when={busyOp() === "resolve_conflict" || busyOp() === "resolve_conflict_and_merge"}>
                    <Spinner size={13} tint={colors.onAccent} />
                  </If>
                  <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.onAccent, numberOfLines: 1 }}>
                    {L("Resolve conflicts", "派 Agent 解决冲突")}
                  </Text>
                </View>
                <View
                  style={{
                    width: 0.5,
                    height: 15,
                    backgroundColor: isDark() ? "rgba(13,17,23,0.22)" : "rgba(255,255,255,0.28)",
                    opacity: splitHover() ? 0 : 1,
                    transitionProperty: "opacity",
                    transitionDuration: 120,
                  }}
                />
                <Menu
                  placement="top"
                  align="end"
                  offset={8}
                  margin={8}
                  popupStyle={menuBox()}
                  popupStartingStyle={menuEnter("top")}
                  trigger={
                    <View
                      role="button"
                      testID="pr-conflict-more"
                      accessibilityLabel={L("More conflict actions", "更多解冲突选项")}
                      onMouseEnter={() => splitHover.set("right")}
                      onMouseLeave={() => splitHover.set(null)}
                      hoverStyle={{ backgroundColor: isDark() ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.14)" }}
                      activeStyle={{ opacity: 0.78 }}
                      focusVisibleStyle={focusRing()}
                      style={{
                        height: "100%",
                        paddingLeft: 8,
                        paddingRight: 10,
                        borderRadius: 999,
                        borderCurve: "circular",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "default",
                        transitionProperty: "background-color, opacity",
                        transitionDuration: 120,
                      }}
                    >
                      <Icon name="chevron-down" size={13} tint={colors.onAccent} />
                    </View>
                  }
                >
                  <MenuPanel style={{ minWidth: 192 }}>
                    <MenuRow
                      testID="pr-resolve-and-merge-btn"
                      icon="git-merge"
                      label={L("Resolve & merge", "解决冲突并合并")}
                      onSelect={() => void props.runAction(pr(), "resolve_conflict_and_merge")}
                    />
                  </MenuPanel>
                </Menu>
              </View>
            </If>

            {/* Compact ··· Liquid Glass Menu holding all infrequent / secondary actions */}
            <Menu
              placement="top"
              align="start"
              offset={8}
              margin={8}
              popupStyle={menuBox()}
              popupStartingStyle={menuEnter("top")}
              trigger={
                <View
                  role="button"
                  testID="pr-more-btn"
                  accessibilityLabel={L("More actions", "更多操作")}
                  activeStyle={{ transform: [{ scale: 0.96 }] }}
                  focusVisibleStyle={focusRing()}
                  style={{
                    width: touch ? 38 : 34,
                    height: touch ? 38 : 34,
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "default",
                    ...liquidGlassButton("secondary", !!busyOp()),
                  }}
                >
                  <Icon name="ellipsis" size={16} tint={colors.text} />
                </View>
              }
            >
              <MenuPanel style={{ minWidth: 204 }}>
                <If when={!conflict() && !staleRc() && pr().allowedMethods.length > 1}>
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
                <MenuRow
                  testID="pr-edit-title-item"
                  icon="pencil"
                  label={L("Edit title…", "修改标题…")}
                  onSelect={() => props.onEditTitle(pr())}
                />
                <MenuRow
                  testID="pr-override-btn"
                  icon="sliders"
                  label={pr().reviewStatus === "approved" ? L("Request changes…", "改为打回…") : L("Approve…", "改为通过…")}
                  onSelect={() => props.onOverride(pr())}
                />
                <MenuRow
                  testID="pr-review-btn"
                  icon="refresh"
                  label={L("Re-review", "重新审查")}
                  disabled={!!busyOp()}
                  onSelect={() => void props.runAction(pr(), "review")}
                />
                <If when={ci().state === "failed" && !conflict()}>
                  <MenuRow
                    testID="pr-fix-ci-btn"
                    icon="alert-triangle"
                    label={L("Fix CI", "修复 CI")}
                    disabled={!!busyOp()}
                    onSelect={() => void props.runAction(pr(), "fix_ci")}
                  />
                </If>
                <MenuSep />
                <MenuRow
                  testID="pr-custom-btn"
                  icon="message-square"
                  label={L("Custom instructions…", "给 Agent 其他指示…")}
                  onSelect={() => props.onCustom()}
                />
              </MenuPanel>
            </Menu>
          </View>
        </View>
  );
}
