import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { Button, colors, Icon, Segmented, SettingsItem, Switch } from "../ui";
import { L } from "../i18n";
import { formatPairs, joinCommand, mcpProblem, mcpServers, mcpVars, parsePairs, splitCommand, type McpServer } from "../mcp-servers";
import { Field, FieldHint, FieldLabel, FormDialog, fieldHover, fieldLook } from "../ui/form-dialog";
import { fieldFocus } from "../ui";
import { SetRow } from "./Controls";
import type { Settings } from "./settings-store";

const MONO = "monospace";

export const MCP_HINT = () => L(
  "Tools every agent on every machine can use. A remote server that uses OAuth: Sign in once here. Never paste a key into a server: add it under Keys below and write ${NAME} where it goes.",
  "所有机器上的每个成员都能用的工具。用 OAuth 的远程服务，在这里登录一次即可。不要把密钥直接填进服务：在下方「密钥」里添加，再在需要的位置写 ${NAME}。",
);

/** The shared MCP servers: one row each (its command or address, an on/off switch), then "Add". */
export function McpRows(props: { settings: Settings }) {
  const { view, save } = props.settings;
  const list = () => mcpServers(view()?.current?.mcp_servers);
  const d = props.settings.mcpDraft;
  const open = (s?: McpServer) => {
    d.name.set(s?.name ?? ""); d.type.set(s?.type ?? "stdio");
    d.command.set(s?.command ? joinCommand([s.command, ...(s.args ?? [])]) : "");
    d.env.set(formatPairs(s?.env)); d.url.set(s?.url ?? ""); d.headers.set(formatPairs(s?.headers, ": ")); d.note.set("");
    d.editing.set(s?.name ?? "");
  };
  const toggle = (name: string, on: boolean) => save({ mcp_servers: list().map((s) => (s.name === name ? { ...s, enabled: on } : s)) });
  const missingKeys = (s: McpServer) => { const have = new Set((props.settings.secrets() ?? []).map((k) => k.name)); return mcpVars(s).filter((v) => !have.has(v)); };
  const st = props.settings;
  void st.loadOAuth();
  // a remote server with its own Authorization header does not sign in
  const canSignIn = (s: McpServer) => s.type === "http" && !Object.keys(s.headers ?? {}).some((k) => k.toLowerCase() === "authorization");
  const signedIn = (name: string) => (st.oauth() ?? []).find((o) => o.name === name && o.signed_in);
  return (
    <>
      <Each of={list()} key={(s) => s.name}>
        {(s, i) => (
          <SettingsItem first={i() === 0} testID={`mcp-row-${s().name}`} style={{ flexDirection: "row", alignItems: "center" }}>
            <View
              role="button"
              accessibilityLabel={L(`Edit MCP server ${s().name}`, `编辑 MCP 服务 ${s().name}`)}
              onPress={() => open(s())}
              style={{ flex: 1, minWidth: 0, gap: 3 }}
            >
              <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                <Text style={{ fontSize: 15.5, fontWeight: "500", color: s().enabled === false ? colors.faint : colors.text, numberOfLines: 1 }}>{s().name}</Text>
                <Text style={{ fontSize: 12.5, color: colors.faint }}>{s().type === "http" ? "HTTP" : "stdio"}</Text>
              </View>
              <Text style={{ fontFamily: MONO, fontSize: 12.5, lineHeight: 18, color: colors.muted, numberOfLines: 1 }}>{s().type === "http" ? s().url : joinCommand([s().command ?? "", ...(s().args ?? [])])}</Text>
              <If when={missingKeys(s()).length}>
                <Text style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{L(`Not in Keys (each machine needs it set): ${missingKeys(s()).join(", ")}`, `「密钥」里没有，需各机器自行设置：${missingKeys(s()).join("、")}`)}</Text>
              </If>
              <If when={canSignIn(s()) && signedIn(s().name)}>
                <Text testID={`mcp-oauth-state-${s().name}`} style={{ fontSize: 12.5, color: colors.faint, numberOfLines: 1 }}>{L("Signed in for every machine", "已登录，所有机器共用")}</Text>
              </If>
            </View>
            <If when={canSignIn(s())}>
              <If
                when={signedIn(s().name)}
                else={<Button label={L("Sign in", "登录")} size="sm" variant="secondary" loading={st.oauthBusy() === s().name} onPress={() => void st.signIn(s().name)} testID={`mcp-signin-${s().name}`} />}
              >
                <Button label={L("Sign out", "退出")} size="sm" variant="ghost" onPress={() => void st.signOut(s().name)} testID={`mcp-signout-${s().name}`} />
              </If>
            </If>
            <Switch testID={`mcp-enabled-${s().name}`} label={s().name} checked={s().enabled !== false} onChange={(on) => toggle(s().name, on)} />
          </SettingsItem>
        )}
      </Each>
      <SetRow first={!list().length} label={L("Add MCP server", "添加 MCP 服务")} tone="accent" leading={<Icon name="plus" size={16} tint={colors.info} />} onPress={() => open()} testID="mcp-new" />
      <McpEditor settings={props.settings} />
    </>
  );
}

/** A multi-line monospace field, for "KEY=value" lines. */
export function PairsField(props: { label: string; value: string; onChange: (v: string) => void; placeholder: string; hint: string; testID: string }) {
  return (
    <View style={{ gap: 6 }}>
      <FieldLabel label={props.label} />
      <Input
        autoComplete="off"
        autoCorrect={false}
        testID={props.testID}
        multiline
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        placeholder={props.placeholder}
        class="placeholder:text-faint"
        hoverStyle={fieldHover()}
        focusStyle={fieldFocus()}
        style={{ ...fieldLook(), height: 88, paddingVertical: 9, fontFamily: MONO, fontSize: 13, lineHeight: 20 }}
      />
      <FieldHint text={props.hint} />
    </View>
  );
}

