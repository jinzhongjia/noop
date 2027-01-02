import { Text, View } from "nsh";
import { Input as BaseInput, Dialog } from "nsh/base";
import { L } from "../i18n";
import type { PrItem } from "../prs";
import {
  alpha, Button, CloseButton, colors, FormSheet, Icon, Input, isDark, Segmented, Switch, tints, usesFormSheet,
} from "../ui";
import { fieldBox, fieldHint, prHeld } from "./merge";
import type { PrsController } from "./PrsPage";

export function PrDialogs(props: { c: PrsController; pr: () => PrItem }) {
  const c = props.c;
  const pr = props.pr;
  const held = () => !!c.busyOp() || prHeld(c.bridge, pr().id);
  // what is typed here never reaches GitHub as it is
  const reasonHint = () => (c.overrideTarget() === "approved"
    ? L("Note for the team, not posted on GitHub…", "备注，只给团队看，不发到 GitHub…")
    : L("What to change; an agent words it for the author…", "要改什么，由 Agent 改写后告诉作者…"));
  const titleField = () => (
    <View style={fieldBox()}>
      <BaseInput
        testID="pr-edit-title-input"
        autoFocus={usesFormSheet}
        multiline
        value={c.editTitleDraft()}
        autoCorrect={false}
        class="placeholder:text-faint"
        onChange={({ value }) => c.editTitleDraft.set(value)}
        onSubmit={() => void c.submitEditTitle(pr())}
        placeholder={L("Pull request title…", "输入 PR 标题…")}
        style={{
          minHeight: 54,
          maxHeight: 120,
          paddingHorizontal: 0,
          paddingVertical: 0,
          borderWidth: 0,
          backgroundColor: "transparent",
          color: colors.text,
          fontSize: usesFormSheet ? 16 : 13.5,
          lineHeight: usesFormSheet ? 22 : 20,
        }}
      />
    </View>
  );
  const overrideFields = () => (
    <>
      <If when={!usesFormSheet} else={
        <Segmented fill accessibilityLabel={L("Review", "评审")} value={c.overrideTarget()} onChange={(v) => c.overrideTarget.set(v)}
          options={[{ value: "changes_requested", label: "Request Changes", testID: "pr-override-rc" }, { value: "approved", label: "Approved", testID: "pr-override-approved" }] as const} />
      }>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Button
            grow
            pill
            glass
            variant={c.overrideTarget() === "changes_requested" ? "danger" : "secondary"}
            label="Request Changes"
            onPress={() => c.overrideTarget.set("changes_requested")}
          />
          <Button
            grow
            pill
            glass
            variant={c.overrideTarget() === "approved" ? "success" : "secondary"}
            label="Approved"
            onPress={() => c.overrideTarget.set("approved")}
          />
        </View>
      </If>
      <If when={c.overrideTarget() === "changes_requested" && !!pr().ownerAccepted}>
        <View testID="pr-override-accepted" style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ paddingTop: usesFormSheet ? 3 : 2 }}><Icon name="alert-triangle" size={14} weight={2} tint={colors.warn} /></View>
          <Text style={{ flex: 1, fontSize: usesFormSheet ? 14 : 13, lineHeight: usesFormSheet ? 20 : 18, color: colors.text }}>
            {L(`This commit was approved on your answer to ${pr().ownerAccepted?.id}. Nothing was pushed since.`, `这个提交已按你在 ${pr().ownerAccepted?.id} 的回答通过，之后没有新提交。`)}
          </Text>
        </View>
      </If>
      <If when={usesFormSheet} else={
        <Input
          inputRef={(r) => c.setOverrideReasonInput(r)}
          testID="pr-override-reason"
          value={c.overrideReason()}
          onChange={c.overrideReason.set}
          placeholder={reasonHint()}
        />
      }>
        <BaseInput
          ref={(r) => c.setOverrideReasonInput(r)}
          testID="pr-override-reason"
          value={c.overrideReason()}
          onChange={({ value }) => c.overrideReason.set(value)}
          placeholder={reasonHint()}
          accessibilityLabel={reasonHint()}
          autoComplete="off"
          autoCorrect={false}
          class={fieldHint}
          style={{ ...fieldBox(), minHeight: 48, borderWidth: 0, color: colors.text, fontSize: 16, lineHeight: 22 }}
        />
      </If>
      <If when={c.reasonMissing()}>
        <Text testID="pr-override-no-reason" accessibilityLiveRegion="polite" style={{ fontSize: usesFormSheet ? 14 : 13, lineHeight: usesFormSheet ? 20 : 18, color: colors.warn }}>
          {c.overrideDispatch()
            ? L("No reason yet. One sentence is enough, or the agent has to ask you. Press again to go on without it.", "还没写原因。写一句就行，否则 Agent 还得回来问你。不想写就再点一次。")
            : L("No reason yet, so the author will not know what to change. Press again to go on without it.", "还没写原因，作者会不知道要改什么。不想写就再点一次。")}
        </Text>
      </If>
      <If when={c.overrideTarget() === "changes_requested"}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ flex: 1, fontSize: usesFormSheet ? 16 : 13, color: usesFormSheet ? colors.text : colors.muted }}>
            {L("Also ask an agent to fix this", "同时派 Agent 按此原因跟进修改")}
          </Text>
          <Switch
            checked={c.overrideDispatch()}
            onChange={c.overrideDispatch.set}
            label={L("Dispatch agent to fix", "同时派 Agent 跟进修改")}
          />
        </View>
      </If>
    </>
  );

  if (usesFormSheet) return (
    <>
      <FormSheet
        full
        testID="pr-edit-title-dialog"
        open={c.editTitleOpen()}
        onClose={() => c.editTitleOpen.set(false)}
        closeLabel={L("Close", "关闭")}
        closeTestID="pr-edit-title-cancel"
        title={L("Edit title", "修改标题")}
        note={c.feedback()?.tone === "danger" ? c.feedback()!.text : undefined}
        action={{
          testID: "pr-edit-title-save",
          label: L("Save", "保存"),
          loading: c.busyOp() === "title",
          disabled: !c.editTitleDraft().trim() || !!c.busyOp(),
          onPress: () => void c.submitEditTitle(pr()),
        }}
      >
        {titleField()}
      </FormSheet>
      <FormSheet
        testID="pr-override-dialog"
        open={c.overrideOpen()}
        onClose={() => c.overrideOpen.set(false)}
        closeLabel={L("Close", "关闭")}
        closeTestID="pr-override-cancel"
        title={L("Override review", "改判评审状态")}
        action={{
          testID: "pr-override-confirm",
          label: c.reasonMissing() ? L("Skip", "不写") : L("Apply", "确认"),
          tone: c.overrideTarget() === "approved" ? "success" : undefined,
          disabled: held(),
          onPress: () => void c.submitOverride(pr()),
        }}
      >
        {overrideFields()}
      </FormSheet>
    </>
  );

  return (
    <>
      <Dialog
        open={c.editTitleOpen()}
        animation="fade"
        backdropClass="bg-scrim"
        onOpenChange={({ open }) => !open && c.editTitleOpen.set(false)}
        style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
      >
        <View
          testID="pr-edit-title-dialog"
          style={{
            width: "100%", maxWidth: 480, padding: 20, gap: 14, borderRadius: 16, borderCurve: "continuous",
            backgroundColor: colors.popover,
            boxShadow: isDark()
              ? "0 20px 56px rgba(0,0,0,0.58), 0 0 0 0.5px rgba(255,255,255,0.10)"
              : "0 18px 48px rgba(15,23,42,0.16), 0 0 0 0.5px rgba(15,23,42,0.08)",
          }}
        >
          <Text role="header" style={{ fontSize: 15, fontWeight: "600", color: colors.text }}>
            {L(`Edit title · #${pr().number}`, `修改标题 · #${pr().number}`)}
          </Text>
          {titleField()}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="secondary" pill glass label={L("Cancel", "取消")} onPress={() => c.editTitleOpen.set(false)} />
            <Button
              testID="pr-edit-title-save"
              pill
              glass
              variant="primary"
              label={L("Save", "保存")}
              loading={c.busyOp() === "title"}
              disabled={!c.editTitleDraft().trim() || !!c.busyOp()}
              onPress={() => void c.submitEditTitle(pr())}
            />
          </View>
        </View>
      </Dialog>

      <Dialog
        open={c.overrideOpen()}
        animation="fade"
        backdropClass="bg-scrim"
        onOpenChange={({ open }) => !open && c.overrideOpen.set(false)}
        style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
      >
        <View style={{ width: "100%", maxWidth: 440, borderRadius: 16, borderCurve: "continuous", backgroundColor: colors.popover, borderWidth: 1, borderColor: colors.border, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 10, height: 48, borderBottomWidth: 0.5, borderBottomColor: colors.line }}>
            <Text role="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.text }}>
              {L(`Override review · #${pr().number}`, `改判评审状态 · #${pr().number}`)}
            </Text>
            <CloseButton label={L("Close", "关闭")} shortcut="Esc" onPress={() => c.overrideOpen.set(false)} />
          </View>
          <View style={{ padding: 20, gap: 14 }}>
            {overrideFields()}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <Button variant="secondary" pill glass label={L("Cancel", "取消")} onPress={() => c.overrideOpen.set(false)} />
              <Button
                testID="pr-override-confirm"
                pill
                glass
                variant={c.overrideTarget() === "approved" ? "success" : "primary"}
                label={c.reasonMissing() ? L("Go on without a reason", "不写原因，继续") : L("Apply", "确认改判")}
                disabled={held()}
                onPress={() => void c.submitOverride(pr())}
              />
            </View>
          </View>
        </View>
      </Dialog>
    </>
  );
}
