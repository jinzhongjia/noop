/**
 * Merging a pull request, from its page and from a message that names it: one confirmation, one request, one state.
 */
import type { TextStyle, ViewStyle } from "nsh";
import { computed, effect, Keyboard, signal, Text, untracked, View } from "nsh";
import { Dialog, Input as BaseInput } from "nsh/base";
import { L } from "../i18n";
import { dialogLayer } from "../layers";
import { coversPrAction, isPrMergeRequested, isPrReadyToMerge, prLedgerRejection, prTaskFor, shortRepoName, type PrActionKind, type PrItem, type PrMergeMethod } from "../prs";
import { alpha, Button, CloseButton, colors, FormSheet, Icon, isDark, tints, usesFormSheet } from "../ui";
import type { PrsHubBridge } from "./PrCommon";
import { cleanTitle } from "./PrCommon";
export { cleanTitle };

/** What is under way on a PR: pressed here, or running on the host. */
export function prPending(b: PrsHubBridge, prId: string): "merge" | "override" | null {
  const local = b.pendingPrOps?.()?.[prId]?.kind;
  if (local) return local;
  const snap = b.prs();
  if (snap.items.some((x) => x.id === prId && isPrMergeRequested(x))) return "merge";
  const op = (snap.ops ?? []).find((o) => o.prId === prId && (o.kind === "merge" || o.kind === "override") && o.state === "running");
  return op?.kind === "merge" ? "merge" : op?.kind === "override" ? "override" : null;
}

export const mergeLabel = (pr: PrItem) =>
  pr.merge?.state === "resolving" ? L("Resolving conflicts…", "解决冲突中…")
    : pr.merge?.state === "waiting" ? L("Waiting to merge", "等待合并")
      : L("Merging…", "合并中…");

/** The last merge or override result told in a toast: the chat, the list and a PR's own page may all be mounted. */
let toldAt = 0;
/** PRs whose merge, pressed on this device, went through. */
export const mergedHere = signal<ReadonlySet<string>>(new Set());
/** Tells how a merge or an override ended, once; call it in an effect. */
export function tellPrOp(b: PrsHubBridge) {
  const s = b.prOpSettled?.();
  if (!s || s.at <= toldAt) return;
  toldAt = s.at;
  if (s.ok && s.gone && s.kind === "merge") mergedHere.update((m) => new Set(m).add(s.prId));
  // the review was not changed, so nobody was asked to work on it either
  if (!s.ok && s.kind === "override") for (const key of untracked(sent).keys()) if (key.startsWith(`${s.prId}@`) && key.endsWith(" fix_review")) forget(key);
  b.onToast?.(s.message, s.ok ? "success" : "danger");
}

/** What is going on with a PR that its own buttons wait for: a press on this device still on its way, or a new review state.
 *  A kept merge request is not: the owner may still change their mind about it. */
export function prHeld(b: PrsHubBridge, prId: string): boolean {
  const kept = b.prs().items.some((x) => x.id === prId && isPrMergeRequested(x));
  const local = b.pendingPrOps?.()?.[prId]?.kind;
  return local === "override" || (local === "merge" && !kept) || (b.prs().ops ?? []).some((o) => o.prId === prId && o.kind === "override" && o.state === "running");
}

/** What was asked for on this device, by PR, head and action, until the PR names the task that took it up. */
const sent = signal<ReadonlyMap<string, { action: PrActionKind }>>(new Map());
/** How long to wait for that task: a press the host never got must not lock the button. */
const TAKE_UP_MS = 120_000;
const headKey = (pr: PrItem) => `${pr.id}@${pr.headSha} `;
const forget = (key: string) => sent.update((m) => { const next = new Map(m); next.delete(key); return next; });
/** `action` was asked for: its button is locked until the host answers for it. Returns the way to take that back. */
export function markPrAction(pr: PrItem, action: PrActionKind): () => void {
  const key = headKey(pr) + action, press = { action };
  sent.update((m) => new Map(m).set(key, press));
  const undo = () => { if (untracked(sent).get(key) === press) forget(key); };
  setTimeout(undo, TAKE_UP_MS);
  return undo;
}
/** Another hub, or a sign-out, starts with none of the last one's. */
export function forgetPrActions() {
  sent.set(new Map());
}

