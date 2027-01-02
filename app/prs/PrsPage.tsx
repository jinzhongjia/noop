import { cleanup, computed, effect, keymap, signal, untracked, Text, View } from "nsh";
import { layers } from "../layers";
import { L } from "../i18n";
import {
  filterPrs, isPrReadyToMerge, isStaleRc, prCounts, shortRepoName, type PrActionKind, type PrFilter, type PrItem, type PrMergeMethod,
} from "../prs";
import { colors, Icon, touch } from "../ui";
import { cleanTitle, PrList, type PrsHubBridge } from "./PrList";
import { PrDetail } from "./PrDetail";

export type { PrsHubBridge } from "./PrList";

export function PrsPage(props: { bridge: PrsHubBridge; wide: boolean; selectedId?: string | null; onSelect?: (id: string | null) => void }) {
  const b = props.bridge;
  const filter = signal<PrFilter>("all");
  const repoFilter = signal<string>("");
  const query = signal("");
  const searchOpen = signal(false);
  const selectedId = signal<string | null>(props.selectedId ?? null);
  effect(() => { if (props.selectedId) selectedId.set(props.selectedId); });
  const descExpanded = signal(false);
  const ciExpanded = signal(false);
  const roundsExpanded = signal(false);
  const mergeMethod = signal<PrMergeMethod>("squash");
  const busyOp = signal<string | null>(null);
  const feedback = signal<{ tone: "info" | "success" | "danger"; text: string; opId?: string } | null>(null);

  // Dialog states
  const mergeConfirmOpen = signal(false);
  const mergeSubjectDraft = signal("");
  const mergeBodyDraft = signal("");
  /** What the open merge dialog was confirmed against: PR identity, head SHA and method. */
  const mergeTarget = signal<{ id: string; headSha: string; method: PrMergeMethod } | null>(null);
  const editTitleOpen = signal(false);
  const editTitleDraft = signal("");
  const overrideOpen = signal(false);
  const overrideTarget = signal<"approved" | "changes_requested">("changes_requested");
  const overrideReason = signal("");
  const overrideDispatch = signal(true);
  const customOpen = signal(false);
  const customNote = signal("");

  // Trigger an initial refresh when entering PRs if empty
  effect(() => {
    const snap = untracked(b.prs);
    if (!snap.updatedAt && !snap.refreshing) void b.onRefresh(false);
  });

  const snap = () => b.prs();
  const counts = computed(() => prCounts(snap().items));
  const filtered = computed(() =>
    filterPrs(snap().items, { filter: filter(), repo: repoFilter(), query: query() }),
  );
  const reposWithPrs = computed(() => {
    const set = new Set<string>();
    for (const pr of snap().items) set.add(pr.repo);
    return [...set].sort();
  });

  // A repository filter whose repository has no PR left would hide everything with nothing to select: drop it.
  effect(() => {
    const r = repoFilter();
    if (r && snap().updatedAt && !reposWithPrs().includes(r)) repoFilter.set("");
  });

  // Preserve selection by domain ID across filter/refresh; auto-select first on wide desktop
  const current = computed<PrItem | null>(() => {
    const list = filtered();
    const id = selectedId();
    if (id) {
      const hit = list.find((p) => p.id === id);
      if (hit) return hit;
    }
    return props.wide ? (list[0] ?? null) : null;
  });

  // Reset per-PR toggles and align merge method when switching PR
  let lastPrId = "";
  let lastPrTarget = "";
  effect(() => {
    const pr = current();
    // Drafts belong to the PR (and head) they were opened for: close every dialog when either changes,
    // including the selection becoming empty, so a submit can never hit a different target.
    const target = pr ? `${pr.id}@${pr.headSha}` : "";
    if (target !== lastPrTarget) {
      lastPrTarget = target;
      mergeConfirmOpen.set(false);
      mergeTarget.set(null);
      editTitleOpen.set(false);
      overrideOpen.set(false);
      customOpen.set(false);
    }
    if (!pr || pr.id === lastPrId) return;
    lastPrId = pr.id;
    descExpanded.set(false);
    ciExpanded.set(false);
    roundsExpanded.set(false);
    feedback.set(null);
    const pref = snap().defaultMergeMethod ?? "squash";
    mergeMethod.set(pr.allowedMethods.includes(pref) ? pref : pr.allowedMethods[0] ?? "squash");
  });

  const pickPr = (id: string | null) => {
    selectedId.set(id);
    props.onSelect?.(id);
  };

  function openMergeConfirm(pr: PrItem) {
    mergeSubjectDraft.set(`${cleanTitle(pr.title)} (#${pr.number})`);
    mergeBodyDraft.set(pr.body || "");
    mergeTarget.set({ id: pr.id, headSha: pr.headSha, method: untracked(mergeMethod) });
    mergeConfirmOpen.set(true);
  }

  function openEditTitle(pr: PrItem) {
    editTitleDraft.set(pr.title);
    editTitleOpen.set(true);
  }

  // ---- Actions
  async function runMerge(pr: PrItem, opts?: { subject?: string; body?: string }) {
    if (busyOp()) return;
    // The dialog confirms the PR, head and method it was opened for; anything else needs a fresh confirmation.
    const t = untracked(mergeTarget);
    if (!t || t.id !== pr.id || t.headSha !== pr.headSha || t.method !== untracked(mergeMethod)) {
      mergeConfirmOpen.set(false);
      mergeTarget.set(null);
      feedback.set({ tone: "info", text: L("The pull request changed. Review it and confirm again.", "合并请求已变化，请重新确认。") });
      return;
    }
    busyOp.set("merge");
    feedback.set(null);
    const subject = opts?.subject?.trim();
    try {
      const r = await b.api("POST", "/api/prs/merge", {
        repo: pr.repo,
        number: pr.number,
        headSha: pr.headSha,
        method: t.method,
        ...(subject ? { subject } : {}),
        ...(opts?.body !== undefined ? { body: opts.body } : {}),
      });
      if (!r.ok) {
        const err = String(r.data.error ?? L("Merge failed.", "合并失败。"));
        feedback.set({ tone: "danger", text: err });
        b.onToast?.(err, "danger");
      } else {
        mergeConfirmOpen.set(false);
        const msg = r.data.queued
          ? L(`Merge queued for ${shortRepoName(pr.repo)}#${pr.number}…`, `已提交合并 ${shortRepoName(pr.repo)}#${pr.number}…`)
          : String(r.data.message ?? L("Merged.", "已合并。"));
        feedback.set({ tone: "success", text: msg, ...(r.data.queued && typeof r.data.opId === "string" ? { opId: r.data.opId } : {}) });
        b.onToast?.(msg);
      }
    } finally {
      busyOp.set(null);
    }
  }

  async function submitEditTitle(pr: PrItem) {
    const next = editTitleDraft().trim();
    if (!next || busyOp()) return;
    if (next === pr.title.trim()) { editTitleOpen.set(false); return; }
    busyOp.set("title");
    feedback.set(null);
    // The response can arrive after the owner moved to another PR (or the head changed): it must not touch that PR's dialog or feedback.
    const target = `${pr.id}@${pr.headSha}`;
    const stillHere = () => { const c = untracked(current); return !!c && `${c.id}@${c.headSha}` === target; };
    try {
      const r = await b.api("POST", "/api/prs/title", { repo: pr.repo, number: pr.number, title: next });
      if (!r.ok) {
        if (stillHere()) feedback.set({ tone: "danger", text: String(r.data.error ?? L("Failed to update title.", "修改标题失败。")) });
      } else {
        // `queued` only means the primary has been asked; the edit is not done until it runs.
        const msg = r.data.queued
          ? L("Title change sent to primary…", "标题修改已发送给主机…")
          : String(r.data.message ?? L("Title updated.", "标题已更新。"));
        if (stillHere()) {
          editTitleOpen.set(false);
          feedback.set({ tone: r.data.queued ? "info" : "success", text: msg });
        }
        b.onToast?.(msg);
      }
    } finally {
      busyOp.set(null);
    }
  }

  async function runAction(pr: PrItem, action: PrActionKind, note = "") {
    if (busyOp()) return;
    busyOp.set(action);
    feedback.set(null);
    try {
      const r = await b.api("POST", "/api/prs/action", { repo: pr.repo, number: pr.number, action, note });
      if (!r.ok) {
        feedback.set({ tone: "danger", text: String(r.data.error ?? L("Dispatch failed.", "派发失败。")) });
      } else {
        const taskId = typeof r.data.taskId === "string" ? r.data.taskId : "";
        const msg = r.data.queued
          ? L("Dispatched to primary…", "已发送指令给主机…")
          : taskId
            ? L(`Assigned to ${taskId}`, `已派发任务 ${taskId}`)
            : String(r.data.message ?? L("Dispatched.", "已派发。"));
        feedback.set({ tone: "info", text: msg, ...(r.data.queued && typeof r.data.opId === "string" ? { opId: r.data.opId } : {}) });
        b.onToast?.(msg);
      }
    } finally {
      busyOp.set(null);
    }
  }

  async function submitOverride(pr: PrItem) {
    if (busyOp()) return;
    busyOp.set("override");
    feedback.set(null);
    const status = untracked(overrideTarget);
    const reason = untracked(overrideReason).trim();
    const dispatchFix = status === "changes_requested" && untracked(overrideDispatch);
    overrideOpen.set(false);
    try {
      const r = await b.api("POST", "/api/prs/override", { repo: pr.repo, number: pr.number, status, reason, dispatchFix });
      if (!r.ok) {
        const err = String(r.data.error ?? L("Update failed.", "改判失败。"));
        feedback.set({ tone: "danger", text: err });
        b.onToast?.(err, "danger");
      } else {
        const msg = r.data.queued
          ? L("Updating review state…", "正在更新评审状态…")
          : String(r.data.message ?? L("Review state updated.", "评审状态已更新。"));
        feedback.set({ tone: "success", text: msg, ...(r.data.queued && typeof r.data.opId === "string" ? { opId: r.data.opId } : {}) });
        b.onToast?.(msg);
      }
    } finally {
      overrideReason.set("");
      busyOp.set(null);
    }
  }

  function openOverride(pr: PrItem) {
    overrideTarget.set(pr.reviewStatus === "approved" ? "changes_requested" : "approved");
    overrideReason.set("");
    overrideDispatch.set(pr.reviewStatus === "approved");
    overrideOpen.set(true);
  }

  // Keyboard navigation & quick action shortcuts (Alt+1 / 2 / 3 / Alt+j / Alt+k)
  effect(() => {
    if (touch) return;
    const move = (delta: number) => {
      if (untracked(layers).length) return;
      const list = untracked(filtered);
      if (!list.length) return;
      const cur = untracked(current);
      const idx = cur ? list.findIndex((x) => x.id === cur.id) : -1;
      const next = list[Math.max(0, Math.min(list.length - 1, idx < 0 ? 0 : idx + delta))];
      if (next) pickPr(next.id);
    };
    // Alt+2 on a conflicting PR dispatches resolve-and-merge without a dialog, so it must not fire while a text field
    // (the PR search) has focus: that binding is registered separately under "notEditing".
    const act = (slot: 1 | 2 | 3, conflictMergeOnly = false) => {
      if (conflictMergeOnly !== (slot === 2 && untracked(current)?.mergeable === "CONFLICTING")) return;
      if (untracked(layers).length || untracked(mergeConfirmOpen) || untracked(editTitleOpen) || untracked(overrideOpen) || untracked(customOpen)) return;
      const pr = untracked(current);
      if (!pr) return;
      if (pr.mergeable === "CONFLICTING") {
        if (slot === 1) void runAction(pr, "resolve_conflict");
        else if (slot === 2) void runAction(pr, "resolve_conflict_and_merge");
        else if (slot === 3) openOverride(pr);
      } else if (isPrReadyToMerge(pr)) {
        if (slot === 1) openMergeConfirm(pr);
        else if (slot === 2) openOverride(pr);
        else if (slot === 3) void runAction(pr, "review");
      } else if (isStaleRc(pr)) {
        if (slot === 1) void runAction(pr, "followup_stale");
        else if (slot === 2) openOverride(pr);
        else if (slot === 3) customOpen.set(true);
      } else {
        if (slot === 1 && !pr.isDraft) openMergeConfirm(pr);
        else if (slot === 2) void runAction(pr, "review");
        else if (slot === 3) openOverride(pr);
      }
    };
    const unbind = keymap.bind(
      {
        "alt+j": () => move(1),
        "alt+k": () => move(-1),
        "alt+1": () => act(1),
        "alt+2": () => act(2),
        "alt+3": () => act(3),
      },
      { when: "always" },
    );
    const unbindConflictMerge = keymap.bind({ "alt+2": () => act(2, true) }, { when: "notEditing" });
    cleanup(unbind);
    cleanup(unbindConflictMerge);
  });


  // Queue feedback ("Merge queued…") belongs to one operation: once that operation settles, its own result replaces it.
  const fb = () => {
    const f = feedback();
    if (!f?.opId) return f;
    const op = (snap().ops ?? []).find((o) => o.id === f.opId);
    return op && op.state !== "running" ? null : f;
  };
  function submitCustom() {
    const pr = untracked(current);
    const text = untracked(customNote).trim();
    if (!pr || untracked(busyOp)) return;
    customOpen.set(false);
    if (text) void runAction(pr, "custom", text);
  }
  const emptyDetail = () => (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 36, gap: 10 }}>
      <Icon name="git-pr" size={28} tint={colors.faint} />
      <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>{L("Pick a Pull Request", "选择一条 Pull Request")}</Text>
      <Text style={{ fontSize: 13.5, color: colors.muted, textAlign: "center", maxWidth: 320, lineHeight: 20 }}>
        {L("Approved PRs sit at the top so you can review internal notes and merge in one click.", "已通过评审的 PR 排在最前面，点开即可浏览内部结论并一键合并。")}
      </Text>
    </View>
  );

  return (
    <View testID="prs-page" style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
      <If when={props.wide || !current()}>
        <PrList
          bridge={b}
          wide={props.wide}
          filter={filter}
          repoFilter={repoFilter}
          query={query}
          searchOpen={searchOpen}
          counts={counts}
          filtered={filtered}
          reposWithPrs={reposWithPrs}
          current={current}
          pickPr={pickPr}
        />
      </If>
      <If when={props.wide || !!current()}>
        <If when={!!current()} else={emptyDetail()}>
          <Each of={current() ? [current()!] : []} key={(p) => p.id}>
            {(p) => (
              <PrDetail
                pr={p}
                wide={props.wide}
                snap={snap}
                feedback={fb}
                busyOp={busyOp}
                descExpanded={descExpanded}
                ciExpanded={ciExpanded}
                roundsExpanded={roundsExpanded}
                mergeMethod={mergeMethod}
                onBack={() => pickPr(null)}
                onOpenTask={b.onOpenTask}
                onOpenDocFile={b.onOpenDocFile}
                onOpenMediaDoc={b.onOpenMediaDoc}
                onOpenDecision={b.onOpenDecision}
                onEditTitle={openEditTitle}
                onOpenMergeConfirm={openMergeConfirm}
                onOpenEditTitle={openEditTitle}
                onOpenOverride={openOverride}
                onOpenCustom={() => { customNote.set(""); customOpen.set(true); }}
                onCustomSubmit={submitCustom}
                runAction={runAction}
                mergeConfirmOpen={mergeConfirmOpen}
                mergeSubjectDraft={mergeSubjectDraft}
                mergeBodyDraft={mergeBodyDraft}
                editTitleOpen={editTitleOpen}
                editTitleDraft={editTitleDraft}
                overrideOpen={overrideOpen}
                overrideTarget={overrideTarget}
                overrideReason={overrideReason}
                overrideDispatch={overrideDispatch}
                customOpen={customOpen}
                customNote={customNote}
                onMerge={runMerge}
                onEditTitleSubmit={submitEditTitle}
                onOverrideSubmit={submitOverride}
                stars={b.stars}
              />
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}
