import { Scroll, signal, Text, View } from "nsh";
import { alpha, Button, colors, corner, fill, focusRing, hovered, Indicator, SearchField, SettingsItem, SettingsTile, Switch } from "../ui";
import { EDGE_FADE, fadeTop, surfaceEdge } from "../ui/chrome";
import { L } from "../i18n";
import { autonomyLabel, cliKey, cliLabel, everyLabel, intervalsWith, patches } from "../hub";
import type { Hub } from "../net/hub-client";
import { type Config, type Prefs, demoLabel, toggleDemo } from "../state/prefs";
import { Mark } from "../ui/brand";
import { Avatar } from "../chat/Message";
import { displayName } from "../identity";
import { type Settings, type Push, SETTINGS_TABS, SETTINGS_GROUPS, TAB_TILE, matchTabs, type SettingsTab } from "./settings-store";
import {
  AUTONOMY_DETAIL, cliDetail, connLabel, connStatus, Dropdown, Group, HostPriorityRows, HostTagRows, LangChoices,
  MediaDaysChoices, MEDIA_HINT, ParallelInput, PRIORITY_HINT, PrimaryBadge, PrivateSwitch, SetRow, TAGS_HINT,
} from "./Controls";
import { NotifySettings } from "./NotificationsSettings";
import { CommandRows } from "./CommandsSettings";
import { McpRows, MCP_HINT } from "./McpSettings";
import { MachineAccounts, ACCOUNTS_HINT } from "./AccountsSettings";
import { FallbackSettings } from "./ModelsSettings";
import { SlackSettings } from "./SlackSettings";
import { DiscordSettings } from "./DiscordSettings";
import { GithubSettings } from "./GithubSettings";
import { SecretRows, SECRETS_HINT } from "./SecretsSettings";
import { AllowIpRows, ALLOW_HINT } from "./NetworkSettings";
import { VersionRows } from "./VersionsSettings";
import { TERM_HINT, TermFontChoices, TermFontSize, type TerminalState } from "../terminal/TerminalPage";

const MONO = "monospace";