/** An agent is on this already, or was just asked: the button says so and takes no press. */
export function prActionOn(pr: PrItem, action: PrActionKind): boolean {
  // a merge is on while its request is, not while the task is: canceled, it can be asked for again
  if (action !== "resolve_conflict_and_merge" && prTaskFor(pr, action)) return true;
  if (action === "cancel_merge" && !isPrMergeRequested(pr)) return false;
  for (const [key, did] of sent()) if (key.startsWith(headKey(pr)) && coversPrAction(did.action, action)) return true;
  return false;
}

/** What a button for `action` reads while an agent is on it. */
export const prActionOnLabel = (action: PrActionKind) =>
  action === "review" ? L("Reviewing…", "审查中…")
    : action === "fix_ci" ? L("Fixing CI…", "修复 CI 中…")
      : action === "followup_stale" ? L("Following up…", "推进中…")
        : action === "fix_review" ? L("Making the changes…", "按意见修改中…")
          : action === "cancel_merge" ? L("Canceling…", "取消中…")
            : L("Resolving conflicts…", "解决冲突中…");

/** Asks the team for something on a PR. `text`: what came of it, in words. */
export async function sendPrAction(b: PrsHubBridge, pr: PrItem, action: PrActionKind, note = ""): Promise<{ ok: boolean; taskId: string; text: string; queued?: boolean; opId?: string }> {
  if (action === "cancel_merge") forget(`${headKey(pr)}resolve_conflict_and_merge`);
  if (action === "resolve_conflict_and_merge") forget(`${headKey(pr)}cancel_merge`);
  if (action === "custom") return postPrAction(b, pr, action, note);
  const undo = markPrAction(pr, action);
  const r = await postPrAction(b, pr, action, note);
  if (!r.ok) undo();
  return r;
}

async function postPrAction(b: PrsHubBridge, pr: PrItem, action: PrActionKind, note: string): Promise<{ ok: boolean; taskId: string; text: string; queued?: boolean; opId?: string }> {
  try {
    const r = await b.api("POST", "/api/prs/action", { repo: pr.repo, number: pr.number, action, note, headSha: pr.headSha, baseRef: pr.baseRef, ledgerSeen: prLedgerRejection(pr.ledger) });
    if (!r.ok) return { ok: false, taskId: "", text: String(r.data.error ?? L("Dispatch failed.", "派发失败。")) };
    const taskId = typeof r.data.taskId === "string" ? r.data.taskId : "";
    return {
      ok: true,
      taskId,
      ...(r.data.queued ? { queued: true } : {}),
      ...(typeof r.data.opId === "string" ? { opId: r.data.opId } : {}),
      text: r.data.queued
        ? L("Dispatched to primary…", "已发送指令给主机…")
        : taskId
          ? L(`Assigned to ${taskId}`, `已派发任务 ${taskId}`)
          : String(r.data.message ?? L("Dispatched.", "已派发。")),
    };
  } catch (e) {
    return { ok: false, taskId: "", text: e instanceof Error ? e.message : L("Dispatch failed.", "派发失败。") };
  }
}

export type PrMerge = ReturnType<typeof createPrMerge>;

