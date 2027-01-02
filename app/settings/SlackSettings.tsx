import { cleanup, openUrl, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button, colors, Icon, IconButton, Indicator, type IndicatorStatus, SettingsItem, Switch } from "../ui";
import { L } from "../i18n";
import { patches, slackChannels, slackCreateUrl, slackSignature, type SlackCheck, type SlackCheckItem, type SlackView } from "../hub";
import type { Hub } from "../net/hub-client";
import { Field, FormDialog } from "../ui/form-dialog";

import { saveDraft, type Settings } from "./settings-store";
import { DraftActions, Dropdown, SetRow, WatchAgentRow } from "./Controls";
import { SLACK_KEYS, SecretEditor, SetSecretMark } from "./SecretsSettings";

const MONO = "monospace";

/** `saved`: both tokens are already in Settings, so "setup" only means the primary has not read them yet. */
export const SLACK_STATE = (v: SlackView | undefined, saved = false): { status: IndicatorStatus; label: string } => {
  switch (v?.state === "setup" && saved ? "connecting" : v?.state) {
    case "connected": return { status: "online", label: L("Connected", "已连接") };
    case "connecting": return { status: "waiting", label: L("Connecting…", "连接中…") };
    case "setup": return { status: "waiting", label: L("Waiting for the two tokens", "等待填写两个令牌") };
    case "error": return { status: "error", label: L("Can’t connect", "连接失败") };
    default: return { status: "idle", label: L("Off", "未开启") };
  }
};
/** What a failed connection means, in words the owner can act on. */
export const slackError = (code?: string) =>
  code === "token_rejected" ? L("Slack rejected a token. Paste a new one below.", "Slack 拒绝了令牌，请在下方重新粘贴。")
  : code === "token_type" ? L("A token is in the wrong place: the App token starts with xapp-, the User token with xoxp-.", "令牌填反了：App 令牌以 xapp- 开头，用户令牌以 xoxp- 开头。")
  : code === "missing_scope" ? L("The app is missing a permission. Create it again from step 1.", "App 缺少权限，请按第 1 步重新创建。")
  : code ?? "";
export const slackShort = (v: SlackView | undefined) => v ? SLACK_STATE(v).label : undefined;
export const SLACK_LIMITS = [0, 5, 10, 20];
export const slackLimitLabel = (n: number) => n === 0 ? L("Never, ask me", "不代答，全部问我") : L(`${n} replies`, `${n} 条`);

