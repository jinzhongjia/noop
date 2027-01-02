import { Text, View } from "nsh";
import { Button, colors, Icon, SettingsItem } from "../ui";
import { L } from "../i18n";
import { FormDialog, Field } from "../ui/form-dialog";
import { SetRow } from "./Controls";
import type { Settings } from "./settings-store";

const MONO = "monospace";

/** The end of a stored key's row: masked dots and a chevron, the whole row opening its editor. */
export function SetSecretMark() {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text style={{ fontFamily: MONO, fontSize: 13, color: colors.faint }}>••••••</Text>
      <Icon name="chevron" size={14} tint={colors.faint} />
    </View>
  );
}

export const SECRETS_HINT = () => L(
  "Entered once here, used by every machine. Stored encrypted in your own cloud, never in the team's data; this app can replace or delete a key but never show it again. A machine's own environment variable is used when no key here has that name.",
  "在这里填一次，所有机器都能用。加密保存在你自己的云端，不进团队数据；客户端只能替换或删除，无法再查看。这里没有的名字，才使用机器自己的同名环境变量。",
);

/** The two tokens Slack gives, stored as the team's shared keys (src/slack.ts reads them on the primary). */
export const SLACK_KEYS = [
  { name: "SLACK_APP_TOKEN", prefix: "xapp-", label: () => L("App token", "App 令牌"), hint: () => L("Basic Information → App-Level Tokens, scope connections:write", "Basic Information → App-Level Tokens，权限选 connections:write") },
  { name: "SLACK_USER_TOKEN", prefix: "xoxp-", label: () => L("User token", "用户令牌"), hint: () => L("Install App → User OAuth Token", "Install App → User OAuth Token") },
];

/** The Discord bot token, stored as the team's shared key (src/discord.ts reads it on the primary). */
export const DISCORD_KEYS = [
  { name: "DISCORD_BOT_TOKEN", prefix: "", label: () => L("Bot token", "Bot 令牌"), hint: () => L("Bot → Reset Token, then copy it", "Bot 页 → Reset Token，然后复制") },
];

/** The team's shared keys: one row each (name, when it was set), then "Add". Values are write-only. */
export function SecretRows(props: { settings: Settings }) {
  const st = props.settings;
  const d = st.secretDraft;
  void st.loadSecrets();
  const open = (name?: string) => { d.name.set(name ?? ""); d.value.set(""); d.note.set(""); d.editing.set(name ?? ""); };
  const list = () => st.secrets() ?? [];
  return (
    <>
      <Each of={list()} key={(k) => k.name}>
        {(k, i) => (
          <SettingsItem first={i() === 0} testID={`secret-row-${k().name}`} onPress={() => open(k().name)} style={{ flexDirection: "row", alignItems: "center" }}>
            <View accessibilityLabel={L(`Replace key ${k().name}`, `替换密钥 ${k().name}`)} style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text style={{ fontFamily: MONO, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{k().name}</Text>
              <Text style={{ fontSize: 12.5, color: colors.faint }}>{L(`Set ${new Date(k().updated).toLocaleDateString()}`, `设置于 ${new Date(k().updated).toLocaleDateString()}`)}</Text>
            </View>
            <SetSecretMark />
          </SettingsItem>
        )}
      </Each>
      <SetRow first={!list().length} label={L("Add key", "添加密钥")} tone="accent" leading={<Icon name="plus" size={16} tint={colors.info} />} onPress={() => open()} testID="secret-new" />
      <SecretEditor settings={st} />
    </>
  );
}

/** Add / replace / delete one shared key, in a dialog. The current value is never shown. */
export function SecretEditor(props: { settings: Settings }) {
  const st = props.settings;
  const d = st.secretDraft;
  const isNew = () => d.editing() === "";
  const close = () => d.editing.set(undefined);
  const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
  const ok = () => NAME.test(d.name().trim()) && !!d.value();
  const submit = async () => {
    const name = d.name().trim();
    if (!NAME.test(name)) return d.note.set(L("Name: letters, digits and _, not starting with a digit", "名称只能用字母、数字和 _，不能以数字开头"));
    if (isNew() && (st.secrets() ?? []).some((k) => k.name === name)) return d.note.set(L(`“${name}” already exists`, `已经有「${name}」了`));
    const want = SLACK_KEYS.find((k) => k.name === name)?.prefix;
    if (want && !d.value().trim().startsWith(want)) return d.note.set(L(`This token starts with ${want}`, `这个令牌以 ${want} 开头`));
    if (await st.putSecret(name, want ? d.value().trim() : d.value())) { d.value.set(""); close(); }
  };
  const remove = async () => { const n = d.editing()!; close(); await st.putSecret(n, null); };
  const edit = (f: (v: string) => void) => (v: string) => { f(v); d.note.set(""); };
  const known = () => [...SLACK_KEYS, ...DISCORD_KEYS].find((k) => k.name === d.editing());
  const stored = () => (st.secrets() ?? []).some((k) => k.name === d.editing());
  return (
    <FormDialog
      testID="secret-editor"
      open={d.editing() !== undefined}
      onClose={close}
      title={isNew() ? L("Add key", "添加密钥") : known() ? (stored() ? L(`Replace ${known()!.label()}`, `替换 ${known()!.label()}`) : L(`Set ${known()!.label()}`, `设置 ${known()!.label()}`)) : L("Replace key", "替换密钥")}
      subtitle={isNew() ? L("Every machine can use it; it is never shown again after saving.", "所有机器都能使用，保存后不再显示。") : d.editing()}
      mono={!isNew()}
      footer={
        <>
          <If when={!isNew() && stored()}>
            <Button label={L("Delete", "删除")} variant="ghost" tone="danger" onPress={() => void remove()} testID="secret-delete" />
          </If>
          <View style={{ flex: 1 }} />
          <Button label={L("Cancel", "取消")} variant="ghost" onPress={close} testID="secret-cancel" />
          <Button label={isNew() ? L("Add", "添加") : stored() ? L("Replace", "替换") : L("Save", "保存")} variant="primary" disabled={!ok()} onPress={() => void submit()} testID="secret-save" />
        </>
      }
    >
      <If when={isNew()}>
        <Field label={L("Name", "名称")} value={d.name()} onChange={edit(d.name.set)} placeholder="GITHUB_TOKEN" testID="secret-name" autoFocus hint={L("Write it as ${NAME} in an MCP server.", "在 MCP 服务里写成 ${NAME}。")} />
      </If>
      <Field
        label={isNew() || !stored() ? L("Value", "值") : L("New value", "新的值")}
        value={d.value()}
        onChange={edit(d.value.set)}
        masked
        placeholder={L("Paste it here", "粘贴到这里")}
        testID="secret-value"
        autoFocus={!isNew()}
        hint={isNew() || !stored() ? undefined : L("The current value stays until you replace it.", "替换之前，仍使用当前的值。")}
        onSubmit={() => ok() && void submit()}
      />
      <If when={d.note()}>
        <Text testID="secret-note" style={{ fontSize: 13, color: colors.danger }}>{d.note()}</Text>
      </If>
    </FormDialog>
  );
}
