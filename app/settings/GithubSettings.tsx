import { Text, View, untracked } from "nsh";
import type { JSX } from "nsh";
import { Badge, Button, colors, IconButton, Input as TextField, Segmented, SettingsItem } from "../ui";
import { L } from "../i18n";
import type { Hub } from "../net/hub-client";
import type { Settings } from "./settings-store";

const MONO = "monospace";

export function GithubSettings(props: { hub: Hub; settings: Settings; Wrap: (p: { title: string; hint?: string; children: JSX.Element }) => JSX.Element }) {
  const { view, save } = props.settings;
  const draft = props.settings.drafts.githubRepo;
  const currentRepos = () => {
    const cur = (view()?.current as Record<string, unknown> | undefined)?.github as { repos?: string[] } | undefined;
    const eff = view()?.effective?.github;
    const list = Array.isArray(cur?.repos) ? cur!.repos : Array.isArray(eff?.repos) ? eff!.repos : [];
    return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
  };
  const mergeMethod = (): "squash" | "merge" | "rebase" => {
    const cur = (view()?.current as Record<string, unknown> | undefined)?.github as { default_merge_method?: string } | undefined;
    const eff = view()?.effective?.github?.default_merge_method;
    const m = cur?.default_merge_method ?? eff ?? "squash";
    return m === "merge" || m === "rebase" ? m : "squash";
  };
  const syncedRepos = () => props.hub.prs().repos ?? [];
  const addRepo = async () => {
    const typed = untracked(draft);
    const raw = typed.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(raw);
    if (!m) return;
    const slug = m[1];
    draft.set("");
    const next = currentRepos().includes(slug) ? currentRepos() : [...currentRepos(), slug];
    if (await save({ github: { repos: next } })) void props.hub.refreshPrs(true);
    else if (!untracked(draft)) draft.set(typed);
  };
  const removeRepo = async (slug: string) => {
    const next = currentRepos().filter((x) => x !== slug);
    if (await save({ github: { repos: next } })) void props.hub.refreshPrs(true);
  };
  const Wrap = props.Wrap;
  return (
    <View style={{ gap: 22 }}>
      <Wrap
        title={L("Repositories", "关联仓库")}
        hint={L("Noop automatically tracks core repositories from memory/projects.md and your own PRs. Add extra owner/repo entries here.", "Noop 会自动识别 memory/projects.md 中的核心仓库及你的个人 PR；也可在此额外指定要跟踪的仓库。")}
      >
        <SettingsItem first style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <TextField
              testID="github-repo-input"
              value={draft()}
              onChange={draft.set}
              onSubmit={() => void addRepo()}
              placeholder="owner/repo"
            />
          </View>
          <Button testID="github-repo-add" size="sm" variant="secondary" label={L("Add", "添加")} disabled={!draft().trim()} onPress={() => void addRepo()} />
        </SettingsItem>
        <Each of={currentRepos()} key={(r) => r}>
          {(r) => (
            <SettingsItem style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontSize: 13, fontFamily: MONO, color: colors.text }}>{r()}</Text>
              <IconButton icon="close" size="sm" label={L(`Remove ${r()}`, `移除 ${r()}`)} onPress={() => removeRepo(r())} />
            </SettingsItem>
          )}
        </Each>
        <If when={syncedRepos().length > 0}>
          <SettingsItem style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: colors.muted }}>{L("Currently synced", "当前已同步")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Each of={syncedRepos()} key={(r) => r}>
                {(r) => <Badge label={r()} size="sm" pill />}
              </Each>
            </View>
          </SettingsItem>
        </If>
      </Wrap>

      <Wrap title={L("Pull Requests", "合并偏好")} hint={L("Default merge method used when merging approved PRs from Noop.", "在 Noop 中直接合并已通过 PR 时的默认合并方式。")}>
        <SettingsItem first style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 13.5, color: colors.text }}>{L("Default merge method", "默认合并方式")}</Text>
          <Segmented<"squash" | "merge" | "rebase">
            accessibilityLabel={L("Default merge method", "默认合并方式")}
            value={mergeMethod()}
            onChange={(m) => save({ github: { default_merge_method: m } })}
            options={[
              { value: "squash", label: "Squash" },
              { value: "merge", label: "Merge" },
              { value: "rebase", label: "Rebase" },
            ]}
          />
        </SettingsItem>
      </Wrap>
    </View>
  );
}
