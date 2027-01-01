import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { alpha, Badge, Button, fill, colors, IconButton, SettingsItem } from "../ui";
import { L } from "../i18n";
import { ALL_CLIS, FALLBACK_ROLES, MODEL_PRESETS, fallbacksOf, isFallbackCustom, modelOptionsFor, patches, timeOf, type FallbackRole, type FallbackStep } from "../hub";
import type { Settings } from "./settings-store";
import { Dropdown, type DropdownOption } from "./Controls";
import { cliName } from "./AccountsSettings";
import { Field, FieldLabel, FormDialog } from "../ui/form-dialog";

const MONO = "monospace";

export const ROLE_META = (): Record<FallbackRole, { title: string; hint: string }> => ({
  chat: {
    title: L("Chat assistant", "聊天助手"),
    hint: L("Replies in the main chat and runs lookups/actions. Tries each step in order when out of quota, logged out, or timed out. Non-Claude CLIs run in stateless one-shot mode with conversation replay.", "负责主会话秒回与查状态/建任务。撞额度、掉登录或超时时按顺序回退到下一步。非 Claude CLI 以无状态单次调用并附带上下文重放的方式运行。"),
  },
  execution: {
    title: L("Task execution", "任务执行"),
    hint: L("Default CLI order and model for tasks (unless pinned on the task or by a member's own setting). Each CLI appears once and uses that machine's own login for the CLI.", "任务默认的 CLI 顺序与模型（除非任务本身或成员设置单独指定）。每个 CLI 只出现一次，并使用各机器上该 CLI 自己的登录。"),
  },
  planner: {
    title: L("Task planner", "任务规划"),
    hint: L("Chooses tags, channels, and suggested CLI for new tasks. Fast models work best here.", "为新任务判断标签、频道和建议 CLI，推荐使用响应快的轻量模型。"),
  },
  judge: {
    title: L("Decision judge", "决策裁判"),
    hint: L("Applies your past precedents to open decision cards. Stronger models work best here.", "根据过往决策先例处理待决卡片，推荐使用推理能力更强的模型。"),
  },
});

export const MODEL_ID_OK = /^[\w.:/@+-]{0,80}$/;

