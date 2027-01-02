import { openUrl, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button, colors, Icon, IconButton, Indicator, type IndicatorStatus, SettingsItem, Switch } from "../ui";
import { L } from "../i18n";
import { patches, discordInviteUrl, discordSignature, toggleDiscordChannel, type DiscordView } from "../hub";
import { Field } from "../ui/form-dialog";
import type { Settings } from "./settings-store";
import { Dropdown, WatchAgentRow } from "./Controls";
import { DISCORD_KEYS, SecretEditor, SetSecretMark } from "./SecretsSettings";

export const DISCORD_STATE = (v: DiscordView | undefined, saved = false): { status: IndicatorStatus; label: string } => {
  switch (v?.state === "setup" && saved ? "connecting" : v?.state) {
    case "connected": return { status: "online", label: L("Connected", "已连接") };
    case "connecting": return { status: "waiting", label: L("Connecting…", "连接中…") };
    case "setup": return { status: "waiting", label: L("Waiting for the bot token", "等待填写 Bot 令牌") };
    case "error": return { status: "error", label: L("Can’t connect", "连接失败") };
    default: return { status: "idle", label: L("Off", "未开启") };
  }
};
/** Discord's state for the phone's settings index. */
export const discordShort = (v: DiscordView | undefined) => v ? DISCORD_STATE(v).label : undefined;
export const discordError = (code?: string) =>
  code === "token_rejected" ? L("Discord rejected the token. Reset it on the Bot page and paste it again.", "Discord 拒绝了令牌，请在 Bot 页重置后重新粘贴。")
  : code === "intents" ? L("Turn on Message Content Intent on the Bot page (step 2).", "请在 Bot 页开启 Message Content Intent（第 2 步）。")
  : code ?? "";
export const DISCORD_LIMITS = [0, 10, 20, 50];

const DISCORD_PORTAL = "https://discord.com/developers/applications";

/** Settings → Discord: connect a bot of your own in four steps, pick the channels Noop watches, and the reply rules.
 *  Like Settings → Slack, but Noop speaks as its own bot to a community, not as the owner. */
