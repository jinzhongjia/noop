import { cleanup, Clipboard, computed, effect, Image, keyboardFrame, LayoutAnimation, lifecycle, Picker, platform, reduceMotion, safeArea, Shader, signal, Storage, Text, untracked, View, type InputRef, type Signal } from "nsh";
import { Input } from "nsh/base";
import { L } from "../i18n";
import { Button, colors, composerGlass, corner, hovered, Icon, IconButton, radius, size, Spinner, tints, Tooltip, touch } from "../ui";
import { composerBeam } from "../ui/composer-beam";
import { MediaMenu, openMedia } from "../ui/media-viewer";
import { PastedDoc } from "../docs/DocReader";
import { CommandList } from "./CommandList";
import { createSentChecks, noticeGlass, SEND_STATUS_MS, type SendState } from "./Message";
import { chipText, firstLine } from "../markdown/Rich";
import type { Outgoing } from "./OwnerBubble";
import type { Hub } from "../net/hub-client";
import type { Settings, NotifyState } from "../settings/settings-store";
import { commandItems, sentAt, slashQuery, type Attachment, type CommandItem, type HubEvent } from "../hub";
import type { Channel } from "../channels";
import { createAttachments } from "../media/Attachments";
import { createDictation } from "./dictation";
import { KEYS } from "../state/prefs";

export type ComposerDeps = {
  hub: Hub;
  settings: Settings;
  notes: NotifyState;
  scope: () => string | null;
  shown: () => HubEvent[];
  target: () => string | null;
  atEnd: Signal<boolean>;
  unseen: Signal<number>;
  toEnd: (animated?: boolean) => void;
  cancelJump: () => void;
  outbox: Signal<Outgoing[]>;
  delivered: Signal<Outgoing[]>;
};

