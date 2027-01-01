import { platform, Text, View } from "nsh";
import { colors, Icon, type IconName, Indicator, SettingsTile, Switch } from "../ui";
import { L, lang, LANGS } from "../i18n";
import { autonomyLabel, cliKey, cliLabel, everyLabel, intervalsWith, mediaDaysOf, patches } from "../hub";
import type { Hub } from "../net/hub-client";
import { showAlert } from "../layers";
import { Mark } from "../ui/brand";
import { Avatar } from "../chat/Message";
import { displayName } from "../identity";
import { type Config, type Prefs, demoLabel, toggleDemo } from "../state/prefs";
import type { Route } from "../chat/routes";
import { type Settings, type Push, notifyModel, SETTINGS_TABS, TAB_TILE, type PhoneSection } from "./settings-store";
import {
  AppearanceSegments, Choices, connLabel, connStatus, Grouped, HostPriorityRows, HostTagRows, LangChoices, MediaDaysChoices,
  MEDIA_HINT, ParallelInput, PRIORITY_HINT, PrimaryBadge, PrivateSwitch, Section, SetRow, TAGS_HINT,
} from "./Controls";
import { CommandRows } from "./CommandsSettings";
import { McpRows, MCP_HINT } from "./McpSettings";
import { MachineAccounts, ACCOUNTS_HINT } from "./AccountsSettings";
import { FallbackSettings } from "./ModelsSettings";
import { SlackSettings, slackShort } from "./SlackSettings";
import { DiscordSettings, discordShort } from "./DiscordSettings";
import { GithubSettings } from "./GithubSettings";
import { SecretRows, SECRETS_HINT } from "./SecretsSettings";
import { AllowIpRows, ALLOW_HINT } from "./NetworkSettings";
import { VersionRows } from "./VersionsSettings";
import { Steps } from "./NotificationsSettings";
import { TERM_HINT, TermFontChoices, TermFontSize, type TerminalState } from "../terminal/TerminalPage";
import { NOTIFY_KINDS, QUIET_PRESETS, quietKey } from "../hub";

export const routineValue = (r: { enabled: boolean; every: string }) => (r.enabled ? everyLabel(r.every) : L("Off", "已关闭"));

/** The pages the phone's settings index pushes: the wide page's tabs, plus 通用 (appearance and language). */
export const phoneSectionTitle = (s: PhoneSection) => s === "general" ? (platform.os === "ios" ? L("Appearance & language", "外观与语言") : L("Language", "语言")) : SETTINGS_TABS().find((t) => t[0] === s)?.[1] ?? s;
export const phoneSectionIcon = (s: PhoneSection): IconName => s === "general" ? "globe" : SETTINGS_TABS().find((t) => t[0] === s)?.[2] ?? "settings";

/**
 * 设置 on a phone: an index in the style of the system's Settings, one row per section. Each row pushes the section's
 * page on the navigation stack (notifications and memory push their own pages directly).
 */