/** The confirmation's state and the request behind it. `onError`: why it did not go through; null as a new one starts. */
export function createPrMerge(b: PrsHubBridge, onError?: (text: string | null) => void, onQueued?: (text: string, opId?: string) => void) {
  const open = signal(false);
  const subject = signal("");
  /** The description as edited here; null shows the PR's own, which may still be on its way. */
  const bodyEdit = signal<string | null>(null);
  const method = signal<PrMergeMethod>("squash");
  /** The PR it was opened for, and that one only: the page may move on to another while it is open. */
  const asked = signal<PrItem | null>(null);
  /** The merge method confirmed with the dialog: another method needs a fresh confirmation. */
  const askedMethod = signal<PrMergeMethod>("squash");
  const live = () => b.prs().items.find((x) => x.id === asked()?.id);
  const pr = computed<PrItem | null>(() => live() ?? asked());
  const close = () => open.set(false);
  dialogLayer(open, close, true);
  // merged or closed meanwhile: nothing left to confirm
  effect(() => {
    if (!open()) return;
    const askedNow = asked();
    const cur = live();
    if (!cur) { close(); return; }
    // a new head on the same PR is another thing to confirm
    if (askedNow && cur.headSha !== askedNow.headSha) {
      close();
      onError?.(L("The pull request changed. Review it and confirm again.", "合并请求已变化，请重新确认。"));
    }
  });

  /** The usual method, where the repository allows it. */
  function useDefaultMethod(pr: PrItem) {
    const usual = untracked(b.prs).defaultMergeMethod ?? "squash";
    method.set(pr.allowedMethods.includes(usual) ? usual : pr.allowedMethods[0] ?? "squash");
  }

  function confirm(pr: PrItem) {
    if (usesFormSheet) Keyboard.dismiss(); // the composer's keyboard would cover the sheet
    if (!pr.allowedMethods.includes(untracked(method))) useDefaultMethod(pr);
    asked.set(pr);
    askedMethod.set(untracked(method));
    subject.set(`${cleanTitle(pr.title)} (#${pr.number})`);
    bodyEdit.set(null);
    open.set(true);
  }

  async function run(pr: PrItem) {
    if (untracked(() => prPending(b, pr.id))) return;
    onError?.(null);
    // The dialog confirms the PR, head and method it was opened for; anything else needs a fresh confirmation.
    const since = untracked(asked);
    const cur = untracked(live);
    if (!since || !cur || cur.id !== pr.id || cur.headSha !== since.headSha || untracked(method) !== untracked(askedMethod)) {
      close();
      onError?.(L("The pull request changed. Review it and confirm again.", "合并请求已变化，请重新确认。"));
      return;
    }
    forget(`${headKey(since)}cancel_merge`);
    const line = untracked(subject).replace(/\s*\n\s*/g, " ").trim(); // one line, though the sheet's field takes pasted breaks
    // the list carries no descriptions: one that has not arrived is left to GitHub's default, not sent as an empty one
    const body = untracked(bodyEdit) ?? (cur.body || (cur.detailFetchedAt ? "" : undefined));
    const failed = (text: string) => {
      b.onClearPrOpPending?.(pr.id);
      onError?.(text);
      b.onToast?.(text, "danger");
    };
    // 0ms non-blocking dialog close + explicit "Merging…" indicator on this PR (never prematurely removes or fakes success)
    close();
    b.onMarkPrOpPending?.(pr.id, "merge");
    try {
      const r = await b.api("POST", "/api/prs/merge", {
        repo: since.repo,
        number: since.number,
        headSha: since.headSha,
        baseRef: since.baseRef,
        ledgerSeen: prLedgerRejection(since.ledger),
        method: untracked(askedMethod),
        ...(line ? { subject: line } : {}),
        ...(body !== undefined ? { body } : {}),
      });
      if (!r.ok) {
        failed(String(r.data.error ?? L("Merge failed.", "合并失败。")));
      } else if (r.data.queued) {
        const opId = typeof r.data.opId === "string" ? r.data.opId : undefined;
        b.onMarkPrOpPending?.(since.id, "merge", opId);
        onQueued?.(L(`Merge queued for ${shortRepoName(since.repo)}#${since.number}…`, `已提交合并 ${shortRepoName(since.repo)}#${since.number}…`), opId);
      } else {
        // Direct / Demo mode: GitHub/demo already merged synchronously; pull authoritative snapshot and notify real success.
        await b.onLoadPrs?.();
        mergedHere.update((m) => new Set(m).add(since.id));
        b.onClearPrOpPending?.(pr.id);
        b.onToast?.(String(r.data.message ?? L(`Merged ${shortRepoName(since.repo)}#${since.number}`, `已合并 ${shortRepoName(since.repo)}#${since.number}`)));
      }
    } catch (e) {
      failed(e instanceof Error ? e.message : L("Merge failed.", "合并失败。"));
    }
  }

  return { pr, open, close, confirm, run, subject, bodyEdit, method, useDefaultMethod };
}