/** Settings → Models & fallback: edit fallback order and per-step models for Chat, Execution, Planner, and Judge. */
export function FallbackSettings(props: { settings: Settings; Wrap: (p: { title: string; hint?: string; children: JSX.Element }) => JSX.Element; wide: boolean }) {
  const st = props.settings;
  const { view, save } = st;
  const W = props.Wrap;
  const meta = ROLE_META;

  const { editor, cli: draftCli, model: draftModel, note: draftNote } = st.drafts.fallback;

  const installedSet = (): Set<string> | null => {
    const reported = view()?.effective.installed_clis;
    const fromHosts = [...new Set((st.hostAccounts()).map((a) => a.cli))];
    const fromCaps = ALL_CLIS.filter((c) => st.hostHasCli(c));
    const all = [...new Set([...(reported ?? []), ...fromHosts, ...fromCaps])];
    return all.length ? new Set(all) : null;
  };

  /** Status of a CLI (and optional model) across online machines: paused, needs login, cooling down, not installed, or usable. */
  const cliState = (cli: string, model = ""): { kind: "usable" | "cooldown" | "login" | "paused" | "missing"; label: string; variant: "neutral" | "warn" | "danger" } => {
    const inst = installedSet();
    const accts = st.hostAccounts().filter((a) => a.cli === cli);
    if (inst && !inst.has(cli) && !accts.length) return { kind: "missing", label: L("Not installed", "未安装"), variant: "neutral" };
    if (accts.length) {
      const enabledAccts = accts.filter((a) => a.enabled !== false && a.state !== "off");
      if (!enabledAccts.length) return { kind: "paused", label: L("Paused", "已暂停"), variant: "neutral" };
      const nowMs = Date.now();
      const modelCoolUntil = (a: (typeof enabledAccts)[number]): string | undefined => {
        if (!model.trim()) return undefined;
        const m = (a.cooling_models ?? []).find((x) => x.model === model.trim() && x.until && Date.parse(x.until) > nowMs);
        return m?.until;
      };
      const usableAccts = enabledAccts.filter((a) =>
        (a.state === "ok" || (a.state === "cooldown" && !!a.until && Date.parse(a.until) <= nowMs)) && !modelCoolUntil(a),
      );
      if (usableAccts.length) return { kind: "usable", label: "", variant: "neutral" };
      const cooling = enabledAccts.map((a) => {
        if (a.state === "cooldown" && (!a.until || Date.parse(a.until) > nowMs)) return a.until ?? "";
        const mu = modelCoolUntil(a);
        return mu ?? null;
      }).filter((u): u is string => u !== null);
      if (cooling.length) {
        const until = cooling.filter(Boolean).sort()[0];
        return { kind: "cooldown", label: until ? L(`Cooling down until ${timeOf(until)}`, `冷却至 ${timeOf(until)}`) : L("Cooling down", "冷却中"), variant: "warn" };
      }
      return { kind: "login", label: L("Sign-in needed", "需要登录"), variant: "danger" };
    }
    return { kind: "usable", label: "", variant: "neutral" };
  };

  const badgeFor = (role: FallbackRole, idx: number): { label: string; variant: "info" | "neutral" | "warn" | "danger" } | null => {
    const steps = fallbacksOf(view())[role];
    const stInfo = cliState(steps[idx].cli, steps[idx].model);
    if (stInfo.kind !== "usable") return { label: stInfo.label, variant: stInfo.variant };
    const firstUsable = steps.findIndex((s) => cliState(s.cli, s.model).kind === "usable");
    if (firstUsable === idx) return { label: L("Active", "当前生效"), variant: "info" };
    return null;
  };

  const updateSteps = (role: FallbackRole, next: FallbackStep[]) => { void save(patches.fallbacks(role, next)); };
  const move = (role: FallbackRole, idx: number, delta: -1 | 1) => {
    const cur = [...fallbacksOf(view())[role]];
    const j = idx + delta;
    if (j < 0 || j >= cur.length) return;
    [cur[idx], cur[j]] = [cur[j], cur[idx]];
    updateSteps(role, cur);
  };
  const remove = (role: FallbackRole, idx: number) => {
    const cur = fallbacksOf(view())[role];
    if (cur.length <= 1) return;
    updateSteps(role, cur.filter((_, i) => i !== idx));
  };
  const openEdit = (role: FallbackRole, index: number) => {
    const cur = fallbacksOf(view())[role];
    if (index < 0) {
      const used = new Set(cur.map((s) => s.cli));
      const pick = ALL_CLIS.find((c) => !used.has(c)) ?? ALL_CLIS[0];
      draftCli.set(pick);
      draftModel.set(MODEL_PRESETS[pick]?.[0] ?? "");
    } else {
      draftCli.set(cur[index].cli);
      draftModel.set(cur[index].model);
    }
    draftNote.set("");
    editor.set({ role, index });
  };
  const usedInOtherExec = (cli: string) => {
    const ed = editor();
    if (!ed || ed.role !== "execution") return false;
    return fallbacksOf(view()).execution.some((s, i) => i !== ed.index && s.cli === cli);
  };
  const modelOptions = () => modelOptionsFor(draftCli(), st.hosts());
  const modelOptionList = (): DropdownOption[] => modelOptions().map((m) => ({
    id: m.id,
    label: m.name || m.id,
    detail: m.name && m.name !== m.id ? m.id : undefined,
    testID: `fallback-model-option-${m.id}`,
  }));
  const pickedModelOption = () => modelOptionList().find((o) => o.id === draftModel());
  const submit = () => {
    const ed = editor();
    if (!ed) return;
    const m = draftModel().trim();
    if (!MODEL_ID_OK.test(m)) return draftNote.set(L("Model ID may only use letters, digits, . : / @ + -", "模型名仅支持字母、数字及 . : / @ + -"));
    const cur = [...fallbacksOf(view())[ed.role]];
    if (ed.role === "execution" && usedInOtherExec(draftCli())) return draftNote.set(L("Each CLI can only appear once in Task execution", "任务执行中每个 CLI 只能出现一次"));
    const entry: FallbackStep = { cli: draftCli(), model: m };
    if (ed.index < 0) cur.push(entry);
    else cur[ed.index] = entry;
    editor.set(null);
    updateSteps(ed.role, cur);
  };

  return (
    <View style={{ gap: 28 }}>
      <Each of={FALLBACK_ROLES}>
        {(role) => {
          const steps = () => fallbacksOf(view())[role()];
          const canAdd = () => steps().length < 12 && (role() !== "execution" || steps().length < ALL_CLIS.length);
          return (
            <W title={meta()[role()].title} hint={meta()[role()].hint}>
              <Each of={steps()}>
                {(step, i) => {
                  const b = () => badgeFor(role(), i());
                  return (
                    <SettingsItem testID={`fallback-${role()}-${i()}`} first={i() === 0} onPress={() => openEdit(role(), i())} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <View style={{ width: 22, height: 22, borderRadius: 6, borderCurve: "continuous", backgroundColor: alpha(colors.text, fill.rest), alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted, fontVariant: ["tabular-nums"] }}>{i() + 1}</Text>
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <Text style={{ fontSize: 14.5, fontWeight: "500", color: colors.text }}>{cliName(step().cli)}</Text>
                          <If when={b()}>
                            <View testID={`fallback-badge-${role()}-${i()}`}>
                              <Badge label={b()!.label} variant={b()!.variant} size="sm" />
                            </View>
                          </If>
                        </View>
                        <Text style={{ fontFamily: step().model ? MONO : undefined, fontSize: 12.5, color: step().model ? colors.muted : colors.faint, numberOfLines: 1 }}>
                          {step().model || L("CLI default", "CLI 默认")}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
                        <IconButton testID={`fallback-${role()}-${i()}-up`} size="sm" icon="chevron-up" label={L("Move up", "上移")} disabled={i() === 0} onPress={() => move(role(), i(), -1)} />
                        <IconButton testID={`fallback-${role()}-${i()}-down`} size="sm" icon="chevron-down" label={L("Move down", "下移")} disabled={i() >= steps().length - 1} onPress={() => move(role(), i(), 1)} />
                        <IconButton testID={`fallback-${role()}-${i()}-edit`} size="sm" icon="pencil" label={L("Edit", "编辑")} onPress={() => openEdit(role(), i())} />
                        <IconButton testID={`fallback-${role()}-${i()}-del`} size="sm" icon="trash" label={L("Remove", "移除")} disabled={steps().length <= 1} onPress={() => remove(role(), i())} />
                      </View>
                    </SettingsItem>
                  );
                }}
              </Each>
              <SettingsItem style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 }}>
                <Button testID={`fallback-${role()}-add`} size="sm" variant="ghost" icon="plus" label={L("Add step", "添加步骤")} disabled={!canAdd()} onPress={() => openEdit(role(), -1)} />
                <View style={{ flex: 1 }} />
                <If when={isFallbackCustom(view(), role())}>
                  <Button testID={`fallback-${role()}-reset`} size="sm" variant="ghost" label={L("Reset to defaults", "恢复默认")} onPress={() => void save(patches.fallbacks(role(), null))} />
                </If>
              </SettingsItem>
            </W>
          );
        }}
      </Each>
      <FormDialog
        testID="fallback-editor"
        open={editor() !== null}
        onClose={() => editor.set(null)}
        title={editor() && editor()!.index < 0 ? L("Add fallback step", "添加回退步骤") : L("Edit fallback step", "编辑回退步骤")}
        subtitle={editor() ? meta()[editor()!.role].title : ""}
        footer={
          <>
            <View style={{ flex: 1 }} />
            <Button testID="fallback-cancel" label={L("Cancel", "取消")} variant="ghost" onPress={() => editor.set(null)} />
            <Button testID="fallback-save" label={L("Save", "保存")} variant="primary" disabled={!MODEL_ID_OK.test(draftModel().trim())} onPress={submit} />
          </>
        }
      >
        <View style={{ gap: 8 }}>
          <FieldLabel label={L("CLI", "CLI 工具")} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Each of={[...ALL_CLIS]}>
              {(c) => {
                const taken = () => usedInOtherExec(c());
                const selected = () => draftCli() === c();
                return (
                  <Button
                    testID={`fallback-pick-cli-${c()}`}
                    size="sm"
                    variant={selected() ? "primary" : "outline"}
                    disabled={taken()}
                    label={cliName(c())}
                    onPress={() => {
                      if (taken()) return;
                      draftCli.set(c());
                      draftNote.set("");
                    }}
                  />
                );
              }}
            </Each>
          </View>
        </View>
        <Field
          testID="fallback-model"
          label={L("Model", "模型")}
          value={draftModel()}
          onChange={(v) => { draftModel.set(v); draftNote.set(""); }}
          placeholder={L("Leave blank for CLI default", "留空则使用 CLI 默认模型")}
          hint={L("Optional model ID passed to the CLI. Leave blank to let the CLI use its own default. The list comes from what the machines' CLIs report; refresh it with “Refresh remaining quota” in AI accounts.", "可选，传给 CLI 的模型 ID；留空则使用 CLI 自身默认模型。下拉列表来自各机器 CLI 上报的模型；可在「AI 账号」点「刷新剩余额度」刷新。")}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <Button
            testID="fallback-preset-default"
            size="sm"
            variant={!draftModel().trim() ? "secondary" : "ghost"}
            label={L("CLI default", "CLI 默认")}
            onPress={() => draftModel.set("")}
          />
          <If when={modelOptionList().length > 0}>
            <Dropdown
              testID="fallback-model-pick"
              label={L("Pick a model", "选择模型")}
              value={pickedModelOption()?.label ?? L("Pick a model", "选择模型")}
              options={modelOptionList()}
              selected={draftModel()}
              onPick={(id) => { draftModel.set(id); draftNote.set(""); }}
            />
          </If>
        </View>
        <If when={draftNote()}>
          <Text testID="fallback-note" style={{ fontSize: 13, color: colors.danger }}>{draftNote()}</Text>
        </If>
      </FormDialog>
    </View>
  );
}
