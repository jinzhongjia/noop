import { cleanup, computed, effect, Image, List, openUrl, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { InputRef, JSX, ListRef } from "nsh";
import { Input } from "nsh/base";
import { alpha, Button, colors, composerGlass, corner, focusRing, Icon, IconButton, isDark, PageHeader, radius, size, tints, Tooltip, touch } from "../ui";
import { MediaMenu } from "../ui/media-viewer";
import { L } from "../i18n";
import { activityLine, answeredIds, answerOf, choiceLabel, dayLabel, isAsk, isHub, isVideo, merge, needsLabel, rows, sentAt, taskConversation, withdrawalOf, type HubEvent, type TaskInfo } from "../hub";
import type { Hub } from "../net/hub-client";
import { attachmentName, isImage } from "../files";
import { PastedDoc, releaseKeyboard, type Docs } from "../docs/DocReader";
import { createAttachments } from "../media/Attachments";
import type { RichEnv } from "../markdown/Rich";
import { Message, IGNORE, answerText, askLine, optionText } from "../chat/Message";
import { OwnerBubble } from "../chat/OwnerBubble";
import { PlanList, SectionHead, TaskDecisions, TaskOutputs } from "./TaskHelpers";
import { confirmEndTask, clock, since, STATE_OF, AT_TASK_END, TASK_HEAD, type Folded, type TaskActs, type TaskRow } from "./task-meta";
import { displayName } from "../identity";
import { shortRepoName, type PrItem } from "../prs";

/** A task's pull requests: the open ones open in the PRs page, the others link to GitHub. */
function TaskPrs(props: { hub: Hub; ids: string[]; onOpenPr?: (prId: string) => void }) {
  const byId = () => new Map(props.hub.prs().items.map((p) => [p.id.toLowerCase(), p]));
  const live = (): PrItem[] => props.ids.map((id) => byId().get(id)).filter((p): p is PrItem => !!p);
  const rest = () => props.ids.filter((id) => !byId().has(id));
  const statusOf = (p: PrItem) => p.isDraft ? { icon: "git-pr-draft" as const, tint: colors.faint, label: L("Draft", "草稿") }
    : p.mergeable === "CONFLICTING" ? { icon: "alert-triangle" as const, tint: colors.warn, label: L("Conflict", "有冲突") }
    : p.reviewStatus === "approved" ? { icon: "check-circle" as const, tint: colors.up, label: L("Approved", "已通过") }
    : p.reviewStatus === "changes_requested" ? { icon: "x-circle" as const, tint: colors.danger, label: L("Changes requested", "需修改") }
    : p.reviewStatus === "needs_decision" ? { icon: "clock" as const, tint: colors.warn, label: L("Needs call", "待拍板") }
    : { icon: "git-pr" as const, tint: colors.muted, label: L("Open", "开放") };
  return (
    <View testID="task-prs" style={{ marginTop: 14, gap: 6 }}>
      <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.muted }}>{L("Pull requests", "关联 PR")}</Text>
      <If when={live().length}>
        <View style={{ gap: 4 }}>
          <Each of={live()} key={(p) => p.id}>
            {(p) => (
              <View
                role="button"
                testID={`task-pr-open-${shortRepoName(p().repo)}#${p().number}`}
                onPress={() => props.onOpenPr ? props.onOpenPr(p().id) : void openUrl(p().url).catch(() => {})}
                hoverStyle={{ backgroundColor: alpha(colors.text, 0.08) }}
                focusVisibleStyle={focusRing()}
                style={{ minHeight: touch ? 42 : 34, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 6, borderRadius: corner.item, borderCurve: "continuous", backgroundColor: alpha(colors.text, isDark() ? 0.05 : 0.032), cursor: "default" }}
              >
                <View testID={`msg-pr-open-${shortRepoName(p().repo)}#${p().number}`} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon name={statusOf(p()).icon} size={14} tint={statusOf(p()).tint} />
                  <Text style={{ flexShrink: 0, fontSize: 12.5, fontWeight: "600", color: colors.muted, fontVariant: ["tabular-nums"] }}>{`${shortRepoName(p().repo)}#${p().number}`}</Text>
                  <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: colors.text, numberOfLines: 1 }}>{p().title}</Text>
                  <Text style={{ flexShrink: 0, fontSize: 12, color: statusOf(p()).tint }}>{statusOf(p()).label}</Text>
                  <Icon name="chevron" size={13} tint={colors.faint} />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={rest().length}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
          <Each of={rest()} key={(id) => id}>
            {(id) => (
              <View
                role="link"
                testID={`task-pr-${id()}`}
                accessibilityLabel={L(`${id()} on GitHub`, `在 GitHub 打开 ${id()}`)}
                onPress={() => void openUrl(`https://github.com/${id().replace("#", "/pull/")}`).catch(() => {})}
                hoverStyle={{ backgroundColor: alpha(colors.text, 0.08) }}
                focusVisibleStyle={focusRing()}
                style={{ height: touch ? 36 : 26, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 9, borderRadius: corner.item, borderCurve: "continuous", backgroundColor: alpha(colors.text, isDark() ? 0.05 : 0.032), cursor: "default" }}
              >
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

export function TaskDetail(props: { hub: Hub; id: string; wide: boolean; env: RichEnv; docs: Docs; onFold?: (folded: Folded | null) => void; onActions?: (acts: TaskActs | null) => void; onTerminal?: (host: string, task: string) => void; onOpenPr?: (prId: string) => void }) {
  // a task past the status snapshot's newest few is read on its own
  const older = signal<(TaskInfo & { decisions?: string[]; events?: HubEvent[] }) | null>(null);
  const missing = signal(false);
  const t = () => {
    const s = props.hub.status();
    return [...(s?.active ?? []), ...(s?.recent ?? [])].find((x) => x.id === props.id) ?? older() ?? undefined;
  };
  // always read: the page shows the task's whole conversation, and the app only holds the newest events
  void props.hub.api("GET", `/api/tasks/get?id=${encodeURIComponent(props.id)}`).then((r) => {
    if (r.ok) older.set(r.data as TaskInfo); else missing.set(true);
  });
  // "Open terminal": only when the machine the task runs on offers a remote terminal right now
  const termHosts = signal<string[]>([]);
  void props.hub.api("GET", "/api/term/hosts").then((r) => { if (r.ok) termHosts.set(((r.data as { hosts?: string[] }).hosts ?? [])); }).catch(() => {});
  const canTerm = () => !!props.onTerminal && !!t()?.host && termHosts().includes(t()!.host!);
  const cancellable = () => ["active", "inbox", "nohost", "waiting", "parked", "blocked", "proposed"].includes(t()?.state ?? "");
  const cancelling = signal(false);
  async function cancel() {
    if (!(await confirmEndTask(props.id, false, t()?.state === "active"))) return;
    cancelling.set(true);
    try { await props.hub.api("POST", "/api/tasks/cancel", { id: props.id }); }
    catch { cancelling.set(false); }
  }
  // the owner already finished it himself (merged by hand, …): end it as done, not cancelled
  async function finish() {
    if (!(await confirmEndTask(props.id, true, t()?.state === "active"))) return;
    cancelling.set(true);
    try { await props.hub.api("POST", "/api/tasks/cancel", { id: props.id, done: true }); }
    catch { cancelling.set(false); }
  }
  // the task is its own conversation: what the owner and the team said about it, and a box to keep talking
  const saying = signal<HubEvent[]>([]);
  const talk = computed(() => {
    const refs = new Set([props.id, ...(older()?.decisions ?? []), ...(t()?.decision ? [t()!.decision!] : [])]);
    return merge(merge(older()?.events ?? [], props.hub.events()), saying()).filter((e) => !!e.ref && refs.has(e.ref) && (e.thread || e.withdrawn || !(isHub(e.from) && e.kind === "system")));
  });
  /** The live feed with this task's older messages: where its cards' answers are looked up. */
  const heard = computed(() => merge(props.hub.events(), talk()));
  /** What the task produced: the reports and files the team attached to it, newest first, each name once: a rewritten report is uploaded anew and only its newest copy lists (images stay in
   *  the conversation). The head lists them so a finished task's result is one press away, not a scroll down. */
  const outputs = computed(() => {
    const seen = new Set<string>(), out: string[] = [];
    for (const e of [...talk()].reverse()) {
      if (e.from === "owner") continue;
      for (const p of [...(e.attachments ?? [])].reverse()) if (!isImage(p) && !isVideo(p) && !seen.has(attachmentName(p))) { seen.add(attachmentName(p)); out.push(p); }
    }
    return out;
  });
  /** The questions this task put to the owner, oldest first, each with its answer (or that it still waits), and the last run's
   *  result: the head sums up what was decided and where it ended, so the owner need not read the whole conversation. */
  const decisions = computed(() => {
    const seen = new Set<string>(), all = talk(), feed = heard(), out: { ref: string; ts: string; question: string; answer: string | null; ignored: boolean }[] = [];
    for (const e of all) {
      if (!isAsk(e) || seen.has(e.ref!)) continue;
      seen.add(e.ref!);
      const a = answerOf(feed, e.ref!);
      if (a === null && withdrawalOf(feed, e.ref!)) { out.push({ ref: e.ref!, ts: e.ts, question: askLine(e.text) || e.ref!, answer: L("Withdrawn", "已撤回"), ignored: true }); continue; }
      const opt = a && a !== IGNORE ? optionText(e, a.split(/[\s,，]/)[0]) : "";
      out.push({ ref: e.ref!, ts: e.ts, question: askLine(e.text) || e.ref!, answer: a === null ? null : a === IGNORE ? L("Ignored", "忽略") : opt && opt !== choiceLabel(a) ? opt : answerText(`${e.ref} ${a}`), ignored: a === IGNORE });
    }
    return out;
  });
  const lastRun = computed(() => { const r = older()?.runs ?? t()?.runs ?? []; const x = r[r.length - 1]; return x && t()?.state !== "active" && x.summary ? x : null; });
  /** Its pull requests: what it reported, and the open ones that name it (its branch, before the first result). */
  const prIds = computed(() => [...new Set([
    ...(older()?.prs ?? []),
    ...(t()?.prs ?? []),
    ...props.hub.prs().items.filter((p) => p.linkedTasks?.some((x) => x.id === props.id)).map((p) => p.id.toLowerCase()),
  ])]);
  const conversation = computed(() => taskConversation({ ...older(), ...t(), id: props.id, title: t()?.title ?? "", agent: t()?.agent ?? "", request: older()?.request ?? t()?.request, runs: older()?.runs ?? t()?.runs }, talk()));
  const timeline = computed(() => rows(conversation()));
  const settled = computed(() => answeredIds(heard()));
  const text = signal("");
  let taskComposer: InputRef | undefined;
  let taskCaret: { start: number; end: number } | null = null;
  const note = signal("");
  const hint = signal("");
  let said = 0;
  // images pasted or dropped on the box go with the message, as in the main chat
  const files = createAttachments();
  async function say(card?: string) {
    const v = card ?? text().trim();
    const sent = card ? [] : files.list();
    if (!v && !sent.length) return;
    // reads as sent at once; only a failure brings the words back to the box, with the reason
    const id = `local:${++said}`;
    saying.update((l) => [...l, { id, ts: sentAt(untracked(conversation)), from: "owner", kind: "owner", ref: props.id, thread: true, text: v, ...(sent.length ? { attachments: sent.map((f) => f.preview) } : {}) }]);
    if (!card) {
      text.set("");
      note.set("");
      files.note.set(null);
      files.clear();
    }
    // what the owner just said is at the end of the page: go there, as the main chat does
    scrollPage(!reduceMotion());
    try {
      await props.hub.send(v, props.id, sent, true);
    } catch (e) {
      saying.update((l) => l.filter((x) => x.id !== id));
      if (card) throw e; // the card says why and keeps what the owner entered
      text.update((now) => (now.trim() ? `${v}\n${now}` : v));
      files.list.update((now) => [...sent, ...now]);
      note.set(String((e as Error)?.message ?? e));
    }
    saying.update((l) => l.filter((x) => x.id !== id));
  }
  const composerHeight = signal(0);
  const showActivity = signal(false);
  const stateLabel = () => (t()!.state === "nohost" ? L(`Waiting for ${needsLabel(t()!.needs)}`, `等 ${needsLabel(t()!.needs)}`) : STATE_OF()[t()!.state ?? ""]?.[0] ?? t()!.state ?? "");
  // Once the title has scrolled under the page's bar, the bar carries it; back at the top, the head shows it again.
  let page: ListRef | undefined;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollPage = (animated = false) => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => page?.scrollToEnd({ animated }), 40);
  };
  cleanup(() => clearTimeout(scrollTimer));
  const headPassed = signal(false);
  // Following the end, as the main chat does: the whole conversation arrives after the page opens.
  const atEnd = signal(true);
  const foldTitle = computed(() => (headPassed() && t() ? t()!.title : null));
  const foldDetail = computed(() => (headPassed() && t() ? `${props.id} · ${stateLabel()}` : ""));
  effect(() => {
    const title = foldTitle(), detail = foldDetail();
    untracked(() => props.onFold?.(title === null ? null : { title, detail, reveal: () => page?.scrollToIndex({ index: 0, animated: !reduceMotion() }) }));
  });
  cleanup(() => props.onFold?.(null));
  // Done and Cancel sit in the page's bar, with its other buttons; the state reads in the head, under the title.
  const acts = computed(() => (cancelling() ? "busy" : cancellable() ? "open" : null));
  effect(() => {
    const a = acts();
    untracked(() => props.onActions?.(a === null ? null : { busy: a === "busy", finish: () => void finish(), cancel: () => void cancel() }));
  });
  cleanup(() => props.onActions?.(null));
  const stateTint = () => (t()!.state === "failed" ? colors.danger : t()!.state === "blocked" ? colors.warn : colors.muted);
  // Like the main chat: one list aligned to its bottom, so a short conversation sits on the composer and the page
  // opens on the latest message; the head and the activity log are its first and last rows.
  const list = computed((): TaskRow[] => (t() ? [{ key: "head", head: true }, ...(timeline().length ? [{ key: "talk", section: true as const }] : []), ...timeline(), ...(t()!.steps?.length ? [{ key: "activity", activity: true as const }] : [])] : []));
  const rowCount = computed(() => list().length);
  effect(() => { rowCount(); if (untracked(atEnd)) scrollPage(false); });
  const taskRow = (row: TaskRow): JSX.Element => {
    if ("head" in row) return (
      <View style={{ paddingBottom: 10 }}>
        <PageHeader testID="task-head">
          <Text testID="task-title" style={{ userSelect: "text", fontSize: 20, fontWeight: "600", color: colors.text }}>{t()!.title}</Text>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 4 }}>
          <Text testID="task-state" style={{ flexShrink: 0, fontSize: 14, color: stateTint() }}>{stateLabel()}</Text>
          <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 14, color: colors.muted }}>
            {"· " + [displayName(t()!.agent), t()!.host, t()!.activity?.model ?? t()!.model ?? t()!.cli,
              t()!.started ? L(`Started ${clock(t()!.started!)}`, `${clock(t()!.started!)} 开始`) : "",
              t()!.state === "active" ? L(`Running for ${since(t()!.started)}`, `已运行 ${since(t()!.started)}`) : t()!.finished ? L(`Took ${since(t()!.started, t()!.finished)}`, `用时 ${since(t()!.started, t()!.finished)}`) : "",
              Number(t()!.attempt ?? 1) > 1 ? L(`Attempt ${t()!.attempt}`, `第 ${t()!.attempt} 次`) : ""].filter(Boolean).join(" · ")}
          </Text>
          </View>
        </PageHeader>
        <If when={canTerm()}>
          <View style={{ flexDirection: "row", marginTop: 10 }}>
            <Button testID="task-open-terminal" label={L(`Open terminal on ${t()!.host}`, `在 ${t()!.host} 打开终端`)} variant="secondary" size="sm" onPress={() => props.onTerminal!(t()!.host!, props.id)} />
          </View>
        </If>
        <If when={t()!.state === "active" ? activityLine(t()!.activity) : null}>
          {(a) => (
            <Text testID="task-activity" style={{ marginTop: 10, fontSize: 13.5, lineHeight: 19, color: a().quiet ? colors.warn : colors.muted }}>{a().text}</Text>
          )}
        </If>
        <If when={t()!.state === "active" && t()!.activity?.plan?.length ? t()!.activity!.plan! : null}>
          {(plan) => <PlanList items={plan()} />}
        </If>
        <If when={decisions().length ? decisions() : null}>
          {(items) => <TaskDecisions items={items()} result={lastRun()} pending={(ref) => !settled().has(ref)} />}
        </If>
        <If when={prIds().length}>
          <TaskPrs hub={props.hub} ids={prIds()} onOpenPr={props.onOpenPr} />
        </If>
        <If when={outputs().length ? outputs() : null}>
          {(paths) => <TaskOutputs hub={props.hub} paths={paths()} docs={props.docs} />}
        </If>
        <If when={t()!.state === "nohost"}>
          <View testID="task-nohost" style={{ marginTop: 16, paddingHorizontal: 14, paddingVertical: 11, borderRadius: radius.inset, backgroundColor: tints.warn }}>
            <Text style={{ fontSize: 14, lineHeight: 21, color: colors.text }}>
              {L(`No ${needsLabel(t()!.needs)} is online, and other idle machines can’t take it. It starts automatically once one comes online; cancel it if you no longer need it.`, `现在没有在线的 ${needsLabel(t()!.needs)}，其他机器闲着也接不了它。有 ${needsLabel(t()!.needs)} 上线后会自动开始；用不上的话可以取消。`)}
            </Text>
          </View>
        </If>
      </View>
    );
    if ("activity" in row) return (
      <View style={{ marginTop: 28, gap: 8 }}>
        <SectionHead testID="task-activity-toggle" label={L("Activity", "运行记录")} count={t()!.steps?.length ?? 0} open={showActivity()} onPress={() => { const open = !showActivity(); showActivity.set(open); if (open) scrollPage(!reduceMotion()); }} />
        <If when={showActivity()}>
          <View style={{ gap: 2, paddingLeft: 2 }}>
            <Each of={t()!.steps ?? []}>{(st) => (
              <View style={{ flexDirection: "row", gap: 10 }}>
                <Text style={{ flexShrink: 0, width: 92, fontSize: 12.5, lineHeight: 20, color: colors.faint, fontVariant: ["tabular-nums"] }}>{`${st().day ?? ""} ${st().time ?? ""}`.trim()}</Text>
                <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 20, color: colors.muted }}>{st().text}</Text>
              </View>
            )}</Each>
          </View>
        </If>
      </View>
    );
    if ("section" in row) return <View style={{ marginTop: 18 }}><SectionHead testID="task-talk-head" label={L("Conversation", "对话")} /></View>;
    if ("day" in row) return <Text style={{ alignSelf: "center", fontSize: 13, color: colors.faint, marginTop: 22, marginBottom: 8 }}>{dayLabel(row.day)}</Text>;
    const e = row.event;
    if (e.from === "owner") return <OwnerBubble hub={props.hub} env={props.env} docs={props.docs} event={e} />;
    return <Message hub={props.hub} env={props.env} docs={props.docs} event={e} answered={settled} events={heard} target={() => null} onCardReply={(t) => say(t)}
      onAnswer={(ref, choice) => void props.hub.send(`${ref} ${choice}`, ref, [], true).catch((err) => note.set(String((err as Error)?.message ?? err)))}
      onReply={() => hint.set(L("Write your instructions in the box below.", "在下面的输入框继续说。"))} />;
  };
  return (
    <View style={{ flex: 1 }}>
    <List
      testID="task-page"
      each={list()}
      keyExtractor={(row) => row.key}
      alignment="bottom"
      fadingEdgeLength={{ start: 16, end: 20 }}
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: AT_TASK_END }}
      estimatedItemSize={120}
      ref={(r) => { page = r; }}
      scrollEventThrottle={100}
      onScroll={(ev) => {
        const passed = ev.offset.y > TASK_HEAD;
        if (passed !== untracked(headPassed)) headPassed.set(passed);
        const end = ev.contentSize.height - ev.offset.y - ev.size.height <= AT_TASK_END;
        if (end !== untracked(atEnd)) atEnd.set(end);
      }}
      onTouchStartCapture={releaseKeyboard}
      keyboardShouldPersistTaps="handled"
      style={{ flex: 1 }}
      contentStyle={{ paddingTop: 24, paddingBottom: composerHeight() + 24 }}
      empty={() => (
        <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", paddingHorizontal: props.wide ? 32 : 16, paddingTop: 24 }}>
          <Text style={{ fontSize: 15, color: colors.muted }}>{missing() ? L(`Can’t find ${props.id}.`, `找不到 ${props.id}。`) : L("Loading…", "读取中…")}</Text>
        </View>
      )}
    >
      {(item) => (
        <View selectable style={{ width: "100%", maxWidth: size.column, alignSelf: "center", paddingHorizontal: props.wide ? 32 : 16, paddingTop: "event" in item()! ? 14 : 0 }}>
          <Each of={[item()!]} key={(r) => r.key}>{(r) => taskRow(r()!)}</Each>
        </View>
      )}
    </List>
    <If when={t()}>
      <View
        onLayout={({ bounds }) => composerHeight.set(bounds.size.height)}
        style={{ position: "absolute", bottom: 0, width: "100%", maxWidth: size.column, alignSelf: "center", gap: 6, paddingHorizontal: props.wide ? 32 : 10, paddingTop: 4, paddingBottom: 12, pointerEvents: "box-none" }}
      >
        <If when={note()}>
          <Text style={{ fontSize: 13, color: colors.danger }}>{note()}</Text>
        </If>
        <If when={hint() && !note()}>
          <Text style={{ fontSize: 13, color: colors.muted }}>{hint()}</Text>
        </If>
        <If when={files.note()}>
          <Text testID="task-attach-note" style={{ fontSize: 13, color: colors.danger }}>{files.note()}</Text>
        </If>
        <If when={files.list().length}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 4 }}>
            <Each of={files.list()} key={(a) => a.id}>
              {(a) => (
                <View testID="task-attachment" style={{ width: 56, height: 56 }}>
                  <If when={a().type === "text/markdown"} else={
                    <MediaMenu src={a().preview} name={a().name}>
                      <Image src={a().preview} accessibilityLabel={a().name} style={{ width: 56, height: 56, borderRadius: radius.inset, backgroundColor: colors.inset, objectFit: "cover" }} />
                    </MediaMenu>
                  }>
                    <PastedDoc name={a().name} size={56} />
                  </If>
                  <View
                    role="button"
                    accessibilityLabel={L(`Remove ${a().name}`, `移除 ${a().name}`)}
                    tooltip={touch ? undefined : <Tooltip label={L("Remove", "移除")} />}
                    onPress={() => files.unattach(a().id)}
                    hoverStyle={{ opacity: 0.85 }}
                    style={{ position: "absolute", top: -6, right: -6, width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: colors.text }}
                  >
                    <Icon name="close" size={10} tint={colors.background} />
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, paddingLeft: 16, paddingRight: 8, paddingVertical: 8, ...composerGlass() }}>
          <Input
            autoComplete="off"
            testID="task-composer"
            ref={(r) => (taskComposer = r)}
            onSelectionChange={({ start, end }) => (taskCaret = { start, end })}
            multiline
            value={text()}
            onChange={({ value }) => text.set(value)}
            pasteBehavior="report"
            onPaste={(e) => files.paste(e, text(), taskCaret, (v, at) => {
              text.set(v);
              taskCaret = { start: at, end: at };
              taskComposer?.setSelection(at);
            })}
            submitBehavior={touch ? "newline" : "submit"}
            onSubmit={() => void say()}
            placeholder={L(`Continue in ${props.id}…`, `在 ${props.id} 里继续说…`)}
            class="placeholder:text-faint"
            style={{ flex: 1, minHeight: 36, maxHeight: 160, paddingVertical: 8, fontSize: 15, lineHeight: 21, color: colors.text, borderWidth: 0, backgroundColor: "transparent" }}
          />
          <IconButton variant="primary" icon="arrow-up" label={L("Send", "发送")} shortcut="Enter" testID="task-send" disabled={!text().trim() && !files.list().length} onPress={() => void say()} />
        </View>
      </View>
    </If>
    </View>
  );
}