export function PhoneSettings(props: { hub: Hub; push: Push; settings: Settings; prefs: Prefs; term: TerminalState; onOpen: (r: Route) => void; onDisconnect: () => void }) {
  const { view } = props.settings;
  props.settings.load();
  const notify = notifyModel(props.push, view, props.settings.save);
  const eff = () => view()?.effective;
  const row = (s: PhoneSection, first: boolean, value?: () => string | undefined) => (
    <SetRow
      first={first}
      leading={<SettingsTile icon={phoneSectionIcon(s)} color={TAB_TILE[s]} size={29} />}
      inset={57}
      label={phoneSectionTitle(s)}
      value={value?.()}
      chevron
      onPress={() => props.onOpen(s === "notify" ? { name: "notify" } : s === "rules" ? { name: "rules" } : { name: "settings", section: s })}
      testID={s === "notify" ? "settings-notify" : s === "rules" ? "settings-rules" : `settings-section-${s}`}
    />
  );
  const on = () => (eff()?.routines ?? []).filter((r) => r.enabled).length;
  return (
    <Grouped testID="phone-settings" settings={props.settings}>
      <Section>
        {/* The connection, as the system's Settings opens with the account: the server, how it is connected. */}
        <View
          role="button"
          testID="settings-section-account"
          accessibilityLabel={`${phoneSectionTitle("account")}，${props.prefs.hostText(props.hub.cfg.url)}，${connLabel(props.hub.conn())}`}
          onPress={() => props.onOpen({ name: "settings", section: "account" })}
          class="active:bg-raised"
          style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingLeft: 16, paddingRight: 14, paddingVertical: 12 }}
        >
          <Mark size={52} />
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text style={{ fontSize: 19, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{props.prefs.hostText(props.hub.cfg.url)}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Indicator status={connStatus(props.hub.conn())} />
              <Text testID="settings-conn" style={{ fontSize: 14, color: colors.muted, numberOfLines: 1 }}>{connLabel(props.hub.conn())}{L(" · Account & connection", " · 账号与连接")}</Text>
            </View>
          </View>
          <Icon name="chevron" size={16} tint={colors.faint} />
        </View>
      </Section>
      <Section>
        {row("notify", true, notify.short)}
        {row("general", false, () => LANGS.find((l) => l.id === lang())?.label)}
      </Section>
      <Section title={L("Team", "团队")}>
        {row("members", true, () => eff() ? String(eff()!.agents.length) : undefined)}
        {row("routines", false, () => eff() ? L(`${on()} on`, `${on()} 个开启`) : undefined)}
        {row("parallel", false, () => eff() ? String(eff()!.max_parallel ?? 2) : undefined)}
      </Section>
      <Section title={L("Tools", "工具")}>
        {row("commands", true)}
        {row("mcp", false)}
        {row("claude", false)}
        {row("models", false)}
        {row("slack", false, () => slackShort(eff()?.slack))}
        {row("discord", false, () => discordShort(eff()?.discord))}
        {row("github", false, () => {
          const n = eff()?.github?.repos?.length ?? props.hub.prs().repos?.length ?? 0;
          return n ? String(n) : undefined;
        })}
      </Section>
      <Section title={L("System", "系统")}>
        {row("terminal", true, () => { props.term.loadPrefs(); return `${props.term.fontSize()}`; })}
        {row("storage", false, () => view() ? L(`${mediaDaysOf(view())} days`, `${mediaDaysOf(view())} 天`) : undefined)}
        {row("version", false)}
        {row("rules", false)}
      </Section>
    </Grouped>
  );
}

