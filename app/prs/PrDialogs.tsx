import { Text, View, type Signal } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Button, colors, Input, isDark, Switch } from "../ui";
import { FormDialog } from "../ui/form-dialog";
import { L } from "../i18n";
import { shortRepoName, type PrItem, type PrMergeMethod } from "../prs";

export function PrDialogs(props: {
  pr: () => PrItem;
  busyOp: () => string | null;
  mergeConfirmOpen: Signal<boolean>;
  mergeSubjectDraft: Signal<string>;
  mergeBodyDraft: Signal<string>;
  mergeMethod: () => PrMergeMethod;
  editTitleOpen: Signal<boolean>;
  editTitleDraft: Signal<string>;
  overrideOpen: Signal<boolean>;
  overrideTarget: Signal<"approved" | "changes_requested">;
  overrideReason: Signal<string>;
  overrideDispatch: Signal<boolean>;
  customOpen: Signal<boolean>;
  customNote: Signal<string>;
  onMerge: (pr: PrItem, opts: { subject: string; body: string }) => void;
  onEditTitle: (pr: PrItem) => void;
  onOverride: (pr: PrItem) => void;
  onCustomSubmit: () => void;
}) {
  const pr = props.pr;
  return (
    <>
      <FormDialog
        testID="pr-merge-confirm"
        open={props.mergeConfirmOpen()}
        onClose={() => props.mergeConfirmOpen.set(false)}
        width={560}
        title={L("Confirm merge", "确认合并")}
        footer={
          <>
            <Button
              testID="pr-merge-confirm-btn"
              pill
              variant="success"
              label={
                props.mergeMethod() === "squash"
                  ? L("Confirm squash and merge", "确认 Squash 合并")
                  : props.mergeMethod() === "rebase"
                    ? L("Confirm rebase and merge", "确认 Rebase 合并")
                    : L("Confirm merge", "确认合并")
              }
              loading={props.busyOp() === "merge"}
              disabled={!props.mergeSubjectDraft().trim() || !!props.busyOp()}
              onPress={() => props.onMerge(pr(), { subject: props.mergeSubjectDraft(), body: props.mergeBodyDraft() })}
            />
            <Button variant="secondary" pill label={L("Cancel", "取消")} onPress={() => props.mergeConfirmOpen.set(false)} />
          </>
        }
      >
        <View style={{ gap: 16 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
              {L("Commit message", "提交标题")}
            </Text>
            <View
              style={{
                borderRadius: 10,
                borderCurve: "continuous",
                backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                paddingHorizontal: 12,
                height: 36,
                justifyContent: "center",
              }}
            >
              <BaseInput
                testID="pr-merge-subject-input"
                value={props.mergeSubjectDraft()}
                placeholder={pr().title}
                autoCorrect={false}
                class="placeholder:text-faint"
                onChange={({ value }) => props.mergeSubjectDraft.set(value)}
                style={{
                  height: 36,
                  paddingHorizontal: 0,
                  paddingVertical: 0,
                  borderWidth: 0,
                  backgroundColor: "transparent",
                  color: colors.text,
                  fontSize: 13.5,
                }}
              />
            </View>
          </View>

          <If when={props.mergeMethod() !== "rebase"}>
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                {L("Extended description", "详细说明")}
              </Text>
              <View
                style={{
                  borderRadius: 10,
                  borderCurve: "continuous",
                  backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                }}
              >
                <BaseInput
                  testID="pr-merge-body-input"
                  multiline
                  value={props.mergeBodyDraft()}
                  placeholder={L("Add an optional extended description…", "可选的提交详细说明…")}
                  class="placeholder:text-faint"
                  onChange={({ value }) => props.mergeBodyDraft.set(value)}
                  style={{
                    minHeight: 112,
                    maxHeight: 200,
                    paddingHorizontal: 0,
                    paddingVertical: 0,
                    borderWidth: 0,
                    backgroundColor: "transparent",
                    color: colors.text,
                    fontSize: 13.5,
                    lineHeight: 20,
                  }}
                />
              </View>
            </View>
          </If>
        </View>
      </FormDialog>

      <FormDialog
        testID="pr-edit-title-dialog"
        open={props.editTitleOpen()}
        onClose={() => props.editTitleOpen.set(false)}
        width={480}
        title={L(`Edit title · #${pr().number}`, `修改标题 · #${pr().number}`)}
        footer={
          <>
            <View style={{ flex: 1 }} />
            <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => props.editTitleOpen.set(false)} />
            <Button
              testID="pr-edit-title-save"
              pill
              variant="primary"
              label={L("Save", "保存")}
              loading={props.busyOp() === "title"}
              disabled={!props.editTitleDraft().trim() || !!props.busyOp()}
              onPress={() => props.onEditTitle(pr())}
            />
          </>
        }
      >
        <View
          style={{
            borderRadius: 10,
            borderCurve: "continuous",
            backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
            paddingHorizontal: 12,
            paddingVertical: 10,
          }}
        >
          <BaseInput
            testID="pr-edit-title-input"
            multiline
            value={props.editTitleDraft()}
            autoCorrect={false}
            class="placeholder:text-faint"
            onChange={({ value }) => props.editTitleDraft.set(value)}
            onSubmit={() => props.onEditTitle(pr())}
            placeholder={L("Pull request title…", "输入 PR 标题…")}
            style={{
              minHeight: 54,
              maxHeight: 120,
              paddingHorizontal: 0,
              paddingVertical: 0,
              borderWidth: 0,
              backgroundColor: "transparent",
              color: colors.text,
              fontSize: 13.5,
              lineHeight: 20,
            }}
          />
        </View>
      </FormDialog>

      <FormDialog
        testID="pr-override-dialog"
        open={props.overrideOpen()}
        onClose={() => props.overrideOpen.set(false)}
        width={440}
        title={L(`Override review · #${pr().number}`, `改判评审状态 · #${pr().number}`)}
        footer={
          <>
            <View style={{ flex: 1 }} />
            <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => props.overrideOpen.set(false)} />
            <Button
              testID="pr-override-confirm"
              pill
              variant={props.overrideTarget() === "approved" ? "success" : "primary"}
              label={L("Apply", "确认改判")}
              onPress={() => props.onOverride(pr())}
            />
          </>
        }
      >
        <View style={{ gap: 14 }}>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button
              grow
              pill
              variant={props.overrideTarget() === "changes_requested" ? "danger" : "secondary"}
              label={L("Request Changes", "需要修改")}
              onPress={() => props.overrideTarget.set("changes_requested")}
            />
            <Button
              grow
              pill
              variant={props.overrideTarget() === "approved" ? "success" : "secondary"}
              label={L("Approved", "已通过")}
              onPress={() => props.overrideTarget.set("approved")}
            />
          </View>
          <Input
            testID="pr-override-reason"
            value={props.overrideReason()}
            onChange={props.overrideReason.set}
            placeholder={L("Reason (e.g. perf regression, API needs simplification)…", "原因（如：性能回退、Public API 需简化）…")}
          />
          <If when={props.overrideTarget() === "changes_requested"}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <Text style={{ flex: 1, fontSize: 13, color: colors.muted }}>
                {L("Also ask an agent to fix this", "同时派 Agent 按此原因跟进修改")}
              </Text>
              <Switch
                checked={props.overrideDispatch()}
                onChange={props.overrideDispatch.set}
                label={L("Dispatch agent to fix", "同时派 Agent 跟进修改")}
              />
            </View>
          </If>
        </View>
      </FormDialog>

      <FormDialog
        testID="pr-custom-dialog"
        open={props.customOpen()}
        onClose={() => props.customOpen.set(false)}
        width={440}
        title={L(`Instruct agent · ${shortRepoName(pr().repo)}#${pr().number}`, `给 Agent 下达指令 · ${shortRepoName(pr().repo)}#${pr().number}`)}
        footer={
          <>
            <View style={{ flex: 1 }} />
            <Button variant="ghost" pill label={L("Cancel", "取消")} onPress={() => props.customOpen.set(false)} />
            <Button
              testID="pr-custom-submit"
              variant="primary"
              pill
              disabled={!props.customNote().trim() || !!props.busyOp()}
              label={L("Dispatch", "派发任务")}
              onPress={props.onCustomSubmit}
            />
          </>
        }
      >
        <Input
          testID="pr-custom-input"
          value={props.customNote()}
          onChange={props.customNote.set}
          placeholder={L("What should the agent do on this PR?", "告诉 Agent 需要对这个 PR 做什么…")}
        />
      </FormDialog>
    </>
  );
}
