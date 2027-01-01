import { CLIENT_VERSION } from "../version";
import { L } from "../i18n";
import type { Hub } from "../net/hub-client";
import { PrimaryBadge, SetRow } from "./Controls";

export function VersionRows(props: { hub: Hub; onMachine?: (host: string) => void }) {
  const hosts = () => props.hub.status()?.hosts ?? [];
  // the Worker's release and commit as "v1.4.6 · abc1234"; either alone when only one was injected at deploy
  const workerLine = () => {
    const w = props.hub.status()?.worker;
    return [w?.version, w?.rev?.slice(0, 7)].filter(Boolean).join(" · ") || undefined;
  };
  return (
    <>
      <SetRow first label={L("This app", "本机客户端")} value={CLIENT_VERSION} testID="version-client" />
      <SetRow label={L("Cloud Worker", "云端 Worker")} value={workerLine() ?? L("Unknown", "未知")} testID="version-worker" />
      <Each of={hosts()} key={(h) => h.host}>
        {(h) => (
          <SetRow
            label={h().host}
            badge={h().primary ? <PrimaryBadge host={h().host} /> : undefined}
            value={h().release ?? h().rev?.slice(0, 7) ?? L("Unknown", "未知")}
            chevron={!!props.onMachine}
            onPress={props.onMachine ? () => props.onMachine!(h().host) : undefined}
            testID={`version-${h().host}`}
          />
        )}
      </Each>
    </>
  );
}