// The dialogs' fields: in the system sheet on iOS (`FormSheet`), in a centered card elsewhere.
// The sheet's follow iOS's grouped forms: a quiet header, inset to the text of the field under it. In dark mode it is
// brighter than `muted`, which falls under 4.5:1 on the sheet's glass; so is a hint than `faint`.
export const fieldLabel = (): TextStyle => usesFormSheet
  ? { fontSize: 13, lineHeight: 18, color: isDark() ? alpha(colors.text, 0.65) : colors.muted, paddingHorizontal: 16 }
  : { fontSize: 13, fontWeight: "600", color: colors.text };
export const fieldHint = usesFormSheet ? "placeholder:text-muted-foreground" : "placeholder:text-faint";
export const fieldBox = (): ViewStyle => ({
  borderRadius: usesFormSheet ? 20 : 10,
  borderCurve: "continuous",
  backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
  paddingHorizontal: usesFormSheet ? 16 : 12,
  paddingVertical: usesFormSheet ? 13 : 10,
});

/** The confirmation: the commit's title and description, and a warning for a PR nobody approved. */
export function PrMergeDialog(props: { bridge: PrsHubBridge; merge: PrMerge }) {
  const m = props.merge;
  const pr = () => m.pr()!;
  const ready = () => !!m.pr() && isPrReadyToMerge(pr());
  const under = () => (m.pr() ? prPending(props.bridge, pr().id) : null);
  const merging = () => under() === "merge";
  const mergeFields = () => (
    <If when={!!m.pr()}>
      <If when={!ready()}>
        <View
          testID="pr-merge-bypass-warn"
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 10,
            borderCurve: "continuous",
            backgroundColor: tints.warn,
          }}
        >
          <View style={{ marginTop: 1.5 }}><Icon name="alert-triangle" size={14} tint={colors.warn} /></View>
          <Text style={{ flex: 1, fontSize: usesFormSheet ? 14 : 12.5, lineHeight: usesFormSheet ? 20 : 18, color: colors.text }}>
            {pr().reviewStatus === "changes_requested"
              ? L("This PR currently has Request Changes. Confirm to bypass review and merge anyway.", "该 PR 当前为 Request Changes 状态，确认跳过评审直接合并。")
              : L("This PR has not been approved yet. Confirm to bypass review and merge anyway.", "该 PR 尚未通过 Approved 评审，确认跳过评审直接合并。")}
          </Text>
        </View>
      </If>
      <View style={{ gap: 6 }}>
        <Text style={fieldLabel()}>
          {L("Commit message", "提交标题")}
        </Text>
        <View style={{ ...fieldBox(), ...(usesFormSheet ? {} : { paddingVertical: 0, height: 36, justifyContent: "center" }) }}
        >
          <BaseInput
            testID="pr-merge-subject-input"
            // the sheet shows the whole title, wrapped; Return ends it, as a commit's title is one line
            multiline={usesFormSheet}
            submitBehavior={usesFormSheet ? "blurAndSubmit" : undefined}
            value={m.subject()}
            placeholder={pr().title}
            autoCorrect={false}
            class="placeholder:text-faint"
            onChange={({ value }) => m.subject.set(value)}
            style={{
              ...(usesFormSheet ? { lineHeight: 22 } : { height: 36 }),
              paddingHorizontal: 0,
              paddingVertical: 0,
              borderWidth: 0,
              backgroundColor: "transparent",
              color: colors.text,
              fontSize: usesFormSheet ? 16 : 13.5,
            }}
          />
        </View>
      </View>

      <If when={m.method() !== "rebase"}>
        <View style={{ gap: 6 }}>
          <Text style={fieldLabel()}>
            {L("Extended description", "详细说明")}
          </Text>
          <View style={fieldBox()}>
            <BaseInput
              testID="pr-merge-body-input"
              multiline
              value={(m.bodyEdit() ?? pr().body)}
              placeholder={L("Add an optional extended description…", "可选的提交详细说明…")}
              class={fieldHint}
              onChange={({ value }) => m.bodyEdit.set(value)}
              style={{
                minHeight: 112,
                // the sheet scrolls, so the text does not scroll inside it as well
                maxHeight: usesFormSheet ? undefined : 200,
                paddingHorizontal: 0,
                paddingVertical: 0,
                borderWidth: 0,
                backgroundColor: "transparent",
                color: colors.text,
                fontSize: usesFormSheet ? 16 : 13.5,
                lineHeight: usesFormSheet ? 22 : 20,
              }}
            />
          </View>
        </View>
      </If>
    </If>
  );
  // the bar names the method and its button is one short word; elsewhere the button says both
  if (usesFormSheet) return (
    <FormSheet
      testID="pr-merge-confirm"
      open={m.open()}
      onClose={() => m.close()}
      closeLabel={L("Close", "关闭")}
      closeTestID="pr-merge-cancel"
      title={!ready() ? L("Bypass review", "跳过评审合并") : m.method() === "squash" ? L("Squash and merge", "Squash 合并") : m.method() === "rebase" ? L("Rebase and merge", "Rebase 合并") : L("Merge pull request", "合并 Pull Request")}
      action={{
        testID: "pr-merge-confirm-btn",
        label: L("Merge", "合并"),
        tone: "success",
        loading: merging(),
        disabled: !m.subject().trim() || !!under(),
        onPress: () => void m.run(pr()),
      }}
    >
      {mergeFields()}
    </FormSheet>
  );
  return (
    <Dialog
      open={m.open()}
      animation="fade"
      backdropClass="bg-scrim"
      onOpenChange={({ open }) => !open && m.close()}
      style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
    >
      <View
        testID="pr-merge-confirm"
        style={{
          width: "100%",
          maxWidth: 560,
          borderRadius: 16,
          borderCurve: "continuous",
          backgroundColor: colors.popover,
          overflow: "hidden",
          boxShadow: isDark()
            ? "0 20px 56px rgba(0,0,0,0.58), 0 0 0 0.5px rgba(255,255,255,0.10)"
            : "0 18px 48px rgba(15,23,42,0.16), 0 0 0 0.5px rgba(15,23,42,0.08)",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 10, height: 48, borderBottomWidth: 0.5, borderBottomColor: colors.line }}>
          <Text role="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.text }}>
            {L("Confirm merge", "确认合并")}
          </Text>
          <CloseButton testID="pr-merge-close" label={L("Close", "关闭")} shortcut="Esc" onPress={() => m.close()} />
        </View>
        <View style={{ padding: 20, gap: 16 }}>
          {mergeFields()}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8, paddingTop: 2 }}>
            <Button variant="secondary" pill glass label={L("Cancel", "取消")} onPress={() => m.close()} />
            <Button
              testID="pr-merge-confirm-btn"
              pill
              glass
              variant={ready() ? "success" : "danger"}
              label={
                !ready()
                  ? (m.method() === "squash"
                    ? L("Bypass & squash merge", "跳过评审并 Squash 合并")
                    : m.method() === "rebase"
                      ? L("Bypass & rebase merge", "跳过评审并 Rebase 合并")
                      : L("Bypass & merge", "跳过评审并合并"))
                  : (m.method() === "squash"
                    ? L("Confirm squash and merge", "确认 Squash 合并")
                    : m.method() === "rebase"
                      ? L("Confirm rebase and merge", "确认 Rebase 合并")
                      : L("Confirm merge", "确认合并"))
              }
              loading={merging()}
              disabled={!m.subject().trim() || !!under()}
              onPress={() => void m.run(pr())}
            />
          </View>
        </View>
      </View>
    </Dialog>
  );
}
