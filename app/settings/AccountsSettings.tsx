import { cleanup, effect, openUrl, signal, Text, untracked, View } from "nsh";
import { Badge, Button, colors, Icon, Input as TextField, Separator, Switch } from "../ui";
import { L } from "../i18n";
import { dateTimeOf, formatQuotaSummary, timeOf, type HostAccount, type HostInfo } from "../hub";
import type { Hub } from "../net/hub-client";
import type { Prefs } from "../state/prefs";
import type { Settings } from "./settings-store";
import { PrimaryBadge, SetRow } from "./Controls";

const MONO = "monospace";

export const ACCOUNT_STATE = (): Record<string, [string, "neutral" | "warn" | "danger"]> => ({ ok: [L("Available", "可用"), "neutral"], cooldown: [L("Cooling down", "冷却中"), "warn"], login: [L("Sign-in needed", "需要登录"), "danger"], off: [L("Paused", "已暂停"), "neutral"] });
/** A CLI's display name. */
export const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", devin: "Devin", agy: "Antigravity" };
export const cliName = (cli: string) => CLI_NAMES[cli] ?? cli;

export const ACCOUNTS_HINT = () => L(
  "Each machine signs in to each AI CLI with that machine's own login: Claude, Codex, OpenCode, Devin and Antigravity each use what is configured on the machine (including a local API key or gateway). Turn a CLI off on a machine to stop scheduling it there. Use Log in to sign a machine's CLI in from here when it needs a login or you want to switch the account. Claude quota updates passively during runs; use Refresh remaining quota for an on-demand check (no background polling). Cross-CLI fallback order and models for Chat, Execution, Planner, and Judge live in Models & fallback.",
  "每台机器上的每个 AI CLI 都使用这台机器自己的登录：Claude、Codex、OpenCode、Devin 和 Antigravity 都直接使用本机已有的登录（包括本机配置的 API Key 或网关）。关闭某台机器上的某个 CLI 后，任务不会再派给它。需要登录或想换账号时，点「登录」从 App 直接完成。Claude 额度会在运行时自动记录；其他或最新余额可手动点「刷新剩余额度」按需查询（不做后台轮询）。聊天助手、任务执行、任务规划与决策裁判的跨 CLI 回退顺序和模型，请在「模型与回退」里配置。",
);

