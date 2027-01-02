/**
 * Pull Requests Decision Workspace: list and detail state, project switcher, filters and PR actions.
 * The page is split across PrList, PrDetail, PrActionBar, PrDialogs, merge and PrCommon.
 */
import type { HeaderItem, InputRef, JSX, ScrollRef, ViewRef } from "nsh";
import { cleanup, computed, effect, keymap, keyboardFrame, reduceMotion, signal, Storage, Text, untracked, View } from "nsh";
import { L } from "../i18n";
import { layers } from "../layers";
import { taskConversation, type HubEvent, type TaskInfo } from "../hub";
import { ANSWER_MS, awaitingAnswer, openProposal } from "../state/discuss";
import {
  filterPrs, isPrMergeRequested, isPrReadyToMerge, isStaleRc, prCounts, shortRepoName,
  type PrActionKind, type PrFilter, type PrItem, type PrPrivateReport, type PrSnapshot,
} from "../prs";
import { colors, Icon, IconButton, Spinner, touch } from "../ui";
import {
  type PrHistory, type PrsBar, type PrsHubBridge, type PrTaskLite, PrRepoMenu,
} from "./PrCommon";
import { createPrMerge, markPrAction, tellPrOp, prActionOn, prHeld, prPending, sendPrAction, PrMergeDialog } from "./merge";
import { PrList } from "./PrList";
import { PrDetail } from "./PrDetail";

export type { PrsHubBridge, PrsBar } from "./PrCommon";

/** How much of a long description shows before "Show more". */
const DESC_PREVIEW = 320;
/** A description this little longer than the preview shows in full: a button that reveals two lines is not worth a press. */
const DESC_SLACK = 72;
/** The preview's last lines fade out over this many points instead of being cut through. */
const DESC_FADE = 72;

const LAST_REPO_KEY = "noop.prs.lastRepo";
const LAST_FILTER_KEY = "noop.prs.lastFilter";
const VALID_FILTERS = new Set<PrFilter>(["ready", "merging", "conflicts", "changes", "pending"]);
let rememberedRepo = "";
let rememberedFilter: PrFilter = "ready";
/** What was typed for each PR and not sent: kept as its page closes, or as the detail moves beside the list. */
const drafts = new Map<string, string>();

export type PrsPageProps = {
  bridge: PrsHubBridge;
  wide: boolean;
  alone?: boolean;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  /** The PR shown by itself is no longer there (merged, closed). */
  onGone?: () => void;
  /** Given, and the list or the PR has the page to itself: its actions go to the page's navigation bar (null: none any more). */
  onBar?: (bar: PrsBar | null) => void;
};