/** The wide (desktop, tablet, wide browser) settings page. */
export function TeamSettings(props: { hub: Hub; push: Push; settings: Settings; wide: boolean; prefs: Prefs; term: TerminalState; onRules: () => void; onConnection: () => void; onDisconnect: () => void; onMachine: (host: string) => void; onSwitchHub: (c: Config) => void }) {
  const { view, error, save } = props.settings;
  props.settings.load();
  const eff = () => view()?.effective;

  const tab = props.settings.tab;
  const on = (k: SettingsTab) => tab() === k;
  const query = signal("");
  const found = () => query().trim() ? matchTabs(query()) : new Set(SETTINGS_TABS().map((t) => t[0]));
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <View testID="settings-nav" role="tablist" style={{ width: 232, gap: 10, paddingHorizontal: 10, paddingTop: 14, paddingBottom: 16, borderRightWidth: 0.5, borderRightColor: surfaceEdge() }}>
        <SearchField
          testID="settings-search"
          value={query()}
          onChange={query.set}
          onSubmit={() => { const first = SETTINGS_TABS().find((t) => found().has(t[0])); if (first) tab.set(first[0]); }}
          onClear={() => query.set("")}
          placeholder={L("Search settings", "搜索设置")}
          clearLabel={L("Clear search", "清除搜索")}
        />
        {/* Under the search field, with no hairline between them: the tabs fade out under it. */}
        <Scroll style={{ flex: 1, maskImage: fadeTop() }}>
          <View style={{ gap: 14, paddingTop: EDGE_FADE }}>
            <If when={found().has("account")}>
              <View
                role="tab"
                testID="settings-tab-account"
                accessibilityLabel={`${SETTINGS_TABS().find((t) => t[0] === "account")![1]}，${connLabel(props.hub.conn())}`}
                accessibilityState={{ selected: on("account") }}
                onPress={() => tab.set("account")}
                hoverStyle={on("account") ? undefined : hovered()}
                focusVisibleStyle={focusRing()}
                style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, paddingVertical: 8, borderRadius: corner.item + 2, borderCurve: "continuous", backgroundColor: on("account") ? alpha(colors.text, fill.selected) : undefined }}
              >
                <Mark size={34} />
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <Text testID="settings-host" style={{ fontSize: 14, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{props.prefs.hostText(props.hub.cfg.url)}</Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <Indicator status={connStatus(props.hub.conn())} />
                    <Text testID="settings-conn" style={{ fontSize: 12, color: colors.muted, numberOfLines: 1 }}>{connLabel(props.hub.conn())}</Text>
                  </View>
                </View>
              </View>
            </If>
            <Each of={SETTINGS_GROUPS.map((g) => g.filter((k) => found().has(k))).filter((g) => g.length > 0)}>
              {(group) => (
                <View style={{ gap: 1 }}>
                  <Each of={group()}>
                    {(k) => (
                      <View
                        role="tab"
                        testID={`settings-tab-${k()}`}
                        accessibilityLabel={SETTINGS_TABS().find((t) => t[0] === k())![1]}
                        accessibilityState={{ selected: on(k()) }}
                        onPress={() => tab.set(k())}
                        hoverStyle={on(k()) ? undefined : hovered()}
                        focusVisibleStyle={focusRing()}
                        style={{ flexDirection: "row", alignItems: "center", gap: 10, height: 34, paddingHorizontal: 8, borderRadius: corner.item + 2, borderCurve: "continuous", backgroundColor: on(k()) ? alpha(colors.text, fill.selected) : undefined }}
                      >
                        <SettingsTile icon={SETTINGS_TABS().find((t) => t[0] === k())![2]} color={TAB_TILE[k()]} />
                        <Text style={{ fontSize: 13.5, fontWeight: on(k()) ? "600" : "400", color: colors.text, numberOfLines: 1 }}>{SETTINGS_TABS().find((t) => t[0] === k())![1]}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              )}
            </Each>
            <If when={found().size === 0}>
              <Text testID="settings-search-empty" style={{ paddingHorizontal: 8, fontSize: 13, color: colors.faint }}>{L("No settings match", "没有匹配的设置")}</Text>
            </If>
          </View>
        </Scroll>
      </View>
    <Scroll style={{ flex: 1 }}>
      <View style={{ width: "100%", maxWidth: 720, alignSelf: "center", gap: 28, paddingHorizontal: props.wide ? 36 : 16, paddingTop: props.wide ? 28 : 18, paddingBottom: 48 }}>
        <If when={error()}>
          <Text testID="settings-note" style={{ alignSelf: "flex-end", fontSize: 13.5, color: error() ? colors.danger : colors.up }}>{error()}</Text>
        </If>
        <If when={on("notify")}>
          <NotifySettings push={props.push} view={view()} save={save} wide={props.wide} />
        </If>
        <If when={on("members") || on("routines") || on("parallel")}>
        <If when={eff()} else={<Text style={{ fontSize: 14, color: colors.faint }}>{error() ? "" : L("Loading…", "读取中…")}</Text>}>
          {(e) => (
            <View style={{ gap: 28 }}>
              <If when={on("members")}>
              <Group title={L("Members", "成员")} hint={L("Each role on the team. The model decides who does the work; autonomy decides how big a decision needs your input first.", "团队里的每个角色。模型决定由谁来干活，自主程度决定多大的事要先问你。")}>
                <Each of={e().agents} key={(a) => a.id}>
                  {(a, i) => (
                    <SettingsItem testID={`member-${a().id}`} first={i() === 0} style={{ flexDirection: props.wide ? "row" : "column", alignItems: props.wide ? "center" : "stretch" }}>
                      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 12 }}>
                        <Avatar from={a().id} />
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                            <Text style={{ fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{displayName(a().id)}</Text>
                            <If when={displayName(a().id) !== a().id}>
                              <Text style={{ fontFamily: MONO, fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{a().id}</Text>
                            </If>
                          </View>
                          <If when={a().about}>
                            <Text testID={`member-about-${a().id}`} style={{ fontSize: 12.5, lineHeight: 18, color: colors.muted, numberOfLines: 2 }}>{a().about}</Text>
                          </If>
                        </View>
                      </View>
                      <View style={{ flexDirection: "row", gap: 8, paddingLeft: props.wide ? 0 : 52 }}>
                        <Dropdown
                          testID={`cli-${a().id}`}
                          label={L("Model", "模型")}
                          value={cliLabel(a().clis)}
                          options={view()!.options.clis.map((c) => ({ id: cliKey(c), label: cliLabel(c), detail: cliDetail(c), testID: `cli-${a().id}-${cliKey(c)}` }))}
                          selected={cliKey(a().clis)}
                          onPick={(k) => { const c = view()!.options.clis.find((x) => cliKey(x) === k); if (c) save(patches.clis(a().id, c)); }}
                        />
                        <Dropdown
                          testID={`autonomy-${a().id}`}
                          label={L("Autonomy", "自主程度")}
                          value={autonomyLabel(a().autonomy)}
                          options={view()!.options.autonomy.map((l) => ({ id: l, label: autonomyLabel(l), detail: AUTONOMY_DETAIL()[l], testID: `autonomy-${a().id}-${l}` }))}
                          selected={a().autonomy}
                          onPick={(l) => save(patches.autonomy(a().id, l))}
                        />
                      </View>
                    </SettingsItem>
                  )}
                </Each>
              </Group>
              </If>

              <If when={on("routines")}>
              <Group title={L("Routines", "例行任务")} hint={L("Rules that create tasks on a schedule: on/off and when they run", "定时生成任务的规则：开关和运行时间")}>
                <Each of={e().routines} key={(r) => r.name}>
                  {(r, i) => (
                    <SettingsItem first={i() === 0} style={{ flexDirection: "row", alignItems: "center" }}>
                      <View style={{ flex: 1, gap: 3 }}>
                        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                          <Text style={{ fontSize: 14.5, fontWeight: "500", color: r().enabled ? colors.text : colors.faint }}>{r().name}</Text>
                          <If when={r().agent}>
                            <Text style={{ fontSize: 12.5, color: colors.faint }}>{e().agents.find((a) => a.id === r().agent)?.title ?? r().agent}</Text>
                          </If>
                        </View>
                        <If when={r().desc}>
                          <Text testID={`routine-desc-${r().name}`} style={{ fontSize: 12.5, lineHeight: 18, color: colors.muted }}>{r().desc}</Text>
                        </If>
                      </View>
                      <Dropdown
                        testID={`every-${r().name}`}
                        label={L("Runs", "运行")}
                        value={everyLabel(r().every)}
                        options={intervalsWith(r().every).map((iv) => ({ id: iv, label: everyLabel(iv), testID: `every-${r().name}-${iv}` }))}
                        selected={r().every}
                        onPick={(iv) => save(patches.routine(r().name, { every: iv }))}
                      />
                      <Switch
                        testID={`routine-${r().name}`}
                        label={r().name}
                        checked={r().enabled}
                        onChange={(on) => save(patches.routine(r().name, { enabled: on }))}
                      />
                    </SettingsItem>
                  )}
                </Each>
              </Group>
              </If>

              <If when={on("parallel")}>
              <Group title={L("Parallelism", "并行")}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 11 }}>
                  <Text style={{ flex: 1, fontSize: 14.5, color: colors.text }}>{L("Tasks each machine runs at once", "每台机器同时运行的任务数")}</Text>
                  <ParallelInput value={e().max_parallel ?? 2} onChange={(value) => save(patches.maxParallel(value))} />
                </View>
              </Group>
              <If when={(e().hosts ?? []).length > 0}>
              <Group title={L("Machine tags", "机器标签")} hint={TAGS_HINT()}>
                <HostTagRows hosts={e().hosts ?? []} save={save} draft={props.settings.drafts.hostTags} />
              </Group>
              <Group title={L("Machine priority", "机器优先级")} hint={PRIORITY_HINT()}>
                <HostPriorityRows hosts={e().hosts ?? []} save={save} draft={props.settings.drafts.hostPriority} row={(host, _i, input, primary) => (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 11 }}>
                    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Text style={{ flexShrink: 1, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{host}</Text>
                      <If when={primary}><PrimaryBadge host={host} /></If>
                    </View>
                    {input}
                  </View>
                )} />
              </Group>
              </If>
              </If>
            </View>
          )}
        </If>
        </If>
        <If when={on("commands")}>
        <Group title={L("Commands", "常用指令")} hint={L("Type / in the message box to use one. Built-in commands perform an action; ones you add send a message to the team.", "在输入框里输入 / 选用。内置指令执行操作，你添加的指令把一段话发给团队。")}>
          <CommandRows settings={props.settings} />
        </Group>
        </If>
        <If when={on("mcp")}>
        <Group title={L("MCP servers", "MCP 服务")} hint={MCP_HINT()}>
          <McpRows settings={props.settings} />
        </Group>
        </If>
        <If when={on("claude")}>
        <Group title={L("AI accounts", "AI 账号")} hint={ACCOUNTS_HINT()}>
          <MachineAccounts hub={props.hub} prefs={props.prefs} hosts={() => props.settings.hosts()} settings={props.settings}
            refresh={{ busy: () => props.settings.quotaBusy(), run: () => void props.settings.refreshQuota() }} />
        </Group>
        </If>
        <If when={on("models")}>
          <FallbackSettings settings={props.settings} Wrap={Group} wide={props.wide} />
        </If>
        <If when={on("slack")}>
          <SlackSettings hub={props.hub} settings={props.settings} Wrap={Group} />
        </If>
        <If when={on("discord")}>
          <DiscordSettings settings={props.settings} Wrap={Group} />
        </If>
        <If when={on("github")}>
          <GithubSettings hub={props.hub} settings={props.settings} Wrap={Group} />
        </If>
        <If when={on("mcp")}>
        <Group title={L("Keys", "密钥")} hint={SECRETS_HINT()}>
          <SecretRows settings={props.settings} />
        </Group>
        </If>
        <If when={on("terminal")}>
        <Group title={L("Remote terminal", "远程终端")} hint={TERM_HINT()}>
          <TermFontChoices term={props.term} />
        </Group>
        <Group title={L("Font size", "字号")}>
          <TermFontSize term={props.term} />
        </Group>
        </If>
        <If when={on("storage")}>
        <Group title={L("Image retention", "图片保留")} hint={MEDIA_HINT()}>
          <MediaDaysChoices settings={props.settings} />
        </Group>
        </If>
        <If when={on("version")}>
        <Group title={L("Version", "版本")} hint={L("The code each machine runs.", "每台机器运行的代码。")}>
          <VersionRows hub={props.hub} onMachine={props.onMachine} />
        </Group>
        </If>
        <If when={on("rules")}>
        <Group title={L("Memory", "记忆")} hint={L("The rules the team works by, your preferences, member profiles and past decisions. Read-only.", "团队做事依据的规则、你的偏好、成员档案和决策先例。只读。")}>
          <SetRow first label={L("View rules & memory", "查看规则与记忆")} chevron onPress={props.onRules} testID="settings-rules" />
        </Group>
        </If>
        <If when={on("account")}>
        <Group title={L("Language", "语言")}>
          <LangChoices prefs={props.prefs} />
        </Group>
        <Group title={L("Account", "账号与连接")} hint={L("You stay signed in on this device and reconnect automatically next time.", "登录状态保存在这台设备上，下次打开自动连接。")}>
          <View style={{ flexDirection: props.wide ? "row" : "column", alignItems: props.wide ? "center" : "stretch", gap: 10, paddingHorizontal: 14, paddingVertical: 11 }}>
            <View style={{ flex: props.wide ? 1 : undefined, flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Indicator status={props.hub.conn() === "live" ? "online" : props.hub.conn() === "unauthorized" || props.hub.conn() === "blocked" ? "error" : "waiting"} />
              <Text testID="account-url" style={{ flex: 1, fontSize: 14, color: colors.text, numberOfLines: 1 }}>{props.prefs.hostText(props.hub.cfg.url)}</Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button label={demoLabel(props.hub.cfg)} variant="outline" onPress={() => void toggleDemo(props.hub.cfg, props.onSwitchHub)} testID="switch-demo" />
              <Button label={L("Sign out", "退出登录")} variant="danger" onPress={props.onDisconnect} testID="logout" />
            </View>
          </View>
        </Group>
        <Group title={L("IP allow-list", "IP 白名单")} hint={ALLOW_HINT()}>
          <AllowIpRows hub={props.hub} prefs={props.prefs} />
        </Group>
        <Group title={L("Privacy", "隐私")} hint={L("Server addresses, emails and IPs show as **** while this is off, so screenshots and screen sharing stay safe.", "关闭时，服务器地址、邮箱和 IP 都显示为 ****，截图或共享屏幕时不会泄露。")}>
          <SettingsItem first style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text style={{ flex: 1, fontSize: 14.5, color: colors.text }}>{L("Show addresses and emails", "显示地址和邮箱")}</Text>
            <PrivateSwitch prefs={props.prefs} />
          </SettingsItem>
        </Group>
        </If>
      </View>
    </Scroll>
    </View>
  );
}