export function MachineAccountRow(props: {
  hub: Hub;
  prefs: Prefs;
  host: string;
  a: () => HostAccount;
  checked: () => boolean;
  onToggle: (next: boolean) => void;
}) {
  const busy = signal(false), waiting = signal(false), code = signal(""), note = signal("");
  const timers: ReturnType<typeof setTimeout>[] = [];
  cleanup(() => { for (const t of timers) clearTimeout(t); });
  effect(() => { const l = props.a().login; if (l) waiting.set(false); });
  const post = async (action: "start" | "code" | "cancel", extra: Record<string, unknown> = {}) => {
    const r = await props.hub.api("POST", "/api/fleet/login", { host: props.host, cli: props.a().cli, action, ...extra });
    if (!r.ok) note.set(String(r.data.error ?? L(`Couldn’t ${action} the login (${r.status})`, `登录操作（${action}）失败（${r.status}）`)));
    return r.ok;
  };
  const start = async () => {
    if (busy() || waiting() || props.a().login) return;
    busy.set(true); note.set("");
    const ok = await post("start");
    busy.set(false);
    if (ok) {
      waiting.set(true);
      timers.push(setTimeout(() => waiting.set(false), 120_000));
    }
  };
  const submit = async () => {
    const l = props.a().login, c = untracked(code).trim();
    if (!l || !c || busy()) return;
    busy.set(true); note.set("");
    const ok = await post("code", { id: l.id, code: c });
    busy.set(false);
    if (ok) code.set("");
  };
  const cancel = async () => {
    if (busy()) return;
    busy.set(true); note.set("");
    const l = props.a().login;
    await post("cancel", l ? { id: l.id } : {});
    busy.set(false);
    waiting.set(false);
  };
  const state = () => props.a().state;
  const quota = () => formatQuotaSummary(props.a().quota);
  const toneColor = (tone: string) => tone === "danger" ? colors.danger : tone === "warn" ? colors.warn : colors.faint;
  const loginLabel = () => props.a().identity ? L("Log in again", "重新登录") : L("Log in", "登录");
  const cancelButton = (id: string) => <Button testID={id} size="sm" variant="secondary" label={L("Cancel", "取消")} disabled={busy()} onPress={() => void cancel()} />;
  return (
    <View testID={`account-${props.host}-${props.a().cli}`} style={{ gap: 5, paddingHorizontal: 12, paddingVertical: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{cliName(props.a().cli)}</Text>
        <View testID={`account-state-${props.host}-${props.a().cli}`}>
          <Badge label={`${ACCOUNT_STATE()[state()]?.[0] ?? state()}${props.a().until ? L(` until ${dateTimeOf(props.a().until!)}`, ` 至 ${dateTimeOf(props.a().until!)}`) : ""}`} variant={ACCOUNT_STATE()[state()]?.[1] ?? "neutral"} />
        </View>
        <Switch testID={`account-enabled-${props.host}-${props.a().cli}`} label={cliName(props.a().cli)} checked={props.checked()} disabled={busy()} onChange={props.onToggle} />
      </View>
      <Text testID={`account-identity-${props.host}-${props.a().cli}`} style={{ userSelect: "text", fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>
        {[props.a().identity ? (props.a().identity!.includes("@") ? props.prefs.priv(props.a().identity!) : props.a().identity) : "", props.a().model].filter(Boolean).join(" · ")}
      </Text>
      <If when={quota()}>
        {(() => {
          const q = () => quota()!;
          return <Text testID={`account-quota-${props.host}-${props.a().cli}`} style={{ fontSize: 12, color: toneColor(q().tone), fontVariant: ["tabular-nums"], numberOfLines: 2 }}>{q().text}</Text>;
        })()}
      </If>
      <If when={(props.a().cooling_models ?? []).length > 0}>
        <Text style={{ fontSize: 12, color: colors.warn, fontVariant: ["tabular-nums"], numberOfLines: 2 }}>
          {(props.a().cooling_models ?? []).map((m) => L(`${m.model} cooling until ${timeOf(m.until)}`, `${m.model} 冷却至 ${timeOf(m.until)}`)).join(" · ")}
        </Text>
      </If>
      <If when={props.a().login_error}>
        <Text testID={`account-login-error-${props.host}-${props.a().cli}`} style={{ fontSize: 12.5, color: colors.danger }}>{props.a().login_error}</Text>
      </If>
      <If when={props.a().login} else={
        <If when={waiting() && !props.a().login_error} else={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Button testID={`account-login-${props.host}-${props.a().cli}`} size="sm" variant="secondary" label={loginLabel()} disabled={busy()} onPress={() => void start()} />
          </View>
        }>
          <View testID={`account-login-waiting-${props.host}-${props.a().cli}`} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ flex: 1, fontSize: 12.5, color: colors.muted }}>{L(`Waiting for ${props.host}… (up to about 1–2 minutes)`, `等待 ${props.host} 响应…（最多约 1–2 分钟）`)}</Text>
            {cancelButton(`account-login-cancel-${props.host}-${props.a().cli}`)}
          </View>
        </If>
      }>
        {(() => {
          const l = () => props.a().login;
          return (
            <View testID={`account-login-panel-${props.host}-${props.a().cli}`} style={{ gap: 7, marginTop: 4 }}>
              <Text style={{ fontSize: 13, color: colors.muted }}>
                {l()?.url ? L("Finish signing in with this link:", "请打开下面的链接完成登录：") : L("Waiting for the sign-in link…", "等待登录链接…")}
              </Text>
              <If when={l()?.url}>
                <Text testID={`account-login-link-${props.host}-${props.a().cli}`}
                  onPress={() => { const u = l()?.url; if (u) void openUrl(u).catch(() => {}); }}
                  style={{ fontSize: 13, color: colors.info, userSelect: "text", textDecorationLine: "underline" }}>{l()?.url}</Text>
              </If>
              <If when={l()?.code}>
                <Text testID={`account-login-code-value-${props.host}-${props.a().cli}`} style={{ fontFamily: MONO, fontSize: 13, color: colors.text, userSelect: "text" }}>{L(`Device code: ${l()?.code}`, `设备码：${l()?.code}`)}</Text>
              </If>
              <If when={l()?.needs_code}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <TextField testID={`account-login-code-${props.host}-${props.a().cli}`} value={code()} onChange={(v) => { code.set(v); note.set(""); }}
                    placeholder={L("Paste the authorization code", "粘贴页面给出的授权码")} onSubmit={() => void submit()} style={{ flex: 1, minWidth: 0 }} />
                  <Button testID={`account-login-submit-${props.host}-${props.a().cli}`} size="sm" variant="primary" label={L("Submit", "提交")} disabled={busy()} onPress={() => void submit()} />
                </View>
              </If>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {cancelButton(`account-login-cancel-${props.host}-${props.a().cli}`)}
              </View>
            </View>
          );
        })()}
      </If>
      <If when={note()}>
        <Text testID={`account-login-note-${props.host}-${props.a().cli}`} style={{ fontSize: 12.5, color: colors.danger }}>{note()}</Text>
      </If>
    </View>
  );
}

/** One block per online machine: its installed CLIs with their switches, identities, states, quotas and login actions. */
export function MachineAccounts(props: {
  hub: Hub;
  prefs: Prefs;
  hosts: () => HostInfo[];
  /** Show each machine's name above its rows (off on the machine's own page). */
  showHost?: boolean;
  settings?: Settings;
  refresh?: { busy: () => boolean; run: () => void };
}) {
  const override = signal<Record<string, boolean>>({});
  const error = signal("");
  const hostClis = (host: string): string[] | undefined => {
    const cur = props.settings?.view()?.current as { fleet?: { host_clis?: Record<string, unknown> } } | undefined;
    const v = cur?.fleet?.host_clis?.[host];
    return Array.isArray(v) ? v.map(String) : undefined;
  };
  const isChecked = (host: string, a: HostAccount) => {
    const ov = override()[`${host}|${a.cli}`];
    if (ov !== undefined) return ov;
    const arr = hostClis(host);
    return arr ? arr.includes(a.cli) : a.enabled !== false;
  };
  const toggle = async (host: string, accounts: HostAccount[], cli: string, next: boolean) => {
    error.set("");
    const key = (c: string) => `${host}|${c}`;
    const installed = accounts.map((a) => a.cli);
    const isOn = (c: string) => {
      const acct = accounts.find((a) => a.cli === c);
      return acct ? isChecked(host, acct) : false;
    };
    const enabled = installed.filter(isOn);
    const nextList = installed.filter((c) => next ? (enabled.includes(c) || c === cli) : (enabled.includes(c) && c !== cli));
    override.update((o) => ({ ...o, [key(cli)]: next }));
    try {
      const patch = { fleet: { host_clis: { [host]: nextList } } };
      if (props.settings) await props.settings.save(patch); else await props.hub.settings(patch);
    } catch (e) {
      if (!props.settings) error.set(String((e as Error)?.message ?? e));
    } finally {
      override.update((o) => { const n = { ...o }; delete n[key(cli)]; return n; });
    }
  };
  const hosts = () => props.hosts();
  return (
    <View style={{ gap: 14 }}>
      <Each of={hosts()} key={(h) => h.host}>
        {(h, i) => (
          <View testID={`machine-accounts-${h().host}`} style={{ gap: 2 }}>
            <If when={i() > 0}><Separator top inset={12} /></If>
            <If when={props.showHost !== false}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6 }}>
                <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{h().host}</Text>
                <If when={h().primary}><PrimaryBadge host={h().host} /></If>
              </View>
            </If>
            <If when={(h().accounts ?? []).length} else={<Text style={{ paddingHorizontal: 12, paddingVertical: 8, fontSize: 13, color: colors.faint }}>{L("No AI CLI installed on this machine.", "这台机器还没有安装 AI CLI。")}</Text>}>
              <Each of={h().accounts ?? []} key={(a) => a.cli}>
                {(a) => <MachineAccountRow hub={props.hub} prefs={props.prefs} host={h().host} a={a}
                  checked={() => isChecked(h().host, a())}
                  onToggle={(next) => void toggle(h().host, h().accounts ?? [], a().cli, next)} />}
              </Each>
            </If>
          </View>
        )}
      </Each>
      <If when={props.refresh}>
        <SetRow
          label={props.refresh!.busy() ? L("Refreshing quota…", "正在刷新额度…") : L("Refresh remaining quota", "刷新剩余额度")}
          tone="accent"
          disabled={props.refresh!.busy()}
          leading={<Icon name="refresh" size={16} tint={props.refresh!.busy() ? colors.faint : colors.info} />}
          onPress={() => props.refresh!.run()}
          testID="account-refresh-quota"
        />
      </If>
      <If when={error()}>
        <Text testID="accounts-error" style={{ paddingHorizontal: 12, fontSize: 13, color: colors.danger }}>{error()}</Text>
      </If>
    </View>
  );
}
