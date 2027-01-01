/**
 * Pull Requests Decision Workspace.
 *
 * Calm, editorial, non-technical layout inspired by Noob's executive decision sheets and Nex's refined precision:
 * - Left column: serene PR list with a compact single-row segmented filter, on-demand search toggle, clean 2-line rows,
 *   and unmistakable high-contrast green `Approved` / red `Request Changes` pills (derived strictly from authoritative
 *   GitHub reviews + trusted local Noop `reviews/` ledger — never spoofable labels).
 * - Right column: generous editorial decision sheet:
 *   1. Human header (author, repo#number, clean title, authoritative verdict).
 *   2. Exception-only risk callout (Public API change or Performance regression — silent when clean).
 *   3. Private Noop internal review conclusion as clean readable prose (never boxed like a log console).
 *   4. Compact collapsible PR summary.
 *   5. One crisp inset-grouped Evidence card linking GitHub PR (with branch/diff stats tucked quietly here),
 *      linked Noop Tasks, private Markdown reports, open decision card, and quiet collapsed CI details.
 *   6. Concise "How we got here" timeline.
 *   7. Balanced single-row bottom action bar with numbered shortcuts (`1 / 2 / 3`) that never wraps.
 */
import type { InputRef, ViewStyle } from "nsh";
import { cleanup, computed, effect, keymap, List, openUrl, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import { Dialog, Input as BaseInput, Menu, Submenu } from "nsh/base";
import { layers } from "../layers";
import { glassSuccessInk, liquidGlassButton } from "../ui/glass";
import { menuBox, menuEnter, MenuPanel, menuRow, menuRowCorner, menuRowHover, MenuRow, MenuSep } from "../ui/menu";
import { L } from "../i18n";
import {
  filterPrs,
  hasPrRisk,
  isPrReadyToMerge,
  isStaleRc,
  prCounts,
  type PrActionKind,
  type PrFilter,
  type PrItem,
  type PrMergeMethod,
  type PrPrivateReport,
  type PrSnapshot,
  shortRepoName,
} from "../prs";
import {
  alpha,
  Badge,
  Button,
  colors,
  corner,
  duration,
  focusRing,
  Icon,
  IconButton,
  Indicator,
  Input,
  isDark,
  mono,
  SearchField,
  Segmented,
  Spinner,
  Switch,
  tints,
  touch,
} from "../ui";

export type PrsHubBridge = {
  prs: () => PrSnapshot;
  api: (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;
  onRefresh: (force?: boolean) => Promise<void>;
  onOpenTask: (id: string) => void;
  onOpenDocFile: (path: string) => void;
  onOpenMediaDoc: (path: string, name: string) => void;
  onOpenDecision: (id: string) => void;
  onOpenGithubSettings?: () => void;
  onToast?: (msg: string, tone?: "success" | "danger") => void;
};

/** Clean display copy: strip markdown inline backticks and leading status emojis so the UI stays refined and editorial. */
function cleanTitle(raw: string): string {
  return raw.replace(/`([^`]+)`/g, "$1").trim();
}

function cleanProse(raw: string): string {
  return raw
    .replace(/^[\s✅❌⚠️💡🟢🔴🟡]+/u, "")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function agoShort(iso: string | undefined): string {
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

function agoPhrase(iso: string | undefined): string {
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

/** High-contrast scannable pill matching the owner's workflow (green Approved / red Request Changes). */
function PrVerdictPill(props: { pr: PrItem }) {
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

/** One refined row in the inset-grouped Evidence card (Noob-style calm hierarchy). */
function EvidenceRow(props: {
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

export function PrsPage(props: { bridge: PrsHubBridge; wide: boolean; selectedId?: string | null; onSelect?: (id: string | null) => void }) {
  const b = props.bridge;
  const filter = signal<PrFilter>("all");
  const repoFilter = signal<string>("");
  const query = signal("");
  const searchOpen = signal(false);
  let searchRef: InputRef | undefined;
  const selectedId = signal<string | null>(props.selectedId ?? null);
  const descExpanded = signal(false);
  const ciExpanded = signal(false);
  const roundsExpanded = signal(false);
  const mergeMethod = signal<PrMergeMethod>("squash");
  const busyOp = signal<string | null>(null);
  const splitHover = signal<"left" | "right" | null>(null);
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

  function openPrivateReport(r: PrPrivateReport) {
    if (r.kind === "media") b.onOpenMediaDoc(r.path, r.name);
    else b.onOpenDocFile(r.path);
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

  // ---- List column (minimal, high-signal, zero redundant counts)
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

  // ---- Editorial Decision Detail pane (Noob-style calm hierarchy)
  const detailPane = (pr: () => PrItem) => {
    const conflict = () => pr().mergeable === "CONFLICTING";
    const ready = () => isPrReadyToMerge(pr());
    const staleRc = () => isStaleRc(pr());
    const hasRisk = () => hasPrRisk(pr());
    const runningOp = () => (snap().ops ?? []).find((o) => o.prId === pr().id && o.state === "running");
    const lastOp = () => (snap().ops ?? []).find((o) => o.prId === pr().id);
    // Queue feedback ("Merge queued…") belongs to one operation: once that operation settles, its own result replaces it.
    const fb = () => {
      const f = feedback();
      if (!f?.opId) return f;
      const op = (snap().ops ?? []).find((o) => o.id === f.opId);
      return op && op.state !== "running" ? null : f;
    };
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

    const mergeMethodLabel = (m: PrMergeMethod) =>
      m === "squash" ? L("Squash and merge", "Squash 合并")
        : m === "rebase" ? L("Rebase and merge", "Rebase 合并")
          : L("Create a merge commit", "Merge commit");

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
              <Button size="sm" variant="ghost" icon="back" label={L("Pull Requests", "返回列表")} onPress={() => pickPr(null)} />
              <Button size="sm" variant="ghost" icon="external-link" label="GitHub" onPress={() => void openUrl(pr().url).catch(() => {})} />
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
                  <IconButton
                    testID="pr-edit-title-btn"
                    icon="pencil"
                    size="sm"
                    label={L("Edit PR title", "修改 PR 标题")}
                    onPress={() => openEditTitle(pr())}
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
              onPress={() => b.onOpenTask(pr().activeTask!.id)}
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
                    onPress={() => openPrivateReport(r())}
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
          <If when={fb() || runningOp() || (lastOp()?.state === "error")}>
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 10,
                borderCurve: "continuous",
                backgroundColor: fb()?.tone === "danger" || lastOp()?.state === "error" ? tints.danger : fb()?.tone === "success" ? tints.up : tints.info,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <If when={!!runningOp()}><Spinner size={13} tint={colors.info} /></If>
              <Text style={{ flex: 1, fontSize: 13, color: fb()?.tone === "danger" || lastOp()?.state === "error" ? colors.danger : fb()?.tone === "success" ? colors.up : colors.text }}>
                {runningOp()?.message ?? fb()?.text ?? lastOp()?.message ?? ""}
              </Text>
            </View>
          </If>
        </Scroll>

        {/* Minimal Liquid Glass Decision Action Bar: Primary SplitButton + ··· More Menu */}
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
                  onPress={() => !(pr().isDraft || !!busyOp()) && openMergeConfirm(pr())}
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
                  onPress={() => void runAction(pr(), "followup_stale")}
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
                  onPress={() => !busyOp() && void runAction(pr(), "resolve_conflict")}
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
                      onSelect={() => void runAction(pr(), "resolve_conflict_and_merge")}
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
                  onSelect={() => openEditTitle(pr())}
                />
                <MenuRow
                  testID="pr-override-btn"
                  icon="sliders"
                  label={pr().reviewStatus === "approved" ? L("Request changes…", "改为打回…") : L("Approve…", "改为通过…")}
                  onSelect={() => openOverride(pr())}
                />
                <MenuRow
                  testID="pr-review-btn"
                  icon="refresh"
                  label={L("Re-review", "重新审查")}
                  disabled={!!busyOp()}
                  onSelect={() => void runAction(pr(), "review")}
                />
                <If when={ci().state === "failed" && !conflict()}>
                  <MenuRow
                    testID="pr-fix-ci-btn"
                    icon="alert-triangle"
                    label={L("Fix CI", "修复 CI")}
                    disabled={!!busyOp()}
                    onSelect={() => void runAction(pr(), "fix_ci")}
                  />
                </If>
                <MenuSep />
                <MenuRow
                  testID="pr-custom-btn"
                  icon="message-square"
                  label={L("Custom instructions…", "给 Agent 其他指示…")}
                  onSelect={() => { customNote.set(""); customOpen.set(true); }}
                />
              </MenuPanel>
            </Menu>
          </View>
        </View>

        {/* GitHub-style Confirm Merge Dialog */}
        <Dialog
          open={mergeConfirmOpen()}
          animation="fade"
          backdropClass="bg-scrim"
          onOpenChange={({ open }) => !open && mergeConfirmOpen.set(false)}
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
              <IconButton icon="close" size="sm" label={L("Close", "关闭")} onPress={() => mergeConfirmOpen.set(false)} />
            </View>
            <View style={{ padding: 20, gap: 16 }}>
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                  {L("Commit message", "提交标题")}
                </Text>
                <View
                  style={{
                    borderRadius: 10,
                    borderCurve: "continuous",
                    backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                    paddingHorizontal: 12,
                    height: 36,
                    justifyContent: "center",
                  }}
                >
                  <BaseInput
                    testID="pr-merge-subject-input"
                    value={mergeSubjectDraft()}
                    placeholder={pr().title}
                    autoCorrect={false}
                    class="placeholder:text-faint"
                    onChange={({ value }) => mergeSubjectDraft.set(value)}
                    style={{
                      height: 36,
                      paddingHorizontal: 0,
                      paddingVertical: 0,
                      borderWidth: 0,
                      backgroundColor: "transparent",
                      color: colors.text,
                      fontSize: 13.5,
                    }}
                  />
                </View>
              </View>

              <If when={mergeMethod() !== "rebase"}>
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                    {L("Extended description", "详细说明")}
                  </Text>
                  <View
                    style={{
                      borderRadius: 10,
                      borderCurve: "continuous",
                      backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                    }}
                  >
                    <BaseInput
                      testID="pr-merge-body-input"
                      multiline
                      value={mergeBodyDraft()}
                      placeholder={L("Add an optional extended description…", "可选的提交详细说明…")}
                      class="placeholder:text-faint"
                      onChange={({ value }) => mergeBodyDraft.set(value)}
                      style={{
                        minHeight: 112,
                        maxHeight: 200,
                        paddingHorizontal: 0,
                        paddingVertical: 0,
                        borderWidth: 0,
                        backgroundColor: "transparent",
                        color: colors.text,
                        fontSize: 13.5,
                        lineHeight: 20,
                      }}
                    />
                  </View>
                </View>
              </If>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 2 }}>
                <Button
                  testID="pr-merge-confirm-btn"
                  pill
                  variant="success"
                  label={
                    mergeMethod() === "squash"
                      ? L("Confirm squash and merge", "确认 Squash 合并")
                      : mergeMethod() === "rebase"
                        ? L("Confirm rebase and merge", "确认 Rebase 合并")
                        : L("Confirm merge", "确认合并")
                  }
                  loading={busyOp() === "merge"}
                  disabled={!mergeSubjectDraft().trim() || !!busyOp()}
                  onPress={() => void runMerge(pr(), { subject: mergeSubjectDraft(), body: mergeBodyDraft() })}
                />
                <Button variant="secondary" pill label={L("Cancel", "取消")} onPress={() => mergeConfirmOpen.set(false)} />
              </View>
            </View>
          </View>
        </Dialog>

        {/* Clean Borderless Edit PR Title Dialog */}
        <Dialog
          open={editTitleOpen()}
          animation="fade"
          backdropClass="bg-scrim"
          onOpenChange={({ open }) => !open && editTitleOpen.set(false)}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
        >
          <View
            testID="pr-edit-title-dialog"
            style={{
              width: "100%",
              maxWidth: 480,
              padding: 20,
              gap: 14,
              borderRadius: 16,
              borderCurve: "continuous",
              backgroundColor: colors.popover,
              boxShadow: isDark()
                ? "0 20px 56px rgba(0,0,0,0.58), 0 0 0 0.5px rgba(255,255,255,0.10)"
                : "0 18px 48px rgba(15,23,42,0.16), 0 0 0 0.5px rgba(15,23,42,0.08)",
            }}
          >
            <Text role="header" style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>
              {L(`Edit title · #${pr().number}`, `修改标题 · #${pr().number}`)}
            </Text>
            <View
              style={{
                borderRadius: 10,
                borderCurve: "continuous",
                backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                paddingHorizontal: 12,
                paddingVertical: 10,
              }}
            >
              <BaseInput
                testID="pr-edit-title-input"
                multiline
                value={editTitleDraft()}
                autoCorrect={false}
                class="placeholder:text-faint"
                onChange={({ value }) => editTitleDraft.set(value)}
                onSubmit={() => void submitEditTitle(pr())}
                placeholder={L("Pull request title…", "输入 PR 标题…")}
                style={{
                  minHeight: 54,
                  maxHeight: 120,
                  paddingHorizontal: 0,
                  paddingVertical: 0,
                  borderWidth: 0,
                  backgroundColor: "transparent",
                  color: colors.text,
                  fontSize: 13.5,
                  lineHeight: 20,
                }}
              />
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => editTitleOpen.set(false)} />
              <Button
                testID="pr-edit-title-save"
                pill
                variant="primary"
                label={L("Save", "保存")}
                loading={busyOp() === "title"}
                disabled={!editTitleDraft().trim() || !!busyOp()}
                onPress={() => void submitEditTitle(pr())}
              />
            </View>
          </View>
        </Dialog>

        {/* Owner Override Dialog (centered over scrim) */}
        <Dialog
          open={overrideOpen()}
          animation="fade"
          backdropClass="bg-scrim"
          onOpenChange={({ open }) => !open && overrideOpen.set(false)}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
        >
          <View style={{ width: "100%", maxWidth: 440, borderRadius: 16, borderCurve: "continuous", backgroundColor: colors.popover, borderWidth: 1, borderColor: colors.border, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 10, height: 50, borderBottomWidth: 0.5, borderBottomColor: colors.line }}>
              <Text role="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.text }}>
                {L(`Override review · #${pr().number}`, `改判评审状态 · #${pr().number}`)}
              </Text>
              <IconButton icon="close" size="sm" label={L("Close", "关闭")} onPress={() => overrideOpen.set(false)} />
            </View>
            <View style={{ padding: 20, gap: 14 }}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button
                  grow
                  pill
                  variant={overrideTarget() === "changes_requested" ? "danger" : "secondary"}
                  label={L("Request Changes", "需要修改")}
                  onPress={() => overrideTarget.set("changes_requested")}
                />
                <Button
                  grow
                  pill
                  variant={overrideTarget() === "approved" ? "success" : "secondary"}
                  label={L("Approved", "已通过")}
                  onPress={() => overrideTarget.set("approved")}
                />
              </View>
              <Input
                testID="pr-override-reason"
                value={overrideReason()}
                onChange={overrideReason.set}
                placeholder={L("Reason (e.g. perf regression, API needs simplification)…", "原因（如：性能回退、Public API 需简化）…")}
              />
              <If when={overrideTarget() === "changes_requested"}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <Text style={{ flex: 1, fontSize: 13, color: colors.muted }}>
                    {L("Also ask an agent to fix this", "同时派 Agent 按此原因跟进修改")}
                  </Text>
                  <Switch
                    checked={overrideDispatch()}
                    onChange={overrideDispatch.set}
                    label={L("Dispatch agent to fix", "同时派 Agent 跟进修改")}
                  />
                </View>
              </If>
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => overrideOpen.set(false)} />
                <Button
                  testID="pr-override-confirm"
                  pill
                  variant={overrideTarget() === "approved" ? "success" : "primary"}
                  label={L("Apply", "确认改判")}
                  onPress={() => void submitOverride(pr())}
                />
              </View>
            </View>
          </View>
        </Dialog>

        {/* Custom Instruction Dialog (centered over scrim) */}
        <Dialog
          open={customOpen()}
          animation="fade"
          backdropClass="bg-scrim"
          onOpenChange={({ open }) => !open && customOpen.set(false)}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
        >
          <View style={{ width: "100%", maxWidth: 440, borderRadius: 16, borderCurve: "continuous", backgroundColor: colors.popover, borderWidth: 1, borderColor: colors.border, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 10, height: 50, borderBottomWidth: 0.5, borderBottomColor: colors.line }}>
              <Text role="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.text }}>
                {L(`Instruct agent · ${shortRepoName(pr().repo)}#${pr().number}`, `给 Agent 下达指令 · ${shortRepoName(pr().repo)}#${pr().number}`)}
              </Text>
              <IconButton icon="close" size="sm" label={L("Close", "关闭")} onPress={() => customOpen.set(false)} />
            </View>
            <View style={{ padding: 20, gap: 14 }}>
              <Input
                testID="pr-custom-input"
                value={customNote()}
                onChange={customNote.set}
                placeholder={L("What should the agent do on this PR?", "告诉 Agent 需要对这个 PR 做什么…")}
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => customOpen.set(false)} />
                <Button
                  testID="pr-custom-submit"
                  variant="primary"
                  pill
                  disabled={!customNote().trim() || !!busyOp()}
                  label={L("Dispatch", "派发任务")}
                  onPress={() => {
                    const text = untracked(customNote).trim();
                    if (untracked(busyOp)) return;
                    customOpen.set(false);
                    if (text) void runAction(pr(), "custom", text);
                  }}
                />
              </View>
            </View>
          </View>
        </Dialog>
      </View>
    );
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

  // Desktop wide: side-by-side list + decision detail. Mobile/narrow: list OR detail.
  return (
    <View testID="prs-page" style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
      <If when={props.wide || !current()}>{listColumn()}</If>
      <If when={props.wide || !!current()}>
        <If when={!!current()} else={emptyDetail()}>
          <Each of={current() ? [current()!] : []} key={(p) => p.id}>
            {(p) => detailPane(p)}
          </Each>
        </If>
      </If>
    </View>
  );
}