/** New / edit / delete one MCP server, in a dialog. */
export function McpEditor(props: { settings: Settings }) {
  const { view, save } = props.settings;
  const d = props.settings.mcpDraft;
  const isNew = () => d.editing() === "";
  const close = () => d.editing.set(undefined);
  const list = () => mcpServers(view()?.current?.mcp_servers);
  const draft = (): McpServer => {
    const prev = list().find((s) => s.name === d.editing());
    const base = { name: d.name().trim(), enabled: prev?.enabled ?? true };
    if (d.type() === "http") return { ...base, type: "http", url: d.url().trim(), headers: parsePairs(d.headers(), ":") };
    const [command = "", ...args] = splitCommand(d.command());
    return { ...base, type: "stdio", command, args, env: parsePairs(d.env()) };
  };
  const problem = (s: McpServer) => {
    const p = mcpProblem(s, list().filter((o) => o.name !== d.editing()));
    if (!p) return "";
    if (p.code === "name") return L("Name: letters, digits, - and _, up to 40", "名称只能用字母、数字、- 和 _，最多 40 个字符");
    if (p.code === "duplicate") return L(`“${s.name}” already exists`, `已经有「${s.name}」了`);
    if (p.code === "command") return L("Write the command that starts the server", "填写启动服务的命令");
    if (p.code === "url") return L("The address starts with https://", "地址以 https:// 开头");
    return L(`${p.field} looks like a key. Add it under Keys and write \${NAME} here`, `${p.field} 看起来是密钥。请在「密钥」里添加，这里写 \${NAME}`);
  };
  const ok = () => !!d.name().trim() && (d.type() === "http" ? !!d.url().trim() : !!d.command().trim()) && !props.settings.saving();
  const submit = async () => {
    const s = draft();
    const bad = problem(s);
    if (bad) return d.note.set(bad);
    const cur = list();
    const i = cur.findIndex((o) => o.name === d.editing());
    const was = d.editing(), typed = JSON.stringify([d.name(), d.command(), d.env(), d.url(), d.headers()]);
    const saved = await save({ mcp_servers: i < 0 ? [...cur, s] : cur.map((o, j) => (j === i ? s : o)) });
    if (d.editing() !== was || typed !== JSON.stringify([d.name(), d.command(), d.env(), d.url(), d.headers()])) return;
    if (saved) close(); else d.note.set(props.settings.error());
  };
  const remove = async () => {
    const n = d.editing();
    const saved = await save({ mcp_servers: list().filter((s) => s.name !== n) });
    if (d.editing() !== n) return;
    if (saved) close(); else d.note.set(props.settings.error());
  };
  const edit = (f: (v: string) => void) => (v: string) => { f(v); d.note.set(""); };
  return (
    <FormDialog
      testID="mcp-editor"
      open={d.editing() !== undefined}
      onClose={close}
      width={540}
      scroll
      title={isNew() ? L("Add MCP server", "添加 MCP 服务") : L("Edit MCP server", "编辑 MCP 服务")}
      subtitle={isNew() ? L("Every agent on every machine can use its tools.", "所有机器上的成员都能使用它的工具。") : d.editing()}
      footer={
        <>
          <If when={!isNew()}>
            <Button label={L("Delete", "删除")} variant="ghost" tone="danger" onPress={() => void remove()} testID="mcp-delete" />
          </If>
          <View style={{ flex: 1 }} />
          <Button label={L("Cancel", "取消")} variant="ghost" onPress={close} testID="mcp-cancel" />
          <Button label={isNew() ? L("Add", "添加") : L("Save", "保存")} variant="primary" disabled={!ok()} onPress={() => void submit()} testID="mcp-save" />
        </>
      }
    >
      <Field label={L("Name", "名称")} value={d.name()} onChange={edit(d.name.set)} placeholder={L("e.g. github", "例如：github")} testID="mcp-name" autoFocus={isNew()} />
      <Segmented
        options={[{ value: "stdio", label: L("Command (stdio)", "本地命令（stdio）") }, { value: "http", label: L("Remote (HTTP)", "远程（HTTP）") }] as const}
        value={d.type()}
        onChange={(v) => { d.type.set(v); d.note.set(""); }}
        fill
      />
      <If
        when={d.type() === "http"}
        else={
          <>
            <Field label={L("Command", "命令")} value={d.command()} onChange={edit(d.command.set)} placeholder="npx -y @modelcontextprotocol/server-github" testID="mcp-command" hint={L("Each machine runs it, so it must be installed there.", "每台机器各自运行，需要在机器上可用。")} />
            <PairsField label={L("Environment", "环境变量")} value={d.env()} onChange={edit(d.env.set)} placeholder={"GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}"} hint={L("One KEY=value per line.", "每行一个 KEY=value。")} testID="mcp-env" />
          </>
        }
      >
        <Field label={L("Address", "地址")} value={d.url()} onChange={edit(d.url.set)} placeholder="https://mcp.example.com/mcp" testID="mcp-url" keyboardType="url" autoComplete="url" />
        <PairsField label={L("Headers", "请求头")} value={d.headers()} onChange={edit(d.headers.set)} placeholder={"Authorization: Bearer ${EXAMPLE_TOKEN}"} hint={L("One Name: value per line.", "每行一个 Name: value。")} testID="mcp-headers" />
      </If>
      <If when={d.note()}>
        <Text testID="mcp-note" style={{ fontSize: 13, color: colors.danger }}>{d.note()}</Text>
      </If>
    </FormDialog>
  );
}
