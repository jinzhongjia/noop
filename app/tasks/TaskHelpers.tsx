import { signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { alpha, colors, Icon, radius, Spinner } from "../ui";
import { L } from "../i18n";
import { mediaUrl } from "../hub";
import type { Hub } from "../net/hub-client";
import { attachmentName, isDoc } from "../files";
import { firstLine } from "../markdown/Rich";
import { DocAttachment, type Docs } from "../docs/DocReader";
import { FileAttachment } from "../media/Attachments";
import { clock } from "./task-meta";

export { taskOf } from "./task-meta";

/** A small section label on the task page: a quiet uppercase-weight title, an optional count or detail, and, when it
 * folds a section, a chevron that turns with it. The whole row is the hit target. */
export function SectionHead(props: { label: string; detail?: string; count?: number; open?: boolean; onPress?: () => void; testID?: string }) {
  const foldable = () => props.onPress !== undefined;
  return (
    <View testID={props.testID} role={foldable() ? "button" : undefined} accessibilityState={foldable() ? { expanded: !!props.open } : undefined}
      onPress={props.onPress} hoverStyle={foldable() ? { opacity: 0.8 } : undefined}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", paddingVertical: 2, cursor: foldable() ? "pointer" : undefined }}>
      <Text style={{ fontSize: 12, fontWeight: "600", letterSpacing: 0.3, color: colors.muted }}>{props.label}</Text>
      <If when={props.count}><Text style={{ fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{String(props.count)}</Text></If>
      <If when={props.detail}><Text style={{ fontSize: 12, color: colors.faint }}>{"· " + props.detail}</Text></If>
      <If when={foldable()}>
        <View style={{ transform: [{ rotate: props.open ? "0deg" : "-90deg" }] }}><Icon name="chevron-down" size={11} tint={colors.faint} /></View>
      </If>
    </View>
  );
}

/** A task's reports and files under a small head, hung off a thin rail on the left like a task's own outputs; a report
 * opens in the reader, a file opens itself. Three at most, the rest behind "Show all". */
/** The head's "Decisions & updates": each question the task asked, a time, and what the owner chose (or that it waits),
 *  then where the last run ended. A small mark tells answered, waiting and ignored apart by shape, not only by color. */
export function TaskDecisions(props: { items: { ref: string; ts: string; question: string; answer: string | null; ignored: boolean }[]; result: { ts: string; status: string; summary: string } | null; pending: (ref: string) => boolean }) {
  const row = (mark: JSX.Element, time: string, title: string, detail: string, tint: string, testID: string) => (
    <View testID={testID} style={{ flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
      <View style={{ width: 16, height: 20, alignItems: "center", justifyContent: "center" }}>{mark}</View>
      <View style={{ flexShrink: 1, minWidth: 0, flexGrow: 1, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text style={{ flexShrink: 1, minWidth: 0, flexGrow: 1, fontSize: 13.5, lineHeight: 20, color: colors.text }}>{title}</Text>
          <Text style={{ flexShrink: 0, fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{time}</Text>
        </View>
        <Text style={{ fontSize: 13, lineHeight: 19, color: tint }}>{detail}</Text>
      </View>
    </View>
  );
  const ring = (c: string) => <View style={{ width: 13, height: 13, borderRadius: 7, borderWidth: 1.5, borderColor: c }} />;
  const check = (c: string) => <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: c, alignItems: "center", justifyContent: "center" }}><Icon name="check" size={9} tint="#ffffff" weight={3} /></View>;
  const failed = () => props.result && /fail|error/i.test(props.result.status);
  return (
    <View testID="task-decisions" style={{ marginTop: 18, gap: 8 }}>
      <SectionHead label={L("Decisions & updates", "决定与更新")} count={props.items.length} />
      <View style={{ gap: 10 }}>
        <Each of={props.items}>
          {(d) => d().answer === null
            ? row(ring(colors.warn), clock(d().ts), d().question, props.pending(d().ref) ? L(`${d().ref} · Needs your decision`, `${d().ref} · 等你决定`) : d().ref, colors.warn, "task-decision")
            : row(d().ignored ? ring(colors.faint) : check(colors.up), clock(d().ts), d().question, `${d().ref} · ${d().answer}`, colors.muted, "task-decision")}
        </Each>
        <If when={props.result}>
          {(r) => row(failed() ? <Icon name="close" size={12} tint={colors.danger} weight={2.5} /> : check(colors.muted), clock(r().ts), L("Result", "结果"), firstLine(r().summary), failed() ? colors.danger : colors.muted, "task-result")}
        </If>
      </View>
    </View>
  );
}

export function TaskOutputs(props: { hub: Hub; paths: string[]; docs: Docs }) {
  const all = signal(false);
  const shown = () => (all() ? props.paths : props.paths.slice(0, 3));
  return (
    <View testID="task-outputs" style={{ marginTop: 18, gap: 8 }}>
      <SectionHead label={L("Outputs", "产物")} count={props.paths.length} />
      <View style={{ gap: 6, paddingLeft: 12, borderLeftWidth: 1.5, borderLeftColor: alpha(colors.text, 0.1), marginLeft: 4 }}>
        <Each of={shown()}>
          {(p) => {
            const src = mediaUrl(props.hub.cfg.url, props.hub.cfg.token, p());
            return isDoc(p()) ? <DocAttachment testID="task-output" src={src} name={attachmentName(p())} docs={props.docs} /> : <FileAttachment testID="task-output" src={src} name={attachmentName(p())} />;
          }}
        </Each>
        <If when={props.paths.length > 3 && !all()}>
          <View testID="task-outputs-more" role="button" onPress={() => all.set(true)} hoverStyle={{ opacity: 0.8 }} style={{ alignSelf: "flex-start", paddingVertical: 2, cursor: "pointer" }}>
            <Text style={{ fontSize: 12.5, color: colors.muted }}>{L(`Show all ${props.paths.length}`, `显示全部 ${props.paths.length} 个`)}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

/** The running agent's plan as a checklist: a filled check when done, a spinner on the step in progress, an empty ring
 * for what is still ahead. A count above it says how far along the run is. */
export function PlanList(props: { items: { text: string; state: "done" | "active" | "todo" }[] }) {
  const done = () => props.items.filter((i) => i.state === "done").length;
  return (
    <View testID="task-plan" style={{ marginTop: 14, paddingHorizontal: 14, paddingVertical: 12, gap: 8, borderRadius: radius.inset, backgroundColor: colors.inset }}>
      <SectionHead label={L("Plan", "计划")} detail={L(`${done()} of ${props.items.length} done`, `已完成 ${done()}/${props.items.length}`)} />
      <Each of={props.items}>
        {(it) => (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
            <View style={{ width: 16, height: 20, alignItems: "center", justifyContent: "center" }}>
              <If when={it().state === "active"} else={
                <If when={it().state === "done"} else={<View style={{ width: 13, height: 13, borderRadius: 7, borderWidth: 1.5, borderColor: colors.faint }} />}>
                  <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: colors.up, alignItems: "center", justifyContent: "center" }}><Icon name="check" size={9} tint="#ffffff" weight={3} /></View>
                </If>
              }>
                <Spinner size={13} tint={colors.accent} />
              </If>
            </View>
            <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 13.5, lineHeight: 20,
              color: it().state === "active" ? colors.text : colors.muted, fontWeight: it().state === "active" ? "500" : "400" }}>{it().text}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