/** One section of 设置 on a phone, pushed from the index. */
export function PhoneSettingsSection(props: { section: PhoneSection; hub: Hub; push: Push; settings: Settings; prefs: Prefs; term: TerminalState; onOpen: (r: Route) => void; onDisconnect: () => void; onSwitchHub: (c: Config) => void }) {
  const { view, error, save } = props.settings;
  props.settings.load();
  const eff = () => view()?.effective;
  const is = (s: PhoneSection) => props.section === s;
  async function logout() {
    const r = await showAlert({
      title: L("Sign out?", "退出登录？"),
      description: L("Notifications will be turned off on this device, and you’ll need to sign in again next time.", "这台设备会关闭通知，下次打开需要重新登录。"),
      actions: [
        { id: "cancel", label: L("Cancel", "取消"), role: "cancel" },
        { id: "logout", label: L("Sign out", "退出登录"), role: "destructive" },
      ],
    });
    if (r.action === "logout") props.onDisconnect();
  }
  const loading = () => <Text style={{ paddingHorizontal: 32, fontSize: 14, color: colors.faint }}>{error() ? L("Couldn’t load settings", "设置读取失败") : L("Loading…", "读取中…")}</Text>;
  return (
    <Grouped testID={`phone-settings-${props.section}`} settings={props.settings}>
      <If when={is("general")}>
        <If when={platform.os === "ios"}>
          <Section title={L("Appearance", "外观")}>
            <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}><AppearanceSegments prefs={props.prefs} testID="settings-appearance" /></View>
          </Section>
        </If>
        <Section title={L("Language", "语言")}>
          <LangChoices prefs={props.prefs} />
        </Section>
      </If>
      <If when={is("members") || is("routines") || is("parallel")}>
        <If when={eff()} else={loading()}>
          {(e) => (
            <View style={{ gap: 28 }}>
              <If when={is("members")}>
                <Section hint={L("Model: which to use first, and which to switch to on failure or when out of quota. Autonomy: how big a decision needs your input first.", "模型：先用哪个、失败或额度用尽时换哪个；自主程度：多大的事需要先问你。")}>
                  <Each of={e().agents} key={(a) => a.id}>
                    {(a, i) => (
                      <SetRow
                        first={i() === 0}
                        inset={58}
                        leading={<Avatar from={a().id} />}
                        label={displayName(a().id)}
                        detail={`${cliLabel(a().clis)} · ${autonomyLabel(a().autonomy)}`}
                        chevron
                        onPress={() => props.onOpen({ name: "member", id: a().id })}
                        testID={`member-${a().id}`}
                      />
                    )}
                  </Each>
                </Section>
              </If>
              <If when={is("routines")}>
                <Section hint={L("Things the team does on a schedule.", "团队定时自己做的事。")}>
                  <Each of={e().routines} key={(r) => r.name}>
                    {(r, i) => (
                      <SetRow
                        first={i() === 0}
                        label={r().name}
                        detail={r().agent}
                        value={routineValue(r())}
                        chevron
                        onPress={() => props.onOpen({ name: "routine", routine: r().name })}
                        testID={`routine-row-${r().name}`}
                      />
                    )}
                  </Each>
                </Section>
              </If>
              <If when={is("parallel")}>
                <Section hint={L("Tasks each machine runs at once, 1 to 32.", "每台机器同时运行的任务数，1 到 32。")}>
                  <SetRow
                    first
                    label={L("At once", "同时运行")}
                    trailing={<ParallelInput value={e().max_parallel ?? 2} onChange={(value) => save(patches.maxParallel(value))} />}
                  />
                </Section>
                <If when={(e().hosts ?? []).length > 0}>
                  <Section title={L("Machine tags", "机器标签")} hint={TAGS_HINT()}>
                    <HostTagRows hosts={e().hosts ?? []} save={save} draft={props.settings.drafts.hostTags} />
                  </Section>
                  <Section title={L("Machine priority", "机器优先级")} hint={PRIORITY_HINT()}>
                    <HostPriorityRows hosts={e().hosts ?? []} save={save} draft={props.settings.drafts.hostPriority} row={(host, i, input, primary) => <SetRow first={i === 0} label={host} badge={primary ? <PrimaryBadge host={host} /> : undefined} trailing={input} />} />
                  </Section>
                </If>
              </If>
            </View>
          )}
        </If>
      </If>
      <If when={is("commands")}>
        <Section hint={L("Type / in the message box to use one. Built-in commands perform an action; ones you add send a message to the team.", "在输入框里输入 / 选用。内置指令执行操作，你添加的指令把一段话发给团队。")}>
          <CommandRows settings={props.settings} />
        </Section>
      </If>
      <If when={is("mcp")}>
        <Section title={L("MCP servers", "MCP 服务")} hint={MCP_HINT()}>
          <McpRows settings={props.settings} />
        </Section>
        <Section title={L("Keys", "密钥")} hint={SECRETS_HINT()}>
          <SecretRows settings={props.settings} />
        </Section>
      </If>
      <If when={is("claude")}>
        <Section hint={ACCOUNTS_HINT()}>
          <MachineAccounts hub={props.hub} prefs={props.prefs} hosts={() => props.settings.hosts()} settings={props.settings}
            refresh={{ busy: () => props.settings.quotaBusy(), run: () => void props.settings.refreshQuota() }} />
        </Section>
      </If>
      <If when={is("models")}>
        <FallbackSettings settings={props.settings} Wrap={Section} wide={false} />
      </If>
      <If when={is("slack")}>
        <SlackSettings hub={props.hub} settings={props.settings} Wrap={Section} />
      </If>
      <If when={is("discord")}>
        <DiscordSettings settings={props.settings} Wrap={Section} />
      </If>
      <If when={is("terminal")}>
        <Section title={L("Font", "字体")} hint={TERM_HINT()}>
          <TermFontChoices term={props.term} />
        </Section>
        <Section title={L("Font size", "字号")}>
          <TermFontSize term={props.term} />
        </Section>
      </If>
      <If when={is("github")}>
        <GithubSettings hub={props.hub} settings={props.settings} Wrap={Section} />
      </If>
      <If when={is("storage")}>
        <Section title={L("Image retention", "图片保留")} hint={MEDIA_HINT()}>
          <MediaDaysChoices settings={props.settings} />
        </Section>
      </If>
      <If when={is("version")}>
        <Section hint={L("The code each machine runs.", "每台机器运行的代码。")}>
          <VersionRows hub={props.hub} onMachine={(host) => props.onOpen({ name: "host", host })} />
        </Section>
      </If>
      <If when={is("account")}>
        <Section hint={L("You stay signed in on this device and reconnect automatically next time.", "登录状态保存在这台设备上，下次打开自动连接。")}>
          <SetRow
            first
            leading={<Indicator status={props.hub.conn() === "live" ? "online" : props.hub.conn() === "unauthorized" || props.hub.conn() === "blocked" ? "error" : "waiting"} />}
            label={props.prefs.hostText(props.hub.cfg.url)}
          />
          <SetRow label={demoLabel(props.hub.cfg)} onPress={() => void toggleDemo(props.hub.cfg, props.onSwitchHub)} testID="switch-demo" inset={0} />
        </Section>
        <Section title={L("IP allow-list", "IP 白名单")} hint={ALLOW_HINT()}>
          <AllowIpRows hub={props.hub} prefs={props.prefs} />
        </Section>
        <Section title={L("Privacy", "隐私")} hint={L("Server addresses, emails and IPs show as **** while this is off, so screenshots and screen sharing stay safe.", "关闭时，服务器地址、邮箱和 IP 都显示为 ****，截图或共享屏幕时不会泄露。")}>
          <SetRow first label={L("Show addresses and emails", "显示地址和邮箱")} trailing={<PrivateSwitch prefs={props.prefs} />} />
        </Section>
        <Section>
          <SetRow first label={L("Sign out", "退出登录")} tone="danger" onPress={() => void logout()} testID="logout" />
        </Section>
      </If>
    </Grouped>
  );
}

