/**
 * The open pull requests a message names, under it: one compact row each, with where it stands and the one thing to do
 * next (Merge, Resolve conflicts). The rest is one press away: the row opens the PR's page, the menu has the other actions.
 */
import { openUrl, signal, Text, untracked, View, windowSize } from "nsh";
import { Menu } from "nsh/base";
import { L } from "../i18n";
import { isPrMergeRequested, isPrReadyToMerge, shortRepoName, type PrActionKind, type PrItem } from "../prs";
import { alpha, Button, colors, corner, focusRing, Icon, isDark, Spinner, touch, type IconName } from "../ui";
import { menuBox, menuEnter, MenuPanel, MenuRow, MenuSep } from "../ui/menu";
import { forgetPrActions, mergedHere, mergeLabel, prActionOn, prActionOnLabel, prHeld, prPending, sendPrAction } from "./merge";
import type { PrsHubBridge } from "./PrCommon";
import { cleanTitle } from "./PrCommon";

/** What the rows need from the app; `onMerge` asks for the confirmation. */
export type PrRowsHost = { bridge: PrsHubBridge; onOpen: (id: string) => void; onMerge: (pr: PrItem) => void };

/** Rows shown before "Show N more": a summary that names a dozen stays a message. */
const SHOWN = 4;
/** PRs as last seen: the list drops one as it merges, and its row stays to say so. */
const seen = new Map<string, PrItem>();
/** Another hub, or a sign-out, starts with none of the last one's. */
export function forgetPrRows() {
  seen.clear();
  forgetPrActions();
  mergedHere.set(new Set());
}

export function PrRows(props: { host: PrRowsHost; ids: string[] }) {
  const all = signal(false);
  const snap = () => props.host.bridge.prs();
  const live = (id: string) => snap().items.find((p) => p.id.toLowerCase() === id);
  /** Gone from the open ones after its merge was asked for, so worth a last word. */
  const ended = (id: string) => {
    const last = seen.get(id);
    return !!last && (mergedHere().has(last.id) || (isPrMergeRequested(last) && snap().repos.includes(last.repo)));
  };
  const rows = () => props.ids.filter((id) => {
    const pr = live(id);
    if (pr) seen.set(id, pr);
    return !!pr || ended(id);
  });
  const more = () => (all() ? 0 : Math.max(0, rows().length - SHOWN));
  return (
    <If when={rows().length}>
      <View testID="msg-prs" style={{ width: "100%", maxWidth: 680, marginTop: 6, padding: 3, borderRadius: corner.item + 3, borderCurve: "continuous", backgroundColor: alpha(colors.text, isDark() ? 0.05 : 0.032) }}>
        <Each of={more() ? rows().slice(0, SHOWN) : rows()} key={(id) => id}>
          {(id) => <PrRow host={props.host} pr={live(id()) ?? seen.get(id())!} ended={!live(id())} />}
        </Each>
        <If when={more()}>
          <View role="button" testID="msg-prs-more" onPress={() => all.set(true)} hoverStyle={{ backgroundColor: alpha(colors.text, 0.05) }} focusVisibleStyle={focusRing()}
            style={{ height: touch ? 40 : 28, justifyContent: "center", paddingLeft: 32, borderRadius: corner.item, borderCurve: "continuous", cursor: "default" }}>
            <Text style={{ fontSize: 12.5, color: colors.muted }}>{L(`Show ${more()} more`, `还有 ${more()} 个`)}</Text>
          </View>
        </If>
      </View>
    </If>
  );
}

/** A task's pull requests: the open ones as rows with their next step, the others (merged, closed, or in a repository the
 *  app does not watch) as links to GitHub. */
