import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { Button, colors, controlFont, hovered, Icon, Separator } from "../ui";
import { L } from "../i18n";
import { savedCommands, type Command } from "../hub";
import { FormDialog, Field, FieldLabel, fieldHover, fieldLook } from "../ui/form-dialog";
import { fieldFocus } from "../ui";
import { SetRow } from "./Controls";
import type { Settings } from "./settings-store";

export function CommandRows(props: { settings: Settings }) {
  const { view } = props.settings;
  const saved = () => savedCommands(view());
  const { name, text, editing, note } = props.settings.commandDraft;
  const open = (c?: Command) => {
    name.set(c?.name ?? ""); text.set(c?.text ?? ""); note.set("");
    editing.set(c?.name ?? "");
  };
  return (
    <>
      <Each of={saved()} key={(c) => c.name}>
        {(c) => (
          <View
            role="button"
            testID={`command-row-${c().name}`}
            accessibilityLabel={L(`Edit command ${c().name}`, `编辑指令 ${c().name}`)}
            onPress={() => open(c())}
            hoverStyle={hovered()}
            class="active:bg-raised"
          >
            <Separator top />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 16, paddingRight: 14, paddingVertical: 11 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ fontSize: 15.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>/{c().name}</Text>
                <Text style={{ fontSize: 13.5, lineHeight: 19, color: colors.muted, numberOfLines: 2 }}>{c().text}</Text>
              </View>
              <Icon name="chevron" size={14} tint={colors.faint} />
            </View>
          </View>
        )}
      </Each>
      <SetRow label={L("New command", "新建指令")} tone="accent" leading={<Icon name="plus" size={16} tint={colors.info} />} onPress={() => open()} testID="command-new" />
      <CommandEditor settings={props.settings} />
    </>
  );
}

/** New / edit / delete one saved command, in a dialog: a name and the words it sends (several lines welcome). */
export function CommandEditor(props: { settings: Settings }) {
  const { view, save } = props.settings;
  const { name, text, editing, note } = props.settings.commandDraft;
  const isNew = () => editing() === "";
  const close = () => editing.set(undefined);
  const others = () => savedCommands(view()).filter((c) => c.name !== editing());
  const clean = () => name().trim().replace(/^\//, "").replace(/\s+/g, "-");
  const ok = () => !!clean() && !!text().trim() && !props.settings.saving();
  const submit = async () => {
    const n = clean(), t = text().trim();
    if (!n) return note.set(L("Give the command a name", "给指令起个名字"));
    if (!t) return note.set(L("Write what this command sends to the team", "写下这条指令要发给团队的话"));
    if (others().some((c) => c.name === n)) return note.set(L(`“/${n}” already exists`, `已经有一条「/${n}」`));
    const list = savedCommands(view());
    const i = list.findIndex((c) => c.name === editing());
    const next = i < 0 ? [...list, { name: n, text: t }] : list.map((c, j) => (j === i ? { name: n, text: t } : c));
    const was = editing(), saved = await save({ commands: next });
    if (editing() !== was || clean() !== n || text().trim() !== t) return;
    if (saved) close(); else note.set(props.settings.error());
  };
  const remove = async () => {
    const n = editing();
    const saved = await save({ commands: savedCommands(view()).filter((c) => c.name !== n) });
    if (editing() !== n) return;
    if (saved) close(); else note.set(props.settings.error());
  };
  return (
    <FormDialog
      testID="command-editor"
      open={editing() !== undefined}
      onClose={close}
      width={540}
      title={isNew() ? L("New command", "新建指令") : L("Edit command", "编辑指令")}
      subtitle={isNew() ? L("A message you send often, one / away in the message box.", "常发的一段话，在输入框里输入 / 即可选用。") : `/${editing()}`}
      footer={
        <>
          <If when={!isNew()}>
            <Button label={L("Delete", "删除")} variant="ghost" tone="danger" onPress={() => void remove()} testID="command-delete" />
          </If>
          <View style={{ flex: 1 }} />
          <Button label={L("Cancel", "取消")} variant="ghost" onPress={close} testID="command-cancel" />
          <Button label={isNew() ? L("Add", "添加") : L("Save", "保存")} variant="primary" disabled={!ok()} onPress={() => void submit()} testID="command-save" />
        </>
      }
    >
      <Field label={L("Name", "名称")} value={name()} onChange={(v) => { name.set(v); note.set(""); }} placeholder={L("e.g. daily-report", "例如：日报")} testID="command-name" autoFocus={isNew()} hint={clean() ? L(`Type /${clean()} in the message box to use it`, `在输入框里输入 /${clean()} 选用`) : L("Type / and the name in the message box to use it", "在输入框里输入 / 加名称选用")} />
      <View style={{ gap: 6 }}>
        <FieldLabel label={L("Message to the team", "发给团队的话")} />
        <Input
          autoComplete="off"
          testID="command-text"
          multiline
          value={text()}
          onChange={({ value }) => { text.set(value); note.set(""); }}
          placeholder={L("e.g. Summarize today’s progress on each project as a daily report,\none section per project, conclusion first.", "例如：把今天各项目的进展整理成日报发给我，\n按项目分段，每段先说结论。")}
          class="placeholder:text-faint"
          hoverStyle={fieldHover()}
          focusStyle={fieldFocus()}
          style={{ ...fieldLook(), height: 140, paddingVertical: 9, fontSize: controlFont, lineHeight: 22 }}
        />
      </View>
      <If when={note()}>
        <Text testID="command-note" style={{ fontSize: 13, color: colors.danger }}>{note()}</Text>
      </If>
    </FormDialog>
  );
}