/** 通知 on a phone: this device, what is pushed, and the quiet hours. */
export function PhoneNotify(props: { push: Push; settings: Settings }) {
  const push = props.push;
  const { view, save } = props.settings;
  const notify = notifyModel(push, view, save);
  return (
    <Grouped testID="phone-notify" settings={props.settings}>
      <Section title={L("This device", "本设备")} hint={L("When on, important messages are pushed to this device.", "开启后，重要消息会推送到这台设备。")}>
        <SetRow first label={push.info()?.device ?? L("This device", "本设备")} trailing={<Text testID="push-state" style={{ fontSize: 16, color: colors.muted }}>{notify.short()}</Text>} />
        <If
          when={push.info()?.subscribed}
          else={<SetRow label={L("Turn on notifications", "开启通知")} tone="accent" disabled={!push.canAsk() || push.busy()} onPress={push.enable} testID="push-enable" />}
        >
          <SetRow label={L("Send test notification", "发送测试通知")} tone="accent" disabled={push.busy()} onPress={push.test} testID="push-test" />
          <SetRow label={L("Turn off on this device", "关闭本设备通知")} tone="danger" onPress={push.disable} testID="push-disable" />
        </If>
      </Section>
      <If when={push.note()}>
        <Text testID="push-note" style={{ marginTop: -20, paddingHorizontal: 32, fontSize: 13, color: colors.danger }}>{push.note()}</Text>
      </If>
      <If when={push.needsHomeScreen()}>
        <Section title={L("Turn on notifications on iPhone", "在 iPhone 上开启通知")}>
          <View style={{ padding: 16 }}>
            <Steps steps={[L("In Safari, tap the Share button at the bottom", "在 Safari 里点底部的「分享」按钮"), L("Choose “Add to Home Screen”, then tap “Add”", "选「添加到主屏幕」，再点「添加」"), L("Open Noop from the Home Screen, sign in, and tap “Turn on notifications” here", "从主屏幕打开 Noop，登录后回到这里点「开启通知」")]} />
          </View>
        </Section>
      </If>
      <If when={push.info()?.permission === "denied" && !push.needsHomeScreen()}>
        <Text style={{ paddingHorizontal: 32, fontSize: 13, lineHeight: 18, color: colors.muted }}>{L(`${notify.state()}: allow Noop in the browser’s site settings (or System Settings → Notifications), then reload and turn it on.`, `${notify.state()}：在浏览器的网站设置（或系统设置 → 通知）里允许 Noop，然后刷新页面再开启。`)}</Text>
      </If>
      <If when={view()}>
        <Section title={L("What to push", "推送哪些")}>
          <Each of={NOTIFY_KINDS()}>
            {(k, i) => (
              <SetRow
                first={i() === 0}
                label={k()[1]}
                trailing={
                  <Switch
                    testID={`notify-${k()[0]}`}
                    label={k()[1]}
                    checked={notify.prefs().kinds[k()[0]]}
                    onChange={(on) => notify.setPrefs({ kinds: { ...notify.prefs().kinds, [k()[0]]: on } })}
                  />
                }
              />
            )}
          </Each>
        </Section>
        <Section title={L("Quiet hours", "免打扰时段")} hint={L(`Recorded but not pushed during these hours (time zone ${notify.prefs().tz}).`, `这段时间只记下，不推送（时区 ${notify.prefs().tz}）。`)}>
          <Choices
            label={L("Quiet hours", "免打扰时段")}
            choices={QUIET_PRESETS().map((q) => ({ id: quietKey(q.value), label: q.label, testID: `quiet-${quietKey(q.value)}` }))}
            selected={quietKey(notify.prefs().quiet_hours)}
            onPick={(id) => notify.setPrefs({ quiet_hours: QUIET_PRESETS().find((q) => quietKey(q.value) === id)!.value })}
          />
        </Section>
      </If>
    </Grouped>
  );
}

