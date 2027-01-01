import { signal, Text, View } from "nsh";
import { alpha, Badge, cardEdge, colors, corner, fill, Icon, isDark, seeThrough } from "../ui";
import { L } from "../i18n";
import { type SecurityAlert } from "../hub";
import { Rich, chipText, type RichEnv } from "../markdown/Rich";

const MONO = "monospace";

/** A server security alert in a shape the card can draw; anything else falls back to its text. */
export const isSecurity = (s: unknown): s is SecurityAlert =>
  !!s && typeof s === "object" && typeof (s as SecurityAlert).title === "string" && Array.isArray((s as SecurityAlert).facts) && Array.isArray((s as SecurityAlert).advice);

/** A security alert (a new login, a wrong 2FA code, a lockout): its facts in rows, the raw User-Agent on request, what to do. */
export function SecurityCard(props: { id: string; alert: SecurityAlert; env: RichEnv }) {
  const a = props.alert;
  const info = a.level === "info";
  const tone = () => (a.level === "danger" ? colors.danger : a.level === "warn" ? colors.warn : colors.info);
  const badgeVariant = a.level === "danger" ? "danger" : a.level === "warn" ? "warn" : "info";
  const badgeLabel = () => (a.level === "danger" ? L("Alert", "高危警报") : a.level === "warn" ? L("Warning", "安全警告") : L("Security", "安全提醒"));
  const edgeColor = () => (info ? cardEdge() : alpha(tone(), isDark() ? 0.28 : 0.22));
  const dividerColor = () => (info ? cardEdge() : alpha(tone(), isDark() ? 0.2 : 0.14));
  const showUa = signal(false);
  const isDevice = (k: string) => k === "Device" || k === "设备";
  const isIp = (k: string) => k === "IP";
  return (
    <View
      selectable
      testID={`security-${props.id}`}
      style={{
        marginTop: 6,
        width: "100%",
        maxWidth: 460,
        borderRadius: corner.group,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: edgeColor(),
        backgroundColor: seeThrough(colors.surface),
        boxShadow: isDark() ? "0 1px 2px rgba(0,0,0,0.22)" : "0 1px 3px rgba(0,0,0,0.04)",
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 11,
          backgroundColor: alpha(tone(), isDark() ? 0.1 : 0.05),
          borderBottomWidth: 0.5,
          borderBottomColor: dividerColor(),
        }}
      >
        <View
          style={{
            width: 26,
            height: 26,
            borderRadius: 8,
            borderCurve: "continuous",
            backgroundColor: alpha(tone(), isDark() ? 0.2 : 0.14),
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <Icon name={info ? "shield-check" : "shield-alert"} size={15} tint={tone()} />
        </View>
        <Text style={{ flex: 1, minWidth: 0, fontSize: 14.5, lineHeight: 20, fontWeight: "600", color: colors.text }}>{a.title}</Text>
        <Badge label={badgeLabel()} variant={badgeVariant} size="sm" />
      </View>
      <If when={a.lead}>
        <Text style={{ paddingHorizontal: 14, paddingTop: 11, paddingBottom: a.facts.length ? 4 : 11, fontSize: 13.5, lineHeight: 20, color: colors.text }}>{a.lead}</Text>
      </If>
      <If when={a.facts.length}>
        <View style={{ paddingHorizontal: 14, paddingVertical: 4 }}>
          <Each of={a.facts}>
            {(f, i) => (
              <View style={{ paddingVertical: 8, borderTopWidth: i() === 0 ? 0 : 0.5, borderTopColor: cardEdge() }}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
                  <Text style={{ flexShrink: 0, fontSize: 13, lineHeight: 19, color: colors.muted }}>{f()[0]}</Text>
                  <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6, flexWrap: "wrap" }}>
                    <If
                      when={isIp(f()[0])}
                      else={
                        <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 13.5, lineHeight: 19, color: colors.text, textAlign: "right", fontVariant: ["tabular-nums"] }}>{f()[1]}</Text>
                      }
                    >
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: corner.badge,
                          borderCurve: "continuous",
                          backgroundColor: alpha(colors.text, isDark() ? 0.06 : 0.045),
                        }}
                      >
                        <Text style={{ fontFamily: MONO, fontSize: 12.5, lineHeight: 17, color: colors.text }}>{f()[1]}</Text>
                      </View>
                    </If>
                    <If when={isDevice(f()[0]) && a.ua}>
                      <View
                        testID={`security-ua-toggle-${props.id}`}
                        role="button"
                        accessibilityLabel={showUa() ? L("Hide User-Agent", "收起 User-Agent") : L("Show User-Agent", "查看 User-Agent")}
                        onPress={() => showUa.set(!showUa())}
                        hoverStyle={{ backgroundColor: alpha(colors.text, fill.hover) }}
                        activeStyle={{ backgroundColor: alpha(colors.text, fill.press) }}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 2,
                          height: 20,
                          paddingHorizontal: 6,
                          borderRadius: corner.badge,
                          borderCurve: "continuous",
                          backgroundColor: alpha(colors.text, fill.rest),
                          cursor: "pointer",
                        }}
                      >
                        <Text style={{ ...chipText, fontSize: 11.5, lineHeight: 14, fontWeight: "500", color: colors.muted }}>{showUa() ? L("Hide", "收起") : L("Details", "详情")}</Text>
                        <Icon name={showUa() ? "chevron-up" : "chevron-down"} size={11} tint={colors.muted} />
                      </View>
                    </If>
                  </View>
                </View>
                <If when={isDevice(f()[0]) && a.ua && showUa()}>
                  <View
                    style={{
                      marginTop: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: corner.field,
                      borderCurve: "continuous",
                      backgroundColor: colors.inset,
                      borderWidth: 0.5,
                      borderColor: cardEdge(),
                    }}
                  >
                    <Text testID={`security-ua-${props.id}`} style={{ fontFamily: MONO, fontSize: 11.5, lineHeight: 17, color: colors.muted }}>{a.ua}</Text>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={a.advice.length}>
        <View
          style={{
            gap: 4,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 0.5,
            borderTopColor: dividerColor(),
            backgroundColor: info ? alpha(colors.text, isDark() ? 0.025 : 0.02) : alpha(tone(), isDark() ? 0.1 : 0.06),
          }}
        >
          <Each of={a.advice}>{(t) => <Rich env={props.env} text={t()} quiet />}</Each>
        </View>
      </If>
    </View>
  );
}