export function TaskPrs(props: { host: PrRowsHost; ids: string[] }) {
  const open = () => new Set(props.host.bridge.prs().items.map((p) => p.id.toLowerCase()));
  const live = () => props.ids.filter((id) => open().has(id));
  const rest = () => props.ids.filter((id) => !open().has(id));
  return (
    <View testID="task-prs" style={{ gap: 4 }}>
      <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.muted }}>{L("Pull requests", "关联 PR")}</Text>
      <If when={live().length}><PrRows host={props.host} ids={live()} /></If>
      <If when={rest().length}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
          <Each of={rest()} key={(id) => id}>
            {(id) => (
              <View role="link" testID={`task-pr-${id()}`} accessibilityLabel={L(`${id()} on GitHub`, `在 GitHub 打开 ${id()}`)}
                onPress={() => void openUrl(`https://github.com/${id().replace("#", "/pull/")}`).catch(() => {})}
                hoverStyle={{ backgroundColor: alpha(colors.text, 0.08) }} focusVisibleStyle={focusRing()}
                style={{ height: touch ? 36 : 26, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 9, borderRadius: corner.item, borderCurve: "continuous", backgroundColor: alpha(colors.text, isDark() ? 0.05 : 0.032), cursor: "default" }}>
                <Icon name="git-pr" size={13} tint={colors.muted} />
                <Text style={{ fontSize: 12.5, color: colors.text, fontVariant: ["tabular-nums"] }}>{shortRepoName(id())}</Text>
                <Icon name="external-link" size={11} tint={colors.faint} />
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function PrRow(props: { host: PrRowsHost; pr: PrItem; ended: boolean }) {
  const b = props.host.bridge;
  const pr = () => props.pr;
  const busy = signal(false);
  /** Two short lines on a phone, one line where there is room. */
  const narrow = () => windowSize().width < 700;
  const under = () => (props.ended ? null : prPending(b, pr().id));
  const conflict = () => pr().mergeable === "CONFLICTING";
  const on = (action: PrActionKind) => prActionOn(pr(), action);
  const solving = () => conflict() && on("resolve_conflict");
  const fixing = () => !conflict() && !isPrReadyToMerge(pr()) && on("fix_review");
  /** Something is on its way for this PR: its actions wait. */
  const held = () => busy() || prHeld(b, pr().id);
  const spinning = () => !!under() || solving() || fixing() || busy();

  const icon = (): { name: IconName; tint: string } => {
    const p = pr();
    if (props.ended) return { name: "git-merge", tint: mergedHere().has(p.id) ? colors.up : colors.faint };
    if (p.isDraft) return { name: "git-pr-draft", tint: colors.faint };
    if (p.reviewStatus === "approved") return { name: "check-circle", tint: colors.up };
    if (p.reviewStatus === "changes_requested") return { name: "x-circle", tint: colors.danger };
    if (p.reviewStatus === "needs_decision") return { name: "clock", tint: colors.warn };
    return { name: "git-pr", tint: colors.info };
  };
  /** The one thing to know before pressing, the most pressing first. */
  const note = (): { text: string; tint: string } => {
    const p = pr();
    // the host may also have merged a kept request later, or someone closed it: the list does not say which
    if (props.ended) return mergedHere().has(p.id) ? { text: L("Merged", "已合并"), tint: colors.up } : { text: L("Merged or closed", "已合并或关闭"), tint: colors.muted };
    if (under() === "merge") return { text: mergeLabel(p), tint: colors.up };
    if (under() === "override") return { text: L("Updating…", "更新中…"), tint: colors.warn };
    if (solving()) return { text: L("Agent on the conflicts", "Agent 解决冲突中"), tint: colors.muted };
    if (p.merge?.state === "held") return { text: L("Not merged", "未合并"), tint: colors.warn };
    if (conflict()) return { text: L("Conflicts", "有冲突"), tint: colors.warn };
    if (fixing()) return { text: L("Agent on the changes", "Agent 按意见修改中"), tint: colors.muted };
    if (p.ci.state === "failed") return { text: L("CI failed", "CI 失败"), tint: colors.danger };
    if (p.isDraft) return { text: "Draft", tint: colors.faint };
    if (p.reviewStatus === "changes_requested") return { text: "Request Changes", tint: colors.danger };
    if (p.reviewStatus === "needs_decision") return { text: L("Needs call", "待拍板"), tint: colors.warn };
    if (p.reviewStale) return { text: L("New commits since review", "评审后有新提交"), tint: colors.warn };
    if (p.ci.state === "pending") return { text: L("CI running", "CI 运行中"), tint: colors.muted };
    if (p.reviewStatus === "approved") return { text: "Approved", tint: colors.up };
    return { text: L("Awaiting review", "待评审"), tint: colors.muted };
  };
  const ref = () => `${shortRepoName(pr().repo)}#${pr().number}`;

  async function act(action: PrActionKind) {
    if (untracked(() => held() || on(action))) return;
    const p = untracked(pr);
    busy.set(true);
    const r = await sendPrAction(b, p, action);
    busy.set(false);
    b.onToast?.(r.text, r.ok ? "success" : "danger");
  }

  return (
    <View testID={`msg-pr-${ref()}`} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingRight: 3 }}>
      <View
        role="button"
        testID={`msg-pr-open-${ref()}`}
        accessibilityLabel={`${ref()} ${cleanTitle(pr().title)}, ${note().text}`}
        accessibilityState={{ disabled: props.ended }}
        onPress={() => !props.ended && props.host.onOpen(pr().id)}
        hoverStyle={props.ended ? undefined : { backgroundColor: alpha(colors.text, 0.05) }}
        activeStyle={props.ended ? undefined : { backgroundColor: alpha(colors.text, 0.09) }}
        focusVisibleStyle={focusRing()}
        style={{ flex: 1, minWidth: 0, minHeight: touch ? 46 : narrow() ? 42 : 34, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 9, borderRadius: corner.item, borderCurve: "continuous", cursor: "default" }}
      >
        <If when={spinning()} else={<Icon name={icon().name} size={14} weight={2.3} tint={icon().tint} />}>
          <Spinner size={14} tint={under() === "merge" ? colors.up : colors.muted} />
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: 1, ...(narrow() ? {} : { flexDirection: "row", alignItems: "center", gap: 10 }) }}>
          <Text style={{ minWidth: 0, ...(narrow() ? {} : { flex: 1 }), fontSize: touch ? 14 : 13, lineHeight: 18, fontWeight: "500", color: props.ended ? colors.muted : colors.text, numberOfLines: 1 }}>{cleanTitle(pr().title)}</Text>
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: narrow() ? 6 : 10 }}>
            <Text style={{ fontSize: 12, lineHeight: 16, color: colors.faint, fontVariant: ["tabular-nums"] }}>{ref()}</Text>
            <Text testID={`msg-pr-note-${ref()}`} style={{ flexShrink: 1, fontSize: 12, lineHeight: 16, color: note().tint, numberOfLines: 1 }}>{note().text}</Text>
          </View>
        </View>
      </View>
      <If when={!props.ended}>
        <If when={!under() && conflict() && !solving()}>
          <Button testID={`msg-pr-resolve-${ref()}`} size="sm" pill glass variant="secondary" label={L("Resolve", "解决冲突")} accessibilityLabel={L(`Resolve conflicts of ${ref()}`, `解决 ${ref()} 的冲突`)} disabled={busy()} onPress={() => void act("resolve_conflict")} />
        </If>
        <If when={!under() && isPrReadyToMerge(pr())}>
          <Button testID={`msg-pr-merge-${ref()}`} size="sm" pill glass variant="success" label={L("Merge", "合并")} accessibilityLabel={L(`Merge ${ref()}`, `合并 ${ref()}`)} disabled={busy()} onPress={() => props.host.onMerge(pr())} />
        </If>
        <Menu
          placement="bottom"
          align="end"
          offset={6}
          margin={8}
          popupStyle={menuBox()}
          popupStartingStyle={menuEnter("bottom")}
          trigger={
            <View role="button" testID={`msg-pr-menu-${ref()}`} accessibilityLabel={L(`More actions for ${ref()}`, `${ref()} 的更多操作`)}
              hoverStyle={{ backgroundColor: alpha(colors.text, 0.07) }} activeStyle={{ backgroundColor: alpha(colors.text, 0.11) }} focusVisibleStyle={focusRing()}
              style={{ width: touch ? 36 : 26, height: touch ? 36 : 26, alignItems: "center", justifyContent: "center", borderRadius: corner.item, borderCurve: "continuous", cursor: "default" }}>
              <Icon name="ellipsis" size={15} tint={colors.muted} />
            </View>
          }
        >
          <MenuPanel style={{ minWidth: 176 }}>
            <If when={isPrMergeRequested(pr())}>
              <MenuRow testID="msg-pr-cancel-merge" icon="x-circle" label={on("cancel_merge") ? prActionOnLabel("cancel_merge") : L("Cancel merge", "取消合并")} disabled={held() || on("cancel_merge")} onSelect={() => void act("cancel_merge")} />
            </If>
            <If when={conflict() && !under()}>
              <MenuRow testID="msg-pr-resolve-merge" icon="git-merge" label={solving() ? L("Merge once resolved", "解决后合并") : L("Resolve & merge", "解决冲突并合并")} disabled={held() || on("resolve_conflict_and_merge")} onSelect={() => void act("resolve_conflict_and_merge")} />
            </If>
            <If when={!isPrReadyToMerge(pr()) && !conflict() && !pr().isDraft && !under()}>
              <MenuRow testID="msg-pr-bypass-merge" icon="git-merge" label={L("Merge without approval…", "跳过评审直接合并…")} onSelect={() => props.host.onMerge(pr())} />
            </If>
            <MenuRow testID="msg-pr-review" icon="refresh" disabled={held() || on("review")} label={on("review") ? prActionOnLabel("review") : pr().reviewStatus === "pending" ? L("Ask Agent to review", "派 Agent 审查") : L("Re-review", "重新审查")} onSelect={() => void act("review")} />
            <If when={pr().ci.state === "failed" && !conflict()}>
              <MenuRow testID="msg-pr-fix-ci" icon="alert-triangle" label={on("fix_ci") ? prActionOnLabel("fix_ci") : L("Fix CI", "修复 CI")} disabled={held() || on("fix_ci")} onSelect={() => void act("fix_ci")} />
            </If>
            <MenuSep />
            <MenuRow testID="msg-pr-github" icon="external-link" label={L("Open on GitHub", "在 GitHub 中打开")} onSelect={() => void openUrl(pr().url).catch(() => {})} />
          </MenuPanel>
        </Menu>
      </If>
    </View>
  );
}