export function DiscordSettings(props: { settings: Settings; Wrap: (p: { title: string; hint?: string; children: JSX.Element }) => JSX.Element }) {
  const st = props.settings;
  const { view, save } = st;
  void st.loadSecrets();
  const W = props.Wrap;
  const dv = () => view()?.effective.discord;
  const has = (name: string) => (st.secrets() ?? []).find((k) => k.name === name);
  const saved = () => !!has("DISCORD_BOT_TOKEN");
  const d = st.secretDraft;
  const openKey = (name: string) => { d.name.set(name); d.value.set(""); d.note.set(""); d.editing.set(name); };
  const signature = st.drafts.discordSignature;
  const saveSignature = () => { if (signature() === undefined) return; void save(patches.discord({ signature: signature()! })); signature.set(undefined); };
  const keywords = st.drafts.discordKeywords;
  const saveKeywords = () => { if (keywords() === undefined) return; void save(patches.discord({ keywords: keywords()!.split(/[,，\n]/).map((k) => k.trim()).filter(Boolean) })); keywords.set(undefined); };
  const open = (url: string) => void openUrl(url).catch(() => st.error.set(L("Could not open the browser", "无法打开浏览器")));
  const invite = () => { const v = dv(); if (v?.app) open(discordInviteUrl(v.app, v.permissions)); };
  const watchedIn = (g: string) => dv()?.rules.guilds.find((x) => x.id === g)?.channels ?? [];
  const setChannel = (g: { id: string; name?: string }, c: string, on: boolean) => void save(patches.discord({ guilds: toggleDiscordChannel(dv()?.rules.guilds ?? [], g, c, on) }));
  // the servers to show: the ones the bot is in (live), plus any saved one it no longer reports
  const servers = () => {
    const v = dv(); if (!v) return [];
    const live = v.guilds ?? [];
    return [...live, ...v.rules.guilds.filter((g) => !live.some((l) => l.id === g.id)).map((g) => ({ id: g.id, name: g.name ?? g.id, channels: [] as { id: string; name: string; forum?: boolean }[] }))];
  };
  const chName = (g: { channels: { id: string; name: string }[] }, id: string) => g.channels.find((c) => c.id === id)?.name ?? id;
  const steps = () => [
    { id: "create", title: L("1. Create an application and its bot", "1. 创建应用和 Bot"), hint: L("Developer Portal → New Application, then the Bot page", "Developer Portal → New Application，然后进入 Bot 页"), action: L("Open Portal", "打开 Portal"), run: () => open(DISCORD_PORTAL) },
    { id: "intent", title: L("2. Turn on Message Content Intent", "2. 开启 Message Content Intent"), hint: L("Bot page → Privileged Gateway Intents. Without it Noop cannot read questions", "Bot 页 → Privileged Gateway Intents，不开就读不到消息内容"), action: L("Open Portal", "打开 Portal"), run: () => open(DISCORD_PORTAL) },
  ];
  return (
    <If when={dv()} else={<W title="Discord"><Text style={{ padding: 14, fontSize: 14, color: colors.faint }}>{view() ? L("The primary machine runs an older Noop: update it to use Discord.", "主控机的 Noop 版本较旧，更新后才能使用 Discord。") : L("Loading…", "读取中…")}</Text></W>}>
      {(v) => (
        <>
          <W title="Discord" hint={L(
            "Noop joins your community servers as a bot. It reads the channels you pick, answers technical questions with a cited source, and sends you a daily digest of topics, feedback, open questions and likely bugs. No AI runs while the channels are quiet.",
            "Noop 以 Bot 身份加入你的社区服务器，只读取你选定的频道：技术问题附上出处直接解答，每天给你一份汇总，包括讨论话题、反馈、未回答的问题和可能的 Bug。频道没有新消息时不运行 AI。",
          )}>
            <SettingsItem first testID="discord-status" style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                  <Indicator status={DISCORD_STATE(v(), saved()).status} />
                  <Text testID="discord-state" style={{ fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{DISCORD_STATE(v(), saved()).label}</Text>
                </View>
                <If when={v().state === "connected" && v().bot}>
                  <Text testID="discord-account" style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{`@${v().bot} · ${L(`${(v().guilds ?? []).length} ${(v().guilds ?? []).length === 1 ? "server" : "servers"}`, `${(v().guilds ?? []).length} 个服务器`)}`}</Text>
                </If>
                <Text style={{ fontSize: 12.5, color: v().state === "error" ? colors.danger : colors.faint, numberOfLines: 2 }}>
                  {v().state === "connected" ? L(`Today: ${v().received} messages, ${v().replied} answered`, `今天 ${v().received} 条消息，解答 ${v().replied} 条`)
                    : v().state === "error" ? discordError(v().error)
                    : v().state === "setup" && saved() ? L("Token saved. The primary machine connects within a minute or two", "令牌已保存，主控机一两分钟内连上")
                    : v().state === "setup" ? L("Finish steps 1–4 below", "完成下方第 1–4 步")
                    : L("Turn it on, then connect your bot below", "开启后，在下方连接你的 Bot")}
                </Text>
              </View>
              <Switch testID="discord-enabled" label={L("Watch Discord", "关注 Discord")} checked={v().rules.enabled} onChange={(on) => void save(patches.discord({ enabled: on }))} />
            </SettingsItem>
            <WatchAgentRow id="discord" settings={st} order={v().rules.cli} save={(cli) => void save(patches.discord({ cli }))}
              hint={L("For answers and the daily digest", "用于解答和每日汇总")} />
          </W>
          <W title={L("Connect your bot", "连接 Bot")} hint={L(
            "A bot of your own, in the servers you invite it to. It only asks for View Channels, Read Message History, Send Messages and Send Messages in Threads. The token is sealed and stays with your machines; Noop never shows it again.",
            "在你自己的开发者账号下建一个 Bot，只加入你邀请它的服务器。权限只要查看频道、读取消息历史、发送消息和在子区发送消息。令牌加密保存，只给你的机器使用，保存后不再显示。",
          )}>
            <Each of={steps()} key={(s) => s.id}>
              {(s, i) => (
                <SettingsItem first={i() === 0} testID={`discord-step-${s().id}`} onPress={s().run} style={{ flexDirection: "row", alignItems: "center" }}>
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{s().title}</Text>
                    <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{s().hint}</Text>
                  </View>
                  <Button label={s().action} size="sm" variant="secondary" onPress={s().run} testID={`discord-step-${s().id}-open`} />
                </SettingsItem>
              )}
            </Each>
            <SettingsItem testID="discord-key-DISCORD_BOT_TOKEN" onPress={() => openKey("DISCORD_BOT_TOKEN")} style={{ flexDirection: "row", alignItems: "center" }}>
              <View accessibilityLabel={L("Bot token", "Bot 令牌")} style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("3. Bot token", "3. Bot 令牌")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{has("DISCORD_BOT_TOKEN") ? L(`Set ${new Date(has("DISCORD_BOT_TOKEN")!.updated).toLocaleDateString()}`, `设置于 ${new Date(has("DISCORD_BOT_TOKEN")!.updated).toLocaleDateString()}`) : DISCORD_KEYS[0]!.hint()}</Text>
              </View>
              <If when={has("DISCORD_BOT_TOKEN")} else={<Button label={L("Paste", "粘贴")} size="sm" variant="secondary" onPress={() => openKey("DISCORD_BOT_TOKEN")} testID="discord-key-set" />}>
                <SetSecretMark />
              </If>
            </SettingsItem>
            <SettingsItem testID="discord-step-invite" onPress={invite} style={{ flexDirection: "row", alignItems: "center" }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("4. Invite the bot to your servers", "4. 邀请 Bot 加入服务器")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{v().app ? L("Opens Discord with the minimum permissions filled in: pick a server, then Authorize", "打开 Discord，最小权限已填好：选择服务器，点 Authorize") : L("Available once the bot is connected", "Bot 连上之后可用")}</Text>
              </View>
              <Button label={L("Invite", "邀请")} size="sm" variant="secondary" disabled={!v().app} onPress={invite} testID="discord-invite" />
            </SettingsItem>
            <SecretEditor settings={st} />
          </W>
          <W title={L("Channels Noop watches", "关注的频道")} hint={L(
            "Messages in these channels, their threads and forum posts reach Noop. Pick help, questions and feedback channels; leave out chatter.",
            "这些频道及其子区、论坛帖子里的消息会交给 Noop。建议选帮助、提问、反馈类频道，闲聊频道不要选。",
          )}>
            <If when={servers().length} else={<SettingsItem first testID="discord-no-servers"><Text style={{ fontSize: 13.5, color: colors.faint }}>{L("No servers yet. Connect the bot and invite it (step 4); its servers show up here.", "还没有服务器。连上 Bot 并邀请它（第 4 步）后，服务器会出现在这里。")}</Text></SettingsItem>}>
              <Each of={servers()} key={(g) => g.id}>
                {(g, gi) => (
                  <>
                    <SettingsItem first={gi() === 0} testID={`discord-guild-${g().id}`} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <Icon name="layers" size={16} tint={colors.muted} />
                      <Text style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{g().name}</Text>
                      <Dropdown
                        testID={`discord-add-${g().id}`}
                        label={L("Watch", "关注")}
                        value={L("Add channel", "添加频道")}
                        options={g().channels.filter((c) => !watchedIn(g().id).includes(c.id)).map((c) => ({ id: c.id, label: `${c.forum ? "▤ " : "#"}${c.name}`, testID: `discord-add-${c.id}` }))}
                        selected=""
                        onPick={(id) => setChannel(g(), id, true)}
                      />
                    </SettingsItem>
                    <Each of={watchedIn(g().id)} key={(c) => c}>
                      {(c) => (
                        <SettingsItem testID={`discord-channel-${c()}`} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 40 }}>
                          <Text style={{ flex: 1, minWidth: 0, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{`#${chName(g(), c())}`}</Text>
                          <IconButton testID={`discord-channel-remove-${c()}`} icon="close" label={L(`Stop watching #${chName(g(), c())}`, `不再关注 #${chName(g(), c())}`)} size="sm" onPress={() => setChannel(g(), c(), false)} />
                        </SettingsItem>
                      )}
                    </Each>
                  </>
                )}
              </Each>
            </If>
          </W>
          <W title={L("Answers", "解答")} hint={L(
            "Noop answers only technical questions, with a link to the docs, issue or code it checked, once per message, never to bots. It never talks about the roadmap, release dates, promises, business or people; those go to your daily digest. These rules are enforced in code.",
            "Noop 只解答技术问题，并附上它查过的文档、issue 或代码链接；每条消息最多答一次，不回复 Bot。路线图、发布时间、承诺、商务和人事一律不答，留在每日汇总里给你。这些规则由程序强制执行。",
          )}>
            <SettingsItem first testID="discord-limit" style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{L("Answers per day", "每天解答上限")}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 2 }}>{L("Past the limit, questions wait for the digest", "超过上限后，问题留到每日汇总")}</Text>
              </View>
              <Dropdown
                testID="discord-limit-menu"
                label={L("Up to", "上限")}
                value={v().rules.daily_limit === 0 ? L("Never, digest only", "不解答，只汇总") : L(`${v().rules.daily_limit} answers`, `${v().rules.daily_limit} 条`)}
                options={DISCORD_LIMITS.map((n) => ({ id: String(n), label: n === 0 ? L("Never, digest only", "不解答，只汇总") : L(`${n} answers`, `${n} 条`), testID: `discord-limit-${n}` }))}
                selected={String(v().rules.daily_limit)}
                onPick={(id) => void save(patches.discord({ daily_limit: Number(id) }))}
              />
            </SettingsItem>
            <View style={{ gap: 12, paddingHorizontal: 14, paddingVertical: 12 }}>
              <Field
                label={L("Signature under each answer", "每条解答下的署名")}
                value={signature() ?? v().rules.signature}
                onChange={signature.set}
                onSubmit={saveSignature}
                placeholder={discordSignature()}
                hint={L("Always shown, so people know the answer comes from an AI. Empty: Noop's own signature.", "始终附上，让社区知道回答来自 AI。留空则用 Noop 的默认署名。")}
                testID="discord-signature"
              />
              <If when={signature() !== undefined}>
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <Button label={L("Save", "保存")} size="sm" variant="primary" onPress={saveSignature} testID="discord-save" />
                </View>
              </If>
            </View>
            <View style={{ gap: 12, paddingHorizontal: 14, paddingVertical: 12 }}>
              <Field
                label={L("Follow only messages containing", "只跟进包含这些关键词的消息")}
                value={keywords() ?? (v().rules.keywords ?? []).join(", ")}
                onChange={keywords.set}
                onSubmit={saveKeywords}
                placeholder={L("Empty: every message", "留空：所有消息")}
                hint={L("Comma-separated, case-insensitive; mentions count as @name. Other messages are dropped before any AI reads them.", "用逗号分隔，不分大小写；@ 提及按 @名字 匹配。其余消息直接丢弃，不交给 AI 读取。")}
                testID="discord-keywords"
              />
              <If when={keywords() !== undefined}>
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <Button label={L("Save", "保存")} size="sm" variant="primary" onPress={saveKeywords} testID="discord-keywords-save" />
                </View>
              </If>
            </View>
          </W>
        </>
      )}
    </If>
  );
}