function createPrsController(props: PrsPageProps) {
  const b = props.bridge;
  const inBar = () => !props.wide && !!props.onBar;
  const localSelected = signal<string | null>(props.selectedId ?? null);
  const selectedId = () => (props.selectedId !== undefined ? props.selectedId : localSelected());
  const select = (id: string | null) => {
    localSelected.set(id);
    props.onSelect?.(id);
  };
  const filter = signal<PrFilter>(rememberedFilter);
  const savedRepo = signal<string>(rememberedRepo);
  const query = signal("");
  const searchOpen = signal(false);
  let searchRef: InputRef | undefined;
  const detailTab = signal<"overview" | "chat" | "details">("overview");
  const descExpanded = signal(false);
  const descHeight = signal(0);
  const descLong = () => descHeight() > DESC_PREVIEW + DESC_SLACK;
  const descHover = signal(false);
  let descCard: ViewRef | undefined;
  const setDescCard = (r: ViewRef | undefined) => { descCard = r; };
  const toggleDescription = () => {
    const open = !descExpanded();
    descExpanded.set(open);
    if (!open) descCard?.reveal({ vertical: "nearest", animated: false });
  };
  const detailZoomed = signal(false);
  const zoomed = () => props.wide && detailZoomed();
  const ciExpanded = signal(true);
  const roundsExpanded = signal(false);
  const busyOp = signal<string | null>(null);
  const feedback = signal<{ tone: "info" | "success" | "danger"; text: string; opId?: string } | null>(null);

  // Embedded PR Task Chat & persistent bottom composer state
  const composerText = signal("");
  const composerFocused = signal(false);
  const composerHeight = signal(66);
  const composerSending = signal(false);
  let detailScroll: ScrollRef | undefined;
  const detailAt = { offset: 0, viewport: 0, content: 0 };
  let endingUntil = 0;
  const chatToEnd = () => {
    endingUntil = Date.now() + 500;
    setTimeout(() => detailScroll?.scrollToEnd?.({ animated: !reduceMotion() }), 40);
  };
  effect(() => {
    keyboardFrame().height;
    if (untracked(detailTab) === "chat" && (Date.now() < endingUntil || detailAt.content - detailAt.offset - detailAt.viewport <= 24)) chatToEnd();
  });
  /** The box holds an agreed step: sent, it is done rather than discussed. */
  const acting = signal(false);
  const clockTick = signal(0);
  let composerInput: InputRef | undefined;
  const setComposerInput = (r: InputRef | undefined) => { composerInput = r; };
  const activeChatTaskId = signal<string | null>(null);
  const taskHistory = signal<PrHistory>({ id: "", events: [], decisions: [], loading: false });
  const localChat = signal<HubEvent[]>([]);
  let localChatSeq = 0;

  // Restore last selected repository & filter tab
  let filterPicked = false;
  effect(() => {
    void Storage.getItem(LAST_REPO_KEY).then((v) => {
      if (v && !untracked(savedRepo)) {
        rememberedRepo = v;
        savedRepo.set(v);
      }
    }).catch(() => {});
    void Storage.getItem(LAST_FILTER_KEY).then((saved) => {
      const v = saved === "stale_rc" ? "changes" : saved;
      if (!filterPicked && v && VALID_FILTERS.has(v as PrFilter)) {
        rememberedFilter = v as PrFilter;
        filter.set(v as PrFilter);
      }
    }).catch(() => {});
  });
  const pickFilter = (next: PrFilter) => {
    filterPicked = true;
    rememberedFilter = next;
    filter.set(next);
    void Storage.setItem(LAST_FILTER_KEY, next).catch(() => {});
  };

  // Dialog states
  const merge = createPrMerge(b, (text) => feedback.set(text ? { tone: "danger", text } : null), (text, opId) => {
    feedback.set({ tone: "info", text, ...(opId ? { opId } : {}) });
  });
  const mergeMethod = merge.method;
  const editTitleOpen = signal(false);
  const editTitleDraft = signal("");
  const overrideOpen = signal(false);
  const overrideTarget = signal<"approved" | "changes_requested">("changes_requested");
  const overrideReason = signal("");
  const overrideDispatch = signal(true);
  const overrideAsked = signal(false);
  let overrideAskedAt = 0;
  let overrideReasonRef: InputRef | undefined;
  const setOverrideReasonInput = (r: InputRef | undefined) => { overrideReasonRef = r; };
  const reasonMissing = () => overrideAsked() && overrideTarget() === "changes_requested" && !overrideReason().trim();

  const snap = () => b.prs();
  const reposList = computed(() => {
    const fromSettings = b.configuredRepos?.() ?? [];
    const base = fromSettings.length > 0 ? fromSettings : (snap().repos ?? []);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of base) {
      const k = r.trim().toLowerCase();
      if (k && !seen.has(k)) { seen.add(k); out.push(k); }
    }
    return out;
  });
  const activeRepo = computed(() => {
    const list = reposList();
    if (!list.length) return "";
    const pref = savedRepo();
    return pref && list.includes(pref) ? pref : list[0];
  });
  const pickRepo = (repo: string) => {
    rememberedRepo = repo;
    savedRepo.set(repo);
    void Storage.setItem(LAST_REPO_KEY, repo).catch(() => {});
    select(null);
  };

  // Lazy per-repo sync: only fetch the selected repository if not synced yet.
  const autoSyncedRepos = new Set<string>();
  effect(() => {
    const r = activeRepo();
    const s = snap();
    if (!r) {
      if (!s.updatedAt && !s.refreshing && !autoSyncedRepos.has("__init__")) {
        autoSyncedRepos.add("__init__");
        void b.onRefresh(false);
      }
      return;
    }
    const repoFresh = Boolean(s.repoUpdatedAt?.[r] || (s.updatedAt && s.items.some((x) => x.repo === r)));
    if (!repoFresh && !s.refreshing && !autoSyncedRepos.has(r)) {
      autoSyncedRepos.add(r);
      void b.onRefresh(false, r);
    }
  });

  const repoItems = computed(() => {
    const r = activeRepo();
    return r ? snap().items.filter((p) => p.repo === r) : snap().items;
  });
  const counts = computed(() => prCounts(repoItems()));
  const filtered = computed(() => filterPrs(repoItems(), { filter: filter(), query: query() }));

  const alonePr = computed<PrItem | null>(() => (props.alone && snap().items.find((p) => p.id === selectedId())) || null);
  let lastAlone: PrItem | null = null;
  const current = computed<PrItem | null>(() => {
    const id = selectedId();
    if (props.alone) return (lastAlone = alonePr() ?? lastAlone);
    if (!props.wide) return null;
    const list = filtered();
    if (id) {
      const hit = list.find((p) => p.id === id);
      if (hit) return hit;
    }
    return list[0] ?? null;
  });

  // The room beside the list is gone: the PR picked there opens as its own page.
  let beside: string | null = null;
  effect(() => {
    if (props.wide) { beside = current()?.id ?? null; return; }
    const id = beside;
    beside = null;
    if (id) untracked(() => { if (id === selectedId()) select(id); });
  });

  let shown = false;
  effect(() => {
    if (!props.alone) return;
    if (alonePr()) shown = true;
    else if (shown) { shown = false; untracked(() => props.onGone?.()); }
  });

  effect(() => {
    if (detailZoomed() && !current()) detailZoomed.set(false);
  });
  effect(() => {
    if (touch || !zoomed() || layers().length || editTitleOpen() || overrideOpen()) return;
    const unbind = keymap.bind({ escape: () => detailZoomed.set(false) }, { when: "always" });
    cleanup(unbind);
  });

  // Reset per-PR toggles, close dialogs when the PR or head changes, hydrate full discussions/CI on demand.
  let lastPrId = "";
  let lastPrTarget = "";
  effect(() => {
    const pr = current();
    const target = pr ? `${pr.id}@${pr.headSha}` : "";
    if (target !== lastPrTarget) {
      lastPrTarget = target;
      editTitleOpen.set(false);
      overrideOpen.set(false);
    }
    if (!pr) { if (!props.wide) lastPrId = ""; return; }
    if (pr.id !== lastPrId) {
      lastPrId = pr.id;
      detailTab.set("overview");
      descExpanded.set(false);
      descHeight.set(0);
      descHover.set(false);
      ciExpanded.set(true);
      roundsExpanded.set(false);
      feedback.set(null);
      composerText.set(drafts.get(pr.id) ?? "");
      acting.set(false);
      activeChatTaskId.set(null);
      localChat.set([]);
      if (!untracked(merge.open)) merge.useDefaultMethod(pr);
    }
    if (!pr.detailFetchedAt || (pr.updatedAt && pr.detailFetchedAt < pr.updatedAt)) {
      void b.onLoadDetail?.(pr.repo, pr.number);
    }
  });

  // Load full Task conversation whenever the focused task for the current PR changes
  const focusedTaskId = computed(() => {
    const pr = current();
    if (!pr) return "";
    return activeChatTaskId() || pr.activeTask?.id || pr.linkedTasks?.[0]?.id || "";
  });
  let lastLoadedTaskId = "";
  effect(() => {
    const tid = focusedTaskId();
    if (!tid) {
      lastLoadedTaskId = "";
      taskHistory.set({ id: "", events: [], decisions: [], loading: false });
      return;
    }
    if (tid === lastLoadedTaskId) return;
    lastLoadedTaskId = tid;
    taskHistory.set({ id: tid, events: [], decisions: [], loading: true });
    void b.api("GET", `/api/tasks/get?id=${encodeURIComponent(tid)}`).then((r) => {
      if (lastLoadedTaskId !== tid) return;
      if (r.ok) {
        const events = Array.isArray(r.data.events) ? (r.data.events as HubEvent[]) : [];
        const decisions = Array.isArray(r.data.decisions) ? (r.data.decisions as string[]) : [];
        taskHistory.set({ id: tid, events, decisions, loading: false, ...(r.data.id === tid ? { task: r.data as unknown as TaskInfo } : {}) });
      } else {
        taskHistory.set({ id: tid, events: [], decisions: [], loading: false });
      }
    }).catch(() => {
      if (lastLoadedTaskId === tid) taskHistory.set({ id: tid, events: [], decisions: [], loading: false });
    });
  });

  const setDraft = (id: string, text: string) => {
    if (text) drafts.set(id, text);
    else drafts.delete(id);
    if (untracked(current)?.id === id) { composerText.set(text); if (!text.trim()) acting.set(false); }
  };

  function openEditTitle(pr: PrItem) {
    editTitleDraft.set(pr.title);
    editTitleOpen.set(true);
  }
  function openOverride(pr: PrItem) {
    if (untracked(() => prHeld(b, pr.id))) return;
    overrideTarget.set(pr.reviewStatus === "approved" ? "changes_requested" : "approved");
    overrideReason.set("");
    overrideDispatch.set(pr.reviewStatus === "approved");
    overrideAsked.set(false);
    overrideOpen.set(true);
  }

  // Surface real GitHub merge / override completion & failure toasts strictly when the server confirms it
  let lastSettledAt = untracked(() => b.prOpSettled?.()?.at ?? 0);
  effect(() => {
    const s = b.prOpSettled?.();
    if (!s) return;
    tellPrOp(b);
    if (s.at <= lastSettledAt) return;
    lastSettledAt = s.at;
    if (!s.ok && current()?.id === s.prId) feedback.set({ tone: "danger", text: s.message });
  });

  const pendingKindOf = (prId: string) => prPending(b, prId);
  const isPrMerging = (prId: string) => pendingKindOf(prId) === "merge";
  const isPrOverriding = (prId: string) => pendingKindOf(prId) === "override";

  async function submitEditTitle(pr: PrItem) {
    const next = editTitleDraft().trim();
    if (!next || busyOp()) return;
    if (next === pr.title.trim()) { editTitleOpen.set(false); return; }
    busyOp.set("title");
    feedback.set(null);
    const target = `${pr.id}@${pr.headSha}`;
    const stillHere = () => { const c = untracked(current); return !!c && `${c.id}@${c.headSha}` === target; };
    try {
      const r = await b.api("POST", "/api/prs/title", { repo: pr.repo, number: pr.number, title: next });
      if (!r.ok) {
        if (stillHere()) feedback.set({ tone: "danger", text: String(r.data.error ?? L("Failed to update title.", "修改标题失败。")) });
      } else {
        const msg = r.data.queued
          ? L("Title change sent to primary…", "标题修改已发送给主机…")
          : L(`Updated title for ${shortRepoName(pr.repo)}#${pr.number}`, `已更新 ${shortRepoName(pr.repo)}#${pr.number} 标题`);
        if (stillHere()) {
          editTitleOpen.set(false);
          b.onPatchPrOptimistic?.(pr.id, { title: next });
          feedback.set({ tone: r.data.queued ? "info" : "success", text: msg, ...(r.data.queued && typeof r.data.opId === "string" ? { opId: r.data.opId } : {}) });
        }
        b.onToast?.(msg);
      }
    } finally {
      busyOp.set(null);
    }
  }

  async function runAction(pr: PrItem, action: PrActionKind, note = "") {
    if (busyOp() || untracked(() => prHeld(b, pr.id) || prActionOn(pr, action))) return;
    busyOp.set(action);
    feedback.set(null);
    try {
      const r = await sendPrAction(b, pr, action, note);
      if (r.taskId) activeChatTaskId.set(r.taskId);
      feedback.set({ tone: r.ok ? "info" : "danger", text: r.text, ...(r.queued && r.opId ? { opId: r.opId } : {}) });
      if (r.ok) b.onToast?.(r.text);
    } finally {
      busyOp.set(null);
    }
  }

  /** Says something in the PR's conversation: answered there; an order starts the work. */
  async function sendComposer(pr: PrItem) {
    const text = untracked(composerText).trim();
    if (!text || untracked(composerSending)) return;
    const act = untracked(acting);
    setDraft(pr.id, "");
    composerSending.set(true);
    feedback.set(null);
    detailTab.set("chat");

    const targetTaskId = untracked(focusedTaskId);
    const tempId = `local-pr:${++localChatSeq}`;
    const optimistic: HubEvent = {
      id: tempId,
      ts: new Date().toISOString(),
      from: "owner",
      kind: "owner",
      ref: targetTaskId || pr.id,
      thread: true,
      ...(act ? { act } : {}),
      text,
    };
    localChat.update((arr) => [...arr, optimistic]);
    chatToEnd();

    try {
      if (targetTaskId && b.onSendToTask) {
        await b.onSendToTask(targetTaskId, text, act);
        activeChatTaskId.set(targetTaskId);
      } else {
        const r = await b.api("POST", "/api/prs/action", {
          repo: pr.repo,
          number: pr.number,
          action: "custom",
          note: text,
        });
        if (!r.ok) {
          setDraft(pr.id, text);
          localChat.update((arr) => arr.filter((x) => x.id !== tempId));
          feedback.set({ tone: "danger", text: String(r.data.error ?? L("Failed to dispatch instruction.", "派发指令失败。")) });
          return;
        }
        const taskId = typeof r.data.taskId === "string" ? r.data.taskId : "";
        if (taskId) {
          activeChatTaskId.set(taskId);
          localChat.update((arr) => arr.map((x) => (x.id === tempId ? { ...x, ref: taskId } : x)));
        }
      }
    } catch (e) {
      setDraft(pr.id, text);
      if (untracked(current)?.id === pr.id) acting.set(act);
      localChat.update((arr) => arr.filter((x) => x.id !== tempId));
      feedback.set({ tone: "danger", text: e instanceof Error ? e.message : String(e) });
    } finally {
      composerSending.set(false);
    }
  }

  async function submitOverride(pr: PrItem) {
    if (untracked(() => prHeld(b, pr.id))) return;
    feedback.set(null);
    const status = untracked(overrideTarget);
    const reason = untracked(overrideReason).trim();
    if (status === "changes_requested" && !reason && !untracked(overrideAsked)) {
      overrideAsked.set(true);
      overrideAskedAt = Date.now();
      overrideReasonRef?.focus();
      return;
    }
    if (status === "changes_requested" && !reason && Date.now() - overrideAskedAt < 600) return;
    const dispatchFix = status === "changes_requested" && untracked(overrideDispatch);
    overrideOpen.set(false);
    overrideReason.set("");
    b.onMarkPrOpPending?.(pr.id, "override");
    const undoFix = dispatchFix ? markPrAction(pr, "fix_review") : null;
    try {
      const r = await b.api("POST", "/api/prs/override", { repo: pr.repo, number: pr.number, status, reason, dispatchFix });
      if (!r.ok) {
        b.onClearPrOpPending?.(pr.id);
        undoFix?.();
        const err = String(r.data.error ?? L("Update failed.", "改判失败。"));
        feedback.set({ tone: "danger", text: err });
        b.onToast?.(err, "danger");
      } else if (r.data.queued) {
        const opId = typeof r.data.opId === "string" ? r.data.opId : undefined;
        b.onMarkPrOpPending?.(pr.id, "override", opId);
        feedback.set({ tone: "info", text: L("Updating review state…", "正在更新评审状态…"), ...(opId ? { opId } : {}) });
      } else {
        await b.onLoadPrs?.();
        b.onClearPrOpPending?.(pr.id);
        const msg = String(r.data.message ?? L("Review state updated.", "评审状态已更新。"));
        feedback.set({ tone: "success", text: msg });
        b.onToast?.(msg);
      }
    } catch (e) {
      b.onClearPrOpPending?.(pr.id);
      undoFix?.();
      const err = e instanceof Error ? e.message : L("Update failed.", "改判失败。");
      feedback.set({ tone: "danger", text: err });
      b.onToast?.(err, "danger");
    }
  }

  function openPrivateReport(r: PrPrivateReport) {
    if (r.kind === "media") b.onOpenMediaDoc(r.path, r.name);
    else b.onOpenDocFile(r.path);
  }

  // Keyboard navigation & quick action shortcuts (Alt+1 / 2 / 3 / Alt+j / Alt+k / Alt+z)
  effect(() => {
    if (touch) return;
    const move = (delta: number) => {
      if (untracked(layers).length) return;
      const list = untracked(filtered);
      if (!list.length) return;
      const cur = untracked(current);
      const idx = cur ? list.findIndex((x) => x.id === cur.id) : -1;
      const next = list[Math.max(0, Math.min(list.length - 1, idx < 0 ? 0 : idx + delta))];
      if (next) select(next.id);
    };
    const act = (slot: 1 | 2 | 3, conflictMergeOnly = false) => {
      if (conflictMergeOnly !== (slot === 2 && untracked(current)?.mergeable === "CONFLICTING")) return;
      if (untracked(layers).length || untracked(editTitleOpen) || untracked(overrideOpen)) return;
      const pr = untracked(current);
      if (!pr || isPrMergeRequested(pr)) return;
      if (pr.mergeable === "CONFLICTING") {
        if (slot === 1) void runAction(pr, "resolve_conflict");
        else if (slot === 2) void runAction(pr, "resolve_conflict_and_merge");
        else if (slot === 3) openOverride(pr);
      } else if (isPrReadyToMerge(pr)) {
        if (slot === 1) merge.confirm(pr);
        else if (slot === 2) openOverride(pr);
        else if (slot === 3) void runAction(pr, "review");
      } else if (isStaleRc(pr)) {
        if (slot === 1) void runAction(pr, "followup_stale");
        else if (slot === 2) openOverride(pr);
        else if (slot === 3) detailTab.set("chat");
      } else {
        if (slot === 1) { if (!untracked(() => prActionOn(pr, "fix_review"))) void runAction(pr, "review"); }
        else if (slot === 2) openOverride(pr);
        else if (slot === 3 && !pr.isDraft) merge.confirm(pr);
      }
    };
    const unbind = keymap.bind(
      {
        "alt+j": () => move(1),
        "alt+k": () => move(-1),
        "alt+z": () => { if (!untracked(layers).length && props.wide && untracked(current)) detailZoomed.set(!untracked(detailZoomed)); },
        "alt+1": () => act(1),
        "alt+2": () => act(2),
        "alt+3": () => act(3),
      },
      { when: "always" },
    );
    // Alt+2 on a conflicting PR dispatches resolve-and-merge, so it must not fire while a text field has focus.
    const unbindConflictMerge = keymap.bind({ "alt+2": () => act(2, true) }, { when: "notEditing" });
    cleanup(unbind);
    cleanup(unbindConflictMerge);
  });

  const toggleSearch = () => {
    if (searchOpen() && !query()) {
      searchOpen.set(false);
    } else if (searchOpen()) {
      searchRef?.focus();
    } else {
      searchOpen.set(true);
      setTimeout(() => searchRef?.focus(), 20);
    }
  };
  const refreshList = () => void b.onRefresh(true, activeRepo() || undefined);
  const listButtons = () => (
    <>
      <IconButton
        testID="prs-search-toggle"
        icon="search"
        size="sm"
        selected={searchOpen() || !!query()}
        label={L("Search PRs", "搜索 PR")}
        onPress={toggleSearch}
      />
      <If
        when={!!snap().refreshing}
        else={
          <IconButton
            testID="prs-refresh"
            icon="refresh"
            size="sm"
            label={activeRepo()
              ? L(`Refresh ${shortRepoName(activeRepo())}`, `刷新 ${shortRepoName(activeRepo())}`)
              : L("Refresh PRs", "刷新 PR 列表")}
            onPress={refreshList}
          />
        }
      >
        <View testID="prs-refresh" accessibilityLabel={L("Refreshing pull requests…", "正在刷新 PR…")} style={{ width: touch ? 36 : 28, height: touch ? 36 : 28, alignItems: "center", justifyContent: "center" }}>
          <Spinner size={14} tint={colors.muted} />
        </View>
      </If>
    </>
  );
  const repoMenu = (align: "start" | "center", trigger: JSX.Element) => (
    <PrRepoMenu
      repos={reposList()}
      active={activeRepo()}
      snap={snap()}
      pickRepo={pickRepo}
      align={align}
      trigger={trigger}
    />
  );

  if (!props.alone) {
    effect(() => {
      if (!props.onBar || props.wide) return;
      untracked(() => props.onBar!({
        title: () => (
          <If when={reposList().length > 0} else={<Text style={{ fontSize: 17, fontWeight: "600", color: colors.text }}>Pull Requests</Text>}>
            {repoMenu("center", (
              <View
                role="button"
                testID="prs-repo-menu"
                accessibilityLabel={L(`Pull Requests in ${shortRepoName(activeRepo())}, switch repository`, `${shortRepoName(activeRepo())} 的 Pull Requests，切换项目`)}
                activeStyle={{ opacity: 0.6 }}
                style={{ height: 44, maxWidth: 170, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", gap: 5 }}
              >
                <Text style={{ flexShrink: 1, fontSize: 17, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>
                  {activeRepo() ? shortRepoName(activeRepo()) : L("Select repo", "选择项目")}
                </Text>
                <Icon name="chevron-down" size={14} weight={2.5} tint={colors.muted} />
              </View>
            ))}
          </If>
        ),
        items: () => [
          { key: "prs-refresh", symbol: "arrow.clockwise", label: L("Refresh PRs", "刷新 PR 列表"), disabled: !!snap().refreshing, onPress: refreshList },
          { key: "prs-search-toggle", symbol: "magnifyingglass", label: L("Search PRs", "搜索 PR"), onPress: toggleSearch },
        ],
        right: () => <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>{listButtons()}</View>,
      }));
      cleanup(() => untracked(() => props.onBar?.(null)));
    });
  }

  // ---- Conversation computed values (Chat tab)
  const chatMessages = (): HubEvent[] => {
    const pr = current();
    if (!pr) return [];
    const tid = focusedTaskId();
    const hist = taskHistory();
    const refs = new Set<string>();
    if (tid) refs.add(tid);
    for (const d of hist.id === tid ? hist.decisions : []) refs.add(d);
    if (pr.decisionId) refs.add(pr.decisionId);
    const byId = new Map<string, HubEvent>();
    const addAll = (list: HubEvent[]) => {
      for (const e of list) {
        if (!e?.id || !e.text?.trim()) continue;
        if (tid) {
          if (!e.ref || !refs.has(e.ref)) continue;
          if (/^hub/i.test(e.from) && e.kind === "system" && !e.thread) continue;
        } else {
          if (e.ref !== pr.id) continue;
        }
        byId.set(e.id, e);
      }
    };
    if (hist.id === tid) addAll(hist.events);
    addAll(b.events?.() ?? []);
    const serverTexts = new Set([...byId.values()].filter((e) => e.from === "owner").map((e) => e.text.trim()));
    for (const loc of localChat()) {
      if (loc.ref !== tid && loc.ref !== pr.id) continue;
      if (!serverTexts.has(loc.text.trim())) byId.set(loc.id, loc);
    }
    const said = [...byId.values()].sort((a, c) => (a.ts || "").localeCompare(c.ts || ""));
    return hist.id === tid && hist.task ? taskConversation(hist.task, said) : said;
  };
  const waitingFor = computed(() => { clockTick(); return awaitingAnswer(chatMessages(), Date.now()); });
  effect(() => {
    const e = waitingFor();
    if (!e) return;
    const t = setTimeout(() => clockTick.update((n) => n + 1), Math.max(0, Date.parse(e.ts) + ANSWER_MS - Date.now()) + 50);
    cleanup(() => clearTimeout(t));
  });
  const proposal = computed(() => openProposal(chatMessages())?.id);
  const chatEnd = computed(() => `${chatMessages().at(-1)?.id}:${waitingFor()?.id}:${proposal()}`);
  effect(() => {
    chatEnd();
    if (untracked(detailTab) === "chat" && (Date.now() < endingUntil || detailAt.content - detailAt.offset - detailAt.viewport <= 24)) chatToEnd();
  });
  const prTaskList = (): PrTaskLite[] => {
    const pr = current();
    if (!pr) return [];
    const seen = new Set<string>();
    const out: PrTaskLite[] = [];
    const push = (t?: { id: string; title: string; state: string; agent: string }) => {
      if (!t || !t.id || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    push(pr.activeTask);
    for (const t of pr.linkedTasks ?? []) push(t);
    const customId = activeChatTaskId();
    if (customId && !seen.has(customId)) push({ id: customId, title: `${shortRepoName(pr.repo)}#${pr.number}`, state: "active", agent: "lead" });
    return out;
  };

  // Queue feedback ("Merge queued…") belongs to one operation: once that operation settles, its own result replaces it.
  const fb = () => {
    const f = feedback();
    if (!f?.opId) return f;
    const op = (snap().ops ?? []).find((o) => o.id === f.opId);
    return op && op.state !== "running" ? null : f;
  };

  const emptyDetail = () => (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 36, gap: 10 }}>
      <Icon name="git-pr" size={28} tint={colors.faint} />
      <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>{L("Pick a Pull Request", "选择一条 Pull Request")}</Text>
      <Text style={{ fontSize: 13.5, color: colors.muted, textAlign: "center", maxWidth: 320, lineHeight: 20 }}>
        {L("Approved PRs sit at the top so you can review internal notes and merge in one click.", "已通过评审的 PR 排在最前面，点开即可浏览内部结论并一键合并。")}
      </Text>
    </View>
  );

  return {
    props, bridge: b, inBar, snap,
    filter, pickFilter,
    reposList, activeRepo, pickRepo,
    query, searchOpen, setSearchRef: (r: InputRef) => { searchRef = r; },
    repoItems, filtered, counts, current,
    selectPr: select,
    detailTab, descExpanded, descHeight, descLong, descHover, setDescHover: (v: boolean) => descHover.set(v), setDescCard, toggleDescription,
    detailZoomed, zoomed, ciExpanded, roundsExpanded,
    busyOp, feedback, fb,
    merge, mergeMethod,
    editTitleOpen, editTitleDraft, overrideOpen, overrideTarget, overrideReason, overrideDispatch, overrideAsked, reasonMissing,
    setOverrideReasonInput,
    composerText, composerFocused, composerSending, composerHeight,
    setComposerHeight: (h: number) => composerHeight.set(h),
    setComposerFocused: (v: boolean) => composerFocused.set(v),
    acting, setActing: (v: boolean) => acting.set(v),
    activeChatTaskId, taskHistory, focusedTaskId, prTaskList,
    chatMessages, waitingFor, proposal, nameOf: (from: string) => b.nameOf?.(from) ?? from,
    sendComposer,
    setComposerInput,
    focusComposer: () => { composerInput?.focus(); composerFocused.set(true); },
    setDetailScroll: (r: ScrollRef | undefined) => { detailScroll = r; detailAt.offset = 0; endingUntil = 0; },
    detailAt,
    onDetailLayout: (h: number) => { detailAt.viewport = h; },
    onDetailScroll: (y: number) => { detailAt.offset = y; },
    onDetailContent: (h: number) => { detailAt.content = h; },
    clearEnding: () => { endingUntil = 0; },
    setDraft,
    openEditTitle, openOverride, submitEditTitle, submitOverride,
    runAction, pendingKindOf, isPrMerging, isPrOverriding,
    openPrivateReport,
    toggleSearch, refreshList, listButtons, repoMenu,
    emptyDetail,
    prevNext: () => {
      const pr = current();
      const i = pr ? filtered().findIndex((x) => x.id === pr.id) : -1;
      return { index: i, count: filtered().length, step: (delta: number) => { const next = filtered()[i + delta]; if (next) select(next.id); } };
    },
    colors: { descPreview: DESC_PREVIEW, descFade: DESC_FADE },
  };
}

export type PrsController = ReturnType<typeof createPrsController>;

export function PrsPage(props: PrsPageProps) {
  const c = createPrsController(props);
  const pr = () => c.current()!;
  const zoomed = () => c.zoomed();
  return (
    <View testID="prs-page" style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
      <If when={!props.alone && !zoomed()}>
        <PrList
          bridge={c.bridge}
          wide={props.wide}
          inBar={c.inBar()}
          filter={c.filter}
          pickFilter={c.pickFilter}
          reposList={c.reposList}
          activeRepo={c.activeRepo}
          pickRepo={c.pickRepo}
          query={c.query}
          searchOpen={c.searchOpen}
          setSearchRef={c.setSearchRef}
          toggleSearch={c.toggleSearch}
          refreshList={c.refreshList}
          listButtons={c.listButtons}
          repoItems={c.repoItems}
          filtered={c.filtered}
          counts={c.counts}
          current={c.current}
          onSelect={c.selectPr}
        />
      </If>
      <If when={props.wide || props.alone}>
        <If when={!!c.current()} else={props.alone ? undefined : c.emptyDetail()}>
          <Each of={c.current() ? [c.current()!] : []} key={(p) => p.id}>
            {() => <PrDetail c={c} pr={pr} />}
          </Each>
        </If>
      </If>
      <PrMergeDialog bridge={c.bridge} merge={c.merge} />
    </View>
  );
}