/** A member on a phone: its models and its autonomy. */
export function PhoneMember(props: { id: string; settings: Settings }) {
  const { view, save } = props.settings;
  const agent = () => view()?.effective.agents.find((a) => a.id === props.id);
  return (
    <Grouped testID="phone-member" settings={props.settings}>
      <If when={agent()} else={<Text style={{ paddingHorizontal: 32, fontSize: 14, color: colors.faint }}>{L("No such member", "没有这个成员")}</Text>}>
        {(a) => (
          <>
            <Section title={L("Model", "模型")} hint={L("Which to use first; switches to the next on failure or when out of quota.", "先用哪个；失败或额度用尽时换下一个。")}>
              <Choices
                label={L("Model", "模型")}
                choices={view()!.options.clis.map((c) => ({ id: cliKey(c), label: cliLabel(c), testID: `cli-${props.id}-${cliKey(c)}` }))}
                selected={cliKey(a().clis)}
                onPick={(id) => save(patches.clis(props.id, view()!.options.clis.find((c) => cliKey(c) === id)!))}
              />
            </Section>
            <Section title={L("Autonomy", "自主程度")} hint={L("How big a decision needs your input first.", "多大的事需要先问你。")}>
              <Choices
                label={L("Autonomy", "自主程度")}
                choices={view()!.options.autonomy.map((l) => ({ id: l, label: autonomyLabel(l), testID: `autonomy-${props.id}-${l}` }))}
                selected={a().autonomy}
                onPick={(l) => save(patches.autonomy(props.id, l))}
              />
            </Section>
          </>
        )}
      </If>
    </Grouped>
  );
}

/** A routine on a phone: on or off, and how often. */
export function PhoneRoutine(props: { name: string; settings: Settings }) {
  const { view, save } = props.settings;
  const routine = () => view()?.effective.routines.find((r) => r.name === props.name);
  return (
    <Grouped testID="phone-routine" settings={props.settings}>
      <If when={routine()} else={<Text style={{ paddingHorizontal: 32, fontSize: 14, color: colors.faint }}>{L("No such routine", "没有这个例行任务")}</Text>}>
        {(r) => (
          <>
            <Section hint={[r().desc, r().agent && L(`Run by ${r().agent}.`, `由 ${r().agent} 执行。`)].filter(Boolean).join("\n")}>
              <SetRow
                first
                label={L("Enabled", "启用")}
                trailing={<Switch testID={`routine-${props.name}`} label={L("Enabled", "启用")} checked={r().enabled} onChange={(on) => save(patches.routine(props.name, { enabled: on }))} />}
              />
            </Section>
            <Section title={L("Interval", "运行间隔")}>
              <Choices
                label={L("Interval", "运行间隔")}
                choices={intervalsWith(r().every).map((iv) => ({ id: iv, label: everyLabel(iv), testID: `every-${props.name}-${iv}` }))}
                selected={r().every}
                onPick={(iv) => save(patches.routine(props.name, { every: iv }))}
              />
            </Section>
          </>
        )}
      </If>
    </Grouped>
  );
}
