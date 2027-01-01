import { Text, signal } from "nsh";
import { Badge, colors, SettingsItem } from "../ui";
import { L } from "../i18n";
import type { Hub } from "../net/hub-client";
import type { Prefs } from "../state/prefs";
import { SetRow } from "./Controls";

const MONO = "monospace";

export const ALLOW_HINT = () => L(
  "Only these networks can open Noop (the app, the web page and the machines). This list is read-only here: set it on the machine where you deploy the Worker with `wrangler secret put HUB_ALLOW_IPS`, then redeploy. A range such as 1.2.3.0/24 covers a whole network; phones on mobile data often change IPv6 addresses, so add their /64.",
  "只有这些网络能打开 Noop（客户端、网页和各台机器）。这里只读：在部署 Worker 的机器上运行 `wrangler secret put HUB_ALLOW_IPS` 设置，然后重新部署。可以写网段，如 1.2.3.0/24；手机流量的 IPv6 地址常变，写它的 /64 网段。",
);

export type AllowView = { entries: { value: string; mine: boolean }[]; on: boolean; ip: string; machines?: string[] };

/** The Worker's IP allow-list (HUB_ALLOW_IPS), read-only: set it with `wrangler secret put` and redeploy. */
export function AllowIpRows(props: { hub: Hub; prefs: Prefs }) {
  const view = signal<AllowView | null>(null);
  void props.hub.api("GET", "/api/allow-ips").then((r) => {
    if (r.ok && Array.isArray(r.data.entries)) view.set(r.data as unknown as AllowView);
  }).catch(() => {});
  const list = () => (view()?.entries ?? []).map((e) => e.value);
  const mine = (v: string) => (view()?.entries ?? []).some((e) => e.value === v && e.mine);
  return (
    <>
      <If when={view() && !list().length}>
        <SetRow first label={L("Off", "未开启")} detail={L("Any network can open the login page.", "任何网络都能打开登录页。")} testID="allow-off" />
      </If>
      <Each of={list()} key={(v) => v}>
        {(v, i) => (
          <SettingsItem first={i() === 0} testID={`allow-row-${v()}`} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ flex: 1, minWidth: 0, fontFamily: MONO, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{props.prefs.priv(v())}</Text>
            <If when={mine(v())}>
              <Badge label={L("This device", "本设备")} variant="info" />
            </If>
          </SettingsItem>
        )}
      </Each>
      <SetRow
        first={!list().length}
        label={L("Read-only", "只读")}
        detail={L("Run `wrangler secret put HUB_ALLOW_IPS` on the machine where you deploy the Worker, then redeploy.", "在部署 Worker 的机器上运行 `wrangler secret put HUB_ALLOW_IPS`，然后重新部署。")}
        below={<Text testID="allow-note" style={{ fontSize: 13, lineHeight: 18, color: colors.muted, userSelect: "text" }}>{L("To add this device's IP or any range, set the secret with `wrangler secret put HUB_ALLOW_IPS`, then redeploy the Worker.", "要添加这台设备的 IP 或其他网段，请用 `wrangler secret put HUB_ALLOW_IPS` 设置密钥，然后重新部署 Worker。")}</Text>}
        testID="allow-readonly"
      />
    </>
  );
}