export function createComposer(deps: ComposerDeps) {
  const { hub, settings, notes } = deps;
  const outbox = deps.outbox, delivered = deps.delivered;
  const atEnd = deps.atEnd, unseen = deps.unseen;
  const scope = deps.scope, shown = deps.shown;
  const draft = signal("");
  const replyTo = signal<string | null>(null);
  /** What the reply answers, for the chip ("Kai：nsh #812 主要修的是…"); none for a decision (its id says it). */
  const replyNote = signal<string | null>(null);
  const focused = signal(false);
  const inputHeight = signal(28);
  const sentChecks = createSentChecks();
  let composer: InputRef | undefined;
  let caret: { start: number; end: number } | null = null;

  // The server can accept a message even when the POST response is lost (e.g. iOS
  // suspends the app). A streamed/replayed event is also a delivery receipt.
  effect(() => {
    const receipts = new Set(hub.events().filter((e) => e.kind === "owner").map((e) => e.client_id));
    const pending = untracked(outbox);
    const remaining = pending.filter((o) => !receipts.has(o.id));
    if (remaining.length !== pending.length) outbox.set(remaining);
  });

  // A message reads as sent at once but leaves a few seconds later, so 撤回 (or Mod+Z) can still take it back.
  const UNDO_MS = 5000;
  const holds = new Map<string, ReturnType<typeof setTimeout>>();
  cleanup(() => { for (const hold of holds.values()) clearTimeout(hold); holds.clear(); });
  /** The message the floating send status is about, sent while the reader was up in the history. Like its bubble, it reads
   *  as sent at once: the hold before delivery is ours (it keeps Undo open), so waiting for the hub would look like lag. */
  const statusId = signal<string | null>(null);
  let statusTimer: ReturnType<typeof setTimeout>;
  cleanup(() => clearTimeout(statusTimer));
  const sendStatus = computed((): SendState | null => {
    const id = statusId();
    if (!id) return null;
    return outbox().some((x) => x.id === id && x.state === "failed") ? "failed" : "sent";
  });
  effect(() => {
    const id = statusId();
    if (sendStatus()) {
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { if (untracked(statusId) === id) statusId.set(null); }, SEND_STATUS_MS);
    }
  });
  // Back at the end, the message itself is in sight.
  effect(() => { if (atEnd()) untracked(() => statusId.set(null)); });

  function send(text: string, ref: string | null, id = `local:${crypto.randomUUID()}`, files: Attachment[] = [], silent = false) {
    const ts = sentAt(untracked(shown));
    const channel = untracked(scope) ?? undefined;
    outbox.update((o) => [...o.filter((x) => x.id !== id), { id, ts, text, ref, files, state: "held", channel }]);
    // answering a card is a quiet act: the reader stays where the card is. Reading further up, the
    // reader stays too, and a status above the composer says at once that the message is in the timeline.
    if (!silent) {
      // The list follows its end in the same frame; no glide on top, which would hold the message back.
      if (untracked(atEnd)) { deps.cancelJump(); unseen.set(0); deps.toEnd(); }
      else { clearTimeout(statusTimer); statusId.set(id); }
    }
    holds.set(id, setTimeout(() => { holds.delete(id); void deliver(id); }, UNDO_MS));
  }
  function deliverHeld() {
    return [...holds].map(([id, hold]) => {
      clearTimeout(hold);
      holds.delete(id);
      return deliver(id);
    });
  }
  // Leaving the app must not strand a message that already looks sent.
  effect(() => {
    if (lifecycle() !== "active") deliverHeld();
  });
  Storage.getItem(KEYS.draft).then((v) => {
    if (!v) return;
    if (!untracked(draft)) draft.set(v);
    void Storage.removeItem(KEYS.draft);
  });
  cleanup(() => { const v = untracked(draft); if (v) void Storage.setItem(KEYS.draft, v); });
  function undo(id?: string) {
    const o = id ? outbox().find((x) => x.id === id) : [...outbox()].reverse().find((x) => x.state === "held");
    if (!o || !holds.has(o.id)) return false;
    if (untracked(statusId) === o.id) statusId.set(null);
    clearTimeout(holds.get(o.id));
    holds.delete(o.id);
    outbox.update((list) => list.filter((x) => x.id !== o.id));
    if (!/^[DLP]-[A-Z]?\d{4} \S+$/.test(o.text) || o.ref || o.files.length) {
      draft.set(o.text);
      replyNote.set(null);
      replyTo.set(o.ref);
      attachments.update((a) => [...o.files, ...a]);
      composer?.focus();
    }
    return true;
  }
  async function deliver(id: string) {
    const o = outbox().find((x) => x.id === id);
    if (!o || o.state === "sending") return;
    const { text, ref, files, channel } = o;
    if (o.state === "failed" && untracked(statusId) === id) statusId.set(null); // retried: nothing to say until it is known
    outbox.update((l) => l.map((x) => (x.id === id ? { ...x, state: "sending" } : x)));
    try {
      sentChecks.markSent(await hub.send(text, ref, files, false, id, channel));
      delivered.update((d) => [...d.slice(-50), o]); // until the hub's own event arrives
      outbox.update((o) => o.filter((x) => x.id !== id));
    } catch {
      outbox.update((o) => o.map((x) => (x.id === id ? { ...x, state: "failed" } : x)));
      // its bubble says so too, but the reader up in the history cannot see it
      if (!untracked(atEnd) && untracked(outbox).some((x) => x.id === id) && (channel ?? null) === untracked(scope)) statusId.set(id);
    }
  }

  // Commands: a draft of "/<query>" lists the built-in and saved commands; Return runs the first one.
  const slash = () => slashQuery(draft());
  const commands = () => { const q = slash(); return q == null ? [] : commandItems(settings.view(), q).slice(0, 8); };
  /** The command Return runs: Up and Down move it, a new query starts it over at the first. */
  const cmdSel = signal(0);
  effect(() => { slash(); cmdSel.set(0); });
  const pickedCommand = () => commands()[Math.min(cmdSel(), commands().length - 1)];
  effect(() => { if (slash() != null && !untracked(settings.view)) settings.load(); });
  function runCommand(c: CommandItem) {
    draft.set("");
    inputHeight.set(28);
    if (c.text) void send(c.text, null);
  }

  // Images the owner attaches: pasted, dropped on the window, or picked.
  const { list: attachments, note: attachNote, attach, unattach, attachUris, paste: pasteAttachments, clear: clearAttachments } = createAttachments();
  const dictation = createDictation({ draft, note: attachNote, composer: () => composer, caret: () => caret });
  const { canDictate, speech, stopDictation } = dictation;

  function submit() {
    if (speech() !== "off") stopDictation(true);
    if (slash() != null && commands().length && !attachments().length) return runCommand(pickedCommand()!);
    const v = draft().trim();
    const files = attachments();
    if (!v && !files.length) return;
    // A bare choice ("1", "B", "1,3", "全部") answers the decision the keyboard is on, never becomes a new task.
    const r = replyTo() ?? (!files.length && /^([1-9](\s*[,，]\s*[1-9])*|[A-Za-z]|全部|都不要)$/.test(v) ? deps.target() : null);
    draft.set("");
    replyTo.set(null);
    clearAttachments();
    attachNote.set(null);
    inputHeight.set(28);
    const id = `local:${crypto.randomUUID()}`;
    composerSent.add(id);
    send(v, r, id, files);
  }

  /** The attached images (pasted text files are not paged through as images). */
  const imageAttachments = () => attachments().filter((a) => a.type !== "text/markdown");
  const viewAttachment = (id: string) => {
    const images = imageAttachments();
    void openMedia(images.map((a) => ({ src: a.preview, name: a.name })), images.findIndex((a) => a.id === id));
  };
  // A file drag over the window: null when none, else the offered files (empty until the shell reports them).
  const dropping = signal<string[] | null>(null);
  async function pickImages() {
    try {
      const picked = await Picker.pickImages({ multiple: true, limit: 10 });
      for (const p of picked) attach(p.file, p.file.name, true);
    } catch {
      attachNote.set(L("Can’t pick images on this device", "这台设备上不能选择图片"));
    }
    composer?.focus();
  }

  /** The light circles the composer as long as something is under way: dictation, or a sent message not yet delivered. */
  const composerSent = new Set<string>();
  const sweeps = signal<number[]>([]);
  /** The shader's clock time the light has faded out by: far away while busy. */
  const sweepUntil = signal(1e6);
  let sweepId = 0;
  let sweepStart = 0;
  let sweepTimer: ReturnType<typeof setTimeout>;
  const beamDuration = 1500;
  cleanup(() => clearTimeout(sweepTimer));
  const busy = computed(() => {
    if (speech() === "on") return true;
    const here = scope() ?? null;
    return outbox().some((o) => composerSent.has(o.id) && (o.state === "held" || o.state === "sending") && (o.channel ?? null) === here);
  });
  effect(() => {
    const on = busy() && !reduceMotion();
    untracked(() => {
      const lit = sweeps().length > 0;
      if (on) {
        clearTimeout(sweepTimer);
        sweepUntil.set(1e6);
        if (!lit) { sweepStart = Date.now(); sweeps.set([++sweepId]); }
        return;
      }
      if (!lit || sweepUntil() < 1e6) return;
      for (const id of composerSent) if (!outbox().some((o) => o.id === id && (o.state === "held" || o.state === "sending"))) composerSent.delete(id);
      // Finish fading from where the light is now, and never cut short its first lap.
      const now = (Date.now() - sweepStart) / 1000;
      const until = Math.max(now + 0.18 * beamDuration / 1000, beamDuration / 1000);
      sweepUntil.set(until);
      sweepTimer = setTimeout(() => sweeps.set([]), (until - now) * 1000);
    });
  });

  const canSend = () => !!draft().trim() || attachments().length > 0;
  const compactComposer = () => !focused() && !draft() && !attachments().length && !replyTo() && speech() === "off";
  const answer = (ref: string, c: string) => {
    notes.clear(ref);
    return send(`${ref} ${c}`, null, undefined, [], true);
  };
  function changeDraft(value: string) {
    draft.set(value);
    if (untracked(speech) !== "off" && value !== dictation.dictatedText()) stopDictation(true);
  }
  function focusInput() {
    if (compactComposer() && !reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut", "opacity"));
    focused.set(true);
  }
  function blurInput() {
    if (!draft() && !attachments().length && !replyTo() && !reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut", "opacity"));
    focused.set(false);
  }
  function paste(e: { text: string; files: File[]; uris: string[] }) {
    return pasteAttachments(e, draft(), caret, (v, at) => {
      draft.set(v);
      caret = { start: at, end: at };
      composer?.setSelection(at);
    });
  }
  const setInput = (r: InputRef | undefined) => { composer = r; };
  const setCaret = (c: { start: number; end: number } | null) => { caret = c; };
  const focus = () => composer?.focus();
  const blur = () => composer?.blur();

  return {
    draft, replyTo, replyNote, focused, inputHeight, outbox, delivered, sentChecks,
    statusId, sendStatus, send, deliver, deliverHeld, undo, answer,
    slash, commands, cmdSel, pickedCommand, runCommand, submit,
    attachments, attachNote, attach, unattach, attachUris, clearAttachments, paste,
    viewAttachment, pickImages, dropping, dictation, canDictate, speech, stopDictation,
    sweeps, sweepUntil, beamDuration, busy, canSend, compactComposer,
    changeDraft, focusInput, blurInput, setInput, setCaret, focus, blur,
  };
}
export type Composer = ReturnType<typeof createComposer>;

export function ComposerView(props: {
  c: Composer;
  hub: Hub;
  wide: () => boolean;
  scope: () => string | null;
  scoped: () => Channel | undefined;
  shown: () => HubEvent[];
  onChannel: () => boolean;
  onConnection: () => void;
  onManage: () => void;
  onHeight: (height: number) => void;
}) {
  const c = props.c;
  return (
          <View
            onLayout={({ bounds }) => props.onHeight(bounds.size.height)}
            style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: props.wide() ? 32 : 10, paddingTop: 4, paddingBottom: keyboardFrame().height > 0 ? 8 : Math.max(12, safeArea().bottom + 8), pointerEvents: "box-none" }}
          >
            <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", gap: 8, pointerEvents: "box-none" }}>
              <If when={props.hub.conn() === "blocked"}>
                <View style={{ gap: 6, paddingHorizontal: 14, paddingVertical: 10, ...noticeGlass(radius.inset) }}>
                  <Text style={{ fontSize: 14, color: colors.danger }}>
                    {L(`This device's public IP ${props.hub.blockedIp()} isn't on the Worker's allow-list (HUB_ALLOW_IPS). Add it with \`wrangler secret put HUB_ALLOW_IPS\` on the machine that deploys the Worker, then redeploy; Noop reconnects by itself.`,
                      `这台设备的出口 IP ${props.hub.blockedIp()} 不在允许名单（HUB_ALLOW_IPS）里。在部署 Worker 的机器上运行 \`wrangler secret put HUB_ALLOW_IPS\` 把它加进去并重新部署；Noop 会自动重连。`)}
                  </Text>
                  <View style={{ flexDirection: "row" }}>
                    <Button label={L("Copy IP", "复制 IP")} onPress={() => void Clipboard.writeText(props.hub.blockedIp())} />
                  </View>
                </View>
              </If>
              <If when={props.hub.conn() === "offline" || props.hub.conn() === "unauthorized"}>
                {/* A floating pill of glass, like 回到底部 and 已发送 above it, so the notices over the timeline read as one set. */}
                <View
                  testID="connection-notice"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    alignSelf: "center",
                    maxWidth: "100%",
                    gap: 8,
                    minHeight: 38,
                    paddingLeft: 16,
                    paddingRight: props.hub.conn() === "unauthorized" ? 4 : 16,
                    paddingVertical: 4,
                    ...noticeGlass(19),
                  }}
                >
                  <If when={props.hub.conn() === "offline"}><Spinner size={12} tint={colors.warn} /></If>
                  <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: "500", color: props.hub.conn() === "unauthorized" ? colors.danger : colors.warn }}>
                    {props.hub.conn() === "unauthorized" ? L("Your session expired. Please sign in again.", "登录已过期，请重新登录。") : L("Lost connection to Noop. Reconnecting…", "与 Noop 的连接断开了，正在自动重连…")}
                  </Text>
                  <If when={props.hub.conn() === "unauthorized"}>
                    <Button size="sm" label={L("Sign in again", "重新登录")} variant="danger" onPress={props.onConnection} />
                  </If>
                </View>
              </If>
              <If when={c.slash() != null}>
                <CommandList
                  items={c.commands()}
                  selected={c.commands().indexOf(c.pickedCommand()!)}
                  touch={touch}
                  onHover={(i) => c.cmdSel.set(i)}
                  onMove={(d) => { const n = c.commands().length; if (n) c.cmdSel.set((untracked(c.cmdSel) + d + n) % n); }}
                  onRun={(cmd) => c.runCommand(cmd)}
                  onClose={() => c.draft.set("")}
                  onManage={() => { c.draft.set(""); props.onManage(); }}
                />
              </If>
              <View
                style={{
                  flexDirection: "column",
                  alignItems: "stretch",
                  overflow: "hidden",
                  gap: 6,
                  paddingTop: c.compactComposer() ? 4 : 12,
                  paddingBottom: c.compactComposer() ? 4 : (touch ? 44 : 36) + 14,
                  paddingLeft: 18,
                  paddingRight: 8,
                  ...composerGlass(c.focused()),
                  // The compact outline and its round controls share a center: radius + 4pt inset.
                  ...(c.compactComposer() ? { borderRadius: corner.composerCompact } : {}),
                  ...(c.dropping() && props.onChannel() ? { borderColor: colors.accent, borderStyle: "dashed" as const } : {}),
                }}
              >
                <Each of={c.sweeps()}>
                  {() => (
                    <Shader
                      testID="composer-sweep"
                      source={composerBeam}
                      uniforms={{ radius: c.compactComposer() ? corner.composerCompact : corner.composer, tint: colors.info, duration: c.beamDuration / 1000, until: c.sweepUntil() }}
                      style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none" }}
                    />
                  )}
                </Each>
                <If when={c.replyTo()}>
                  {(ref) => (
                    <View testID="reply-chip" style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", maxWidth: "100%", height: 30, paddingLeft: 10, paddingRight: 4, borderRadius: 8, backgroundColor: tints.accent }}>
                      <Text style={{ ...chipText, flexShrink: 1, numberOfLines: 1, fontSize: 14, fontWeight: "500", color: colors.accent }}>{firstLine(c.replyNote() ?? props.shown().findLast((e) => e.ref === ref())?.text ?? ref()).replace(/\s+/g, " ").trim()}</Text>
                      <View
                        onPress={() => c.replyTo.set(null)}
                        role="button"
                        accessibilityLabel={L("Cancel reply", "取消回复")}
                        tooltip={<Tooltip label={L("Cancel reply", "取消回复")} shortcut="Esc" />}
                        hoverStyle={hovered()}
                        style={{ width: 24, height: 24, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
                      >
                        <Icon name="close" size={13} tint={colors.accent} />
                      </View>
                    </View>
                  )}
                </If>
                <If when={c.attachments().length}>
                  <>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
                      <Each of={c.attachments()} key={(a) => a.id}>
                        {(a) => (
                          <View testID="attachment" style={{ width: 64, height: 64 }}>
                            <If when={a().type === "text/markdown"} else={
                              <MediaMenu src={a().preview} name={a().name} onZoom={() => c.viewAttachment(a().id)}>
                                <View
                                  role="button"
                                  accessibilityLabel={L(`View ${a().name}`, `查看 ${a().name}`)}
                                  onPress={() => c.viewAttachment(a().id)}
                                  style={{ width: 64, height: 64, cursor: "pointer" }}
                                >
                                  <Image
                                    src={a().preview}
                                    style={{ width: 64, height: 64, borderRadius: radius.inset, backgroundColor: colors.inset, objectFit: "cover" }}
                                  />
                                </View>
                              </MediaMenu>
                            }>
                              <PastedDoc name={a().name} size={64} />
                            </If>
                            <View
                              testID="remove-attachment"
                              role="button"
                              accessibilityLabel={L(`Remove ${a().name}`, `移除 ${a().name}`)}
                              tooltip={touch ? undefined : <Tooltip label={L("Remove", "移除")} />}
                              onPress={() => c.unattach(a().id)}
                              hoverStyle={{ opacity: 0.85 }}
                              style={{
                                position: "absolute", top: -6, right: -6, width: 22, height: 22, borderRadius: 11,
                                alignItems: "center", justifyContent: "center",
                                backgroundColor: colors.text,
                              }}
                            >
                              <Icon name="close" size={10} tint={colors.background} />
                            </View>
                          </View>
                        )}
                      </Each>
                    </View>
                  </>
                </If>
                <If when={c.attachNote()}>
                  {(note) => <Text testID="attach-note" style={{ fontSize: 13, color: colors.danger }}>{note()}</Text>}
                </If>
                <Input
                  autoComplete="off"
                  testID="composer"
                  ref={(r) => c.setInput(r)}
                  multiline
                  submitBehavior={touch ? "newline" : "submit"}
                  onSubmit={() => c.submit()}
                  value={c.draft()}
                  onChange={({ value }) => c.changeDraft(value)}
                  onSelectionChange={({ start, end }) => c.setCaret({ start, end })}
                  pasteBehavior="report"
                  onPaste={(e) => c.paste(e)}
                  onFocus={() => c.focusInput()}
                  onBlur={() => c.blurInput()}
                  // the text's height, plus the 2 + 2 of padding below, or the last line scrolls under the bottom edge
                  onContentSizeChange={({ size: s }) => c.inputHeight.set(Math.min(220, Math.max(28, s.height + 4)))}
                  placeholder={c.replyTo() ? L(`Reply to ${c.replyTo()}…`, `回复 ${c.replyTo()}…`) : props.scope() ? L(`Message #${props.scoped()?.name ?? props.scope()}`, `在 #${props.scoped()?.name ?? props.scope()} 里讨论…`) : props.wide() ? L("Tell the team what to do, e.g. review the open pull requests", "给团队下指令，例如：审查一遍待处理的 PR") : L("Tell the team what to do…", "给团队下指令…")}
                  class={platform.os === "ios" ? "placeholder:text-muted-foreground" : "placeholder:text-faint"}
                  style={{
                    height: c.compactComposer() ? (touch ? 44 : 36) : c.inputHeight(),
                    marginLeft: c.compactComposer() ? (touch ? 44 : 36) - 2 : 0,
                    marginRight: c.compactComposer() && c.canDictate() ? (touch ? 44 : 36) + 8 : 0,
                    // desktops: a size under the messages', so the field reads as a field, not as another message
                    // (its line 22 pt, padded to the same 36 pt pill, so the text stays centred on the round buttons)
                    minWidth: 0, fontSize: touch ? size.text : 15, lineHeight: touch ? 24 : 22, color: colors.text,
                    // Windows, compact: the line sits 1.5 pt above the pill's middle, where its font's ink centres on the
                    // round buttons' (measured); other desktops keep an even inset
                    ...(c.compactComposer() && !touch
                      ? (platform.os === "windows" ? { paddingTop: 5.5, paddingBottom: 8.5 } : { paddingVertical: 7 })
                      : { paddingVertical: c.compactComposer() ? 10 : 2 }),
                  }}
                />
                {/* Keep the toolbar and its buttons in one place in the tree as the field expands. */}
                <View style={{ position: "absolute", left: c.compactComposer() ? 12 : 18, right: c.compactComposer() ? 4 : 8, bottom: c.compactComposer() ? 4 : 8, flexDirection: "row", alignItems: "center", gap: 8, pointerEvents: "box-none" }}>
                  <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, pointerEvents: "box-none" }}>
                    <View
                      testID="attach"
                      role="button"
                      accessibilityLabel={L("Add image", "添加图片")}
                      tooltip={touch ? undefined : <Tooltip label={L("Add image (or paste or drop)", "添加图片（也可粘贴或拖入）")} />}
                      onPress={() => void c.pickImages()}
                      hoverStyle={hovered()}
                      style={{ width: touch ? 44 : 36, height: touch ? 44 : 36, marginLeft: -8, borderRadius: touch ? 22 : 18, alignItems: "center", justifyContent: "center" }}
                    >
                      <Icon name="plus" size={touch ? 22 : 18} tint={colors.text} />
                    </View>
                    <If when={c.speech() !== "off"}>
                      <Text testID="dictating" style={{ fontSize: 13, color: colors.accent, numberOfLines: 1 }}>
                        {c.speech() === "on" ? L("Listening…", "正在听…") : L("Recognizing…", "正在识别…")}
                      </Text>
                    </If>
                  </View>
                  <If when={c.canDictate()}>
                    {/* a large round target beside send, unfilled so it does not compete with send; while listening it becomes a red stop in the same place */}
                    <View
                      testID="dictate"
                      role="button"
                      accessibilityLabel={c.speech() === "off" ? L("Voice input", "语音输入") : L("Stop voice input", "停止语音输入")}
                      accessibilityState={{ selected: c.speech() !== "off" }}
                      tooltip={touch ? undefined : <Tooltip label={c.speech() === "off" ? L("Voice input", "语音输入") : L("Stop voice input", "停止语音输入")} />}
                      onPress={c.dictation.toggleDictation}
                      hoverStyle={c.speech() === "off" ? hovered() : { opacity: 0.9 }}
                      style={{
                        width: touch ? 44 : 36,
                        height: touch ? 44 : 36,
                        borderRadius: touch ? 22 : 18,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: c.speech() === "off" ? undefined : tints.danger,
                        transitionProperty: "background-color",
                        transitionDuration: 120,
                      }}
                    >
                      <Icon name={c.speech() === "off" ? "mic" : "stop"} size={c.speech() === "off" ? (touch ? 22 : 19) : (touch ? 18 : 16)} tint={c.speech() === "off" ? colors.text : colors.danger} />
                    </View>
                  </If>
                  <If when={!c.compactComposer()}>
                    <IconButton variant="primary" icon="arrow-up" label={L("Send", "发送")} shortcut="Enter" testID="send" disabled={!c.canSend()} onPress={c.submit} />
                  </If>
                </View>
              </View>
            </View>
          </View>
  );
}