/** The channels Noop may answer in: DMs first (always), one row per channel with Remove, then Add. Each change saves. */
export function SlackChannelRows(props: { channels: string[]; names?: Record<string, string>; save: (list: string[]) => Promise<boolean> }) {
  const adding = signal(false), entry = signal(""), note = signal(""), busy = signal(false);
  const parsed = () => slackChannels(entry());
  const openAdd = () => { entry.set(""); note.set(""); adding.set(true); };
  const add = async () => {
    if (busy()) return;
    const ids = parsed();
    if (!ids.length) return note.set(L("Paste a channel link or ID (it starts with C, e.g. C0123ABCD)", "请粘贴频道链接或 ID（以 C 开头，如 C0123ABCD）"));
    const fresh = ids.filter((c) => !props.channels.includes(c));
    if (!fresh.length) return note.set(L("Already on the list", "已经在列表里"));
    busy.set(true);
    if (await props.save([...props.channels, ...fresh])) adding.set(false);
    else note.set(L("Not saved. Try again.", "没有保存成功，请重试。"));
    busy.set(false);
  };
  return (
    <>
      <SettingsItem first testID="slack-channel-dm" style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("Direct messages", "私信")}</Text>
          <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{L("Always allowed", "始终允许")}</Text>
        </View>
      </SettingsItem>
      <Each of={props.channels} key={(c) => c}>
        {(c) => (
          <SettingsItem testID={`slack-channel-${c()}`} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <If when={props.names?.[c()]} else={
              <Text testID={`slack-channel-name-${c()}`} style={{ flex: 1, minWidth: 0, fontFamily: MONO, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{`#${c()}`}</Text>
            }>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text testID={`slack-channel-name-${c()}`} style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{`#${props.names![c()]}`}</Text>
                <Text style={{ fontFamily: MONO, fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{c()}</Text>
              </View>
            </If>
            <IconButton testID={`slack-channel-remove-${c()}`} icon="close" label={L(`Remove #${props.names?.[c()] ?? c()}`, `移除 #${props.names?.[c()] ?? c()}`)} size="sm" onPress={() => void props.save(props.channels.filter((x) => x !== c()))} />
          </SettingsItem>
        )}
      </Each>
      <SetRow label={L("Add channel", "添加频道")} tone="accent" leading={<Icon name="plus" size={16} tint={colors.info} />} onPress={openAdd} testID="slack-channel-add" />
      <FormDialog
        testID="slack-channel-editor"
        open={adding()}
        onClose={() => adding.set(false)}
        title={L("Add channel", "添加频道")}
        subtitle={L("In Slack: channel name → Copy link, or the ID at the bottom of the channel details", "在 Slack 里：点频道名 → 复制链接，或频道详情底部的 ID")}
        footer={
          <>
            <View style={{ flex: 1 }} />
            <Button label={L("Cancel", "取消")} variant="ghost" onPress={() => adding.set(false)} testID="slack-channel-cancel" />
            <Button label={L("Add", "添加")} variant="primary" disabled={!entry().trim() || busy()} onPress={() => void add()} testID="slack-channel-confirm" />
          </>
        }
      >
        <Field
          label={L("Channel link or ID", "频道链接或 ID")}
          value={entry()}
          onChange={(v) => { entry.set(v); note.set(""); }}
          placeholder="https://acme.slack.com/archives/C0123ABCD"
          testID="slack-channel-entry"
          autoFocus
          hint={parsed().length > 1 ? L(`Adds ${parsed().length} channels`, `将添加 ${parsed().length} 个频道`) : L("Several at once: separate with commas", "一次添加多个：用逗号分隔")}
          onSubmit={() => void add()}
        />
        <If when={note()}>
          <Text testID="slack-channel-note" style={{ fontSize: 13, color: colors.danger }}>{note()}</Text>
        </If>
      </FormDialog>
    </>
  );
}

/** A Check line's title and what it found, in the owner's words. */
export function slackCheckLine(it: SlackCheckItem, names?: Record<string, string>): { title: string; mono: boolean; text: string } {
  const [kind, arg = ""] = it.id.split(/:(.*)/s);
  if (kind === "scope") return { title: arg, mono: true, text: it.status === "ok" ? L("Granted", "已授予")
    : L("Missing: add it under OAuth & Permissions → User Token Scopes, then Reinstall to Workspace", "缺少：在 OAuth & Permissions → User Token Scopes 添加，再点 Reinstall to Workspace") };
  if (kind === "channel") return { title: `#${it.detail ?? names?.[arg] ?? arg}`, mono: !(it.detail ?? names?.[arg]), text:
    it.status === "ok" ? L("Readable, and you are in it", "可读取，你在频道里")
    : it.code === "not_in_channel" ? L("You are not in this channel: Noop only sees conversations you are in", "你不在这个频道里：Noop 只能看到你所在的对话")
    : it.code === "channel_not_found" ? L("Not found, or a private channel you are not in", "找不到频道，或是你不在其中的私有频道")
    : it.code === "missing_scope" ? L("Needs channels:read and groups:read to be read", "需要 channels:read 和 groups:read 才能读取")
    : slackError(it.code) };
  const app = kind === "app_token";
  return { title: app ? L("App token", "App 令牌") : L("User token", "用户令牌"), mono: false, text:
    it.status === "ok" ? (it.detail ?? L("Works", "可用"))
    : it.code === "missing" ? L(`Not set: paste it in step ${app ? 2 : 3} below`, `未设置：在下方第 ${app ? 2 : 3} 步粘贴`)
    : slackError(it.code) };
}

/** Settings → Slack → Check: the primary asks Slack whether both tokens work, every permission the app needs is
 *  granted, and each allowed channel can be read. The result folds to one line; it opens by itself on a problem. */
export function SlackCheckRows(props: { hub: Hub; view: () => SlackView; reload: () => void }) {
  const checking = signal(false), note = signal(""), local = signal<SlackCheck | undefined>(undefined);
  const open = signal<boolean | undefined>(undefined);
  let alive = true, runSeq = 0;
  cleanup(() => { alive = false; runSeq++; });
  const result = () => { const a = local(), b = props.view().check; return a && (!b || a.at >= b.at) ? a : b; };
  const bad = () => (result()?.items ?? []).filter((i) => i.status !== "ok");
  const expanded = () => open() ?? bad().length > 0;
  const run = async () => {
    const mine = ++runSeq;
    checking.set(true); note.set(""); open.set(undefined);
    const before = props.view().check?.at ?? "";
    const r = await props.hub.api("POST", "/api/slack/check");
    if (!alive || mine !== runSeq) return;
    if (!r.ok) {
      checking.set(false);
      note.set(r.status === 404 ? L("The server runs an older Noop: redeploy the Worker to check", "服务端的 Noop 版本较旧：重新部署 Worker 后才能检查")
        : L(`Could not start the check (${r.status || "offline"})`, `无法开始检查（${r.status || "离线"}）`));
      return;
    }
    if (r.data.check) { local.set(r.data.check as SlackCheck); checking.set(false); return; }
    // through the cloud: the primary checks and pushes the result with the settings; read them again until it is there
    for (let i = 0; i < 20 && (props.view().check?.at ?? "") <= before; i++) {
      await new Promise((ok) => setTimeout(ok, 1500));
      if (!alive || mine !== runSeq) return;
      props.reload();
    }
    if (!alive || mine !== runSeq) return;
    checking.set(false);
    if ((props.view().check?.at ?? "") <= before) note.set(L("The primary machine did not answer. Is it online?", "主控机没有回应，它在线吗？"));
  };
  const time = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <>
      <SettingsItem testID="slack-check" style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("Check permissions", "检查权限")}</Text>
          <Text testID="slack-check-note" style={{ fontSize: 12.5, color: note() ? colors.danger : colors.faint, numberOfLines: 2 }}>
            {note() || L("Asks Slack whether the tokens, permissions and channels work", "向 Slack 确认令牌、权限和频道是否正常")}
          </Text>
        </View>
        <Button label={checking() ? L("Checking…", "检查中…") : L("Check", "检查")} size="sm" variant="secondary" disabled={checking()} onPress={() => void run()} testID="slack-check-run" />
      </SettingsItem>
      <If when={result()}>
        {(c) => (
          <>
            <SettingsItem testID="slack-check-summary" onPress={() => open.set(!expanded())} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Indicator status={bad().some((i) => i.status === "fail") ? "error" : bad().length ? "waiting" : "online"} />
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text testID="slack-check-result" style={{ fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>
                  {bad().length ? L(`${bad().length} of ${c().items.length} checks need attention`, `${c().items.length} 项检查中 ${bad().length} 项有问题`) : L(`All ${c().items.length} checks passed`, `${c().items.length} 项检查全部通过`)}
                </Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{L(`Checked at ${time(c().at)}`, `检查于 ${time(c().at)}`)}</Text>
              </View>
              <Icon name={expanded() ? "chevron-up" : "chevron-down"} size={14} tint={colors.faint} />
            </SettingsItem>
            <If when={expanded()}>
              <Each of={c().items} key={(i) => i.id}>
                {(i) => (
                  <SettingsItem testID={`slack-check-item-${i().id}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingLeft: 34 }}>
                    <Icon name={i().status === "ok" ? "check" : "close"} size={14} tint={i().status === "ok" ? colors.up : i().status === "warn" ? colors.warn : colors.danger} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontSize: 13.5, color: colors.text, fontFamily: slackCheckLine(i(), props.view().names).mono ? MONO : undefined, numberOfLines: 1 }}>{slackCheckLine(i(), props.view().names).title}</Text>
                      <Text style={{ fontSize: 12.5, color: i().status === "ok" ? colors.faint : i().status === "warn" ? colors.warn : colors.danger, numberOfLines: 3 }}>{slackCheckLine(i(), props.view().names).text}</Text>
                    </View>
                  </SettingsItem>
                )}
              </Each>
            </If>
          </>
        )}
      </If>
    </>
  );
}

/** Settings → Slack: turn it on, connect the workspace in three steps, and set what Noop may answer by itself.
 *  `Wrap` is the page's section (Group on wide pages, Section on phones). */
export function SlackSettings(props: { hub: Hub; settings: Settings; Wrap: (p: { title: string; hint?: string; children: JSX.Element }) => JSX.Element }) {
  const st = props.settings;
  const { view, save } = st;
  void st.loadSecrets();
  const W = props.Wrap;
  const sv = () => view()?.effective.slack;
  const has = (name: string) => (st.secrets() ?? []).find((k) => k.name === name);
  const saved = () => SLACK_KEYS.every((k) => has(k.name));
  const d = st.secretDraft;
  const openKey = (name: string) => { d.name.set(name); d.value.set(""); d.note.set(""); d.editing.set(name); };
  const signature = st.drafts.slackSignature;
  const saveSignature = () => void saveDraft(signature, (v) => save(patches.slack({ signature: v })));
  const create = () => { const m = sv()?.manifest; if (m) void openUrl(slackCreateUrl(m)).catch(() => st.error.set(L("Could not open the browser", "无法打开浏览器"))); };
  return (
    <If when={sv()} else={<W title="Slack"><Text style={{ padding: 14, fontSize: 14, color: colors.faint }}>{view() ? L("The primary machine runs an older Noop: update it to use Slack.", "主控机的 Noop 版本较旧，更新后才能使用 Slack。") : L("Loading…", "读取中…")}</Text></W>}>
      {(v) => (
        <>
          <W title="Slack" hint={L(
            "Noop watches your DMs, @mentions and threads you replied in. It answers facts it can check by itself and brings everything else to you as a decision with a drafted reply. No AI runs while Slack is quiet.",
            "Noop 关注你的私信、@你的消息和你回复过的讨论串。能查证的事实它直接代答，其余的整理成决策卡，附上建议回复交给你选。Slack 没有新消息时不运行 AI。",
          )}>
            <SettingsItem first testID="slack-status" style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                  <Indicator status={SLACK_STATE(v(), saved()).status} />
                  <Text testID="slack-state" style={{ fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{SLACK_STATE(v(), saved()).label}</Text>
                </View>
                {/* Connected: who on one line (the handle first, a long workspace name truncates), today's count on the next, so neither wraps mid-phrase. */}
                <If when={v().state === "connected"}>
                  <Text testID="slack-account" style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{`@${v().user} · ${v().team}`}</Text>
                </If>
                <Text style={{ fontSize: 12.5, color: v().state === "error" ? colors.danger : colors.faint, numberOfLines: 2 }}>
                  {v().state === "connected" ? L(`Today: ${v().received} messages, ${v().replied} answered`, `今天 ${v().received} 条消息，代答 ${v().replied} 条`)
                    : v().state === "error" ? slackError(v().error)
                    : v().state === "setup" && saved() ? L("Tokens saved. The primary machine connects within a minute or two", "令牌已保存，主控机一两分钟内连上")
                    : v().state === "setup" ? L("Finish steps 1–3 below", "完成下方第 1–3 步")
                    : L("Turn it on, then connect your workspace below", "开启后，在下方连接你的工作区")}
                </Text>
              </View>
              <Switch testID="slack-enabled" label={L("Watch Slack", "关注 Slack")} checked={v().rules.enabled} onChange={(on) => void save(patches.slack({ enabled: on }))} />
            </SettingsItem>
            <WatchAgentRow id="slack" settings={st} order={v().rules.cli} save={(cli) => void save(patches.slack({ cli }))}
              hint={L("Handles your Slack messages", "处理 Slack 消息和代答")} />
            <If when={v().rules.enabled}>
              <SlackCheckRows hub={props.hub} view={v} reload={st.load} />
            </If>
          </W>
          <W title={L("Connect your workspace", "连接工作区")} hint={L(
            "A Slack app of your own, created from Noop's template. It reads and replies as you and only sees conversations you are in. The tokens are sealed and stay with your machines; Noop never shows them again.",
            "用 Noop 的模板在你的工作区创建一个专属 Slack App，以你的身份读消息和回复，只能看到你所在的对话。令牌加密保存，只给你的机器使用，保存后不再显示。",
          )}>
            <SettingsItem first testID="slack-step-create" onPress={create} style={{ flexDirection: "row", alignItems: "center" }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("1. Create the Slack app", "1. 创建 Slack App")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{L("Opens Slack with everything filled in: pick your workspace, then Create", "打开 Slack，配置已填好：选择工作区，点 Create")}</Text>
              </View>
              <Button label={L("Open Slack", "打开 Slack")} size="sm" variant="secondary" onPress={create} testID="slack-create" />
            </SettingsItem>
            <Each of={SLACK_KEYS} key={(k) => k.name}>
              {(k, i) => (
                <SettingsItem testID={`slack-key-${k().name}`} onPress={() => openKey(k().name)} style={{ flexDirection: "row", alignItems: "center" }}>
                  <View accessibilityLabel={k().label()} style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{`${i() + 2}. ${k().label()}`}</Text>
                    <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{has(k().name) ? L(`Set ${new Date(has(k().name)!.updated).toLocaleDateString()}`, `设置于 ${new Date(has(k().name)!.updated).toLocaleDateString()}`) : k().hint()}</Text>
                  </View>
                  <If when={has(k().name)} else={<Button label={L("Paste", "粘贴")} size="sm" variant="secondary" onPress={() => openKey(k().name)} testID={`slack-key-set-${k().name}`} />}>
                    <SetSecretMark />
                  </If>
                </SettingsItem>
              )}
            </Each>
            <SecretEditor settings={st} />
          </W>
          <W title={L("Automatic replies", "自动代答")} hint={L(
            "Noop answers by itself only with facts it checked or decisions you already made, never agreeing, promising, naming dates or money for you, once per thread, and not after you replied. These rules are enforced in code. Everything else waits for you.",
            "只有查证过的事实或你已有的决策先例才会代答；不替你同意、承诺，不提日期和金额；每个讨论串最多一次，你回复过就不再代答。这些规则由程序强制执行，其余一律等你决定。",
          )}>
            <SettingsItem first testID="slack-limit" style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("Replies per day", "每天代答上限")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{L("Past the limit, every message waits for you", "超过上限后，消息都等你处理")}</Text>
              </View>
              <Dropdown
                testID="slack-limit-menu"
                label={L("Up to", "上限")}
                value={slackLimitLabel(v().rules.daily_limit)}
                options={SLACK_LIMITS.map((n) => ({ id: String(n), label: slackLimitLabel(n), testID: `slack-limit-${n}` }))}
                selected={String(v().rules.daily_limit)}
                onPick={(id) => void save(patches.slack({ daily_limit: Number(id) }))}
              />
            </SettingsItem>
          </W>
          <W title={L("Where it may answer", "允许代答的地方")} hint={L(
            "DMs are always allowed. Add the channels where Noop may also answer for you; anywhere else it only brings you a decision.",
            "私信始终允许。再添加允许 Noop 代答的频道；其他地方只整理成决策卡交给你。",
          )}>
            <SlackChannelRows channels={v().rules.channels} names={v().names} save={(list) => save(patches.slack({ channels: list }))} />
          </W>
          <W title={L("Signature", "署名")}>
            <View style={{ gap: 12, paddingHorizontal: 14, paddingVertical: 12 }}>
              <Field
                label={L("Shown under each reply", "附在每条回复下")}
                value={signature() ?? v().rules.signature}
                onChange={signature.set}
                onSubmit={saveSignature}
                placeholder={slackSignature(v().user)}
                hint={L("Shown in grey under every reply Noop sends for you. Empty: Noop's own signature, as on its GitHub comments.", "以灰色小字附在 Noop 代你发出的每条回复下面。留空则用 Noop 的默认署名，和 GitHub 回复的署名一致。")}
                testID="slack-signature"
              />
              <View testID="slack-signature-preview" style={{ gap: 4, paddingLeft: 10, borderLeftWidth: 3, borderColor: colors.border }}>
                <Text style={{ fontSize: 13.5, color: colors.text }}>{L("Thanks, the fix is in #477.", "谢谢，已在 #477 修复。")}</Text>
                <Text style={{ fontSize: 11.5, color: colors.faint }}>{(signature() ?? v().rules.signature).trim() || slackSignature(v().user)}</Text>
              </View>
              <If when={signature() !== undefined}>
                <DraftActions testID="slack-signature" saveID="slack-save" busy={st.saving() > 0} onSave={saveSignature} onDiscard={() => signature.set(undefined)} />
              </If>
            </View>
          </W>
        </>
      )}
    </If>
  );
}
