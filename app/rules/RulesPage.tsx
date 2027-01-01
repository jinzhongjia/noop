import { safeArea, Scroll, signal, Text, View } from "nsh";
import { colors, PageHeader, pageContent, size } from "../ui";
import { L } from "../i18n";
import { groupRules, RULE_PREFIXES, stripFrontMatter, type DataFile, type RuleGroup } from "../hub";
import type { Hub } from "../net/hub-client";
import { Rich, type RichEnv } from "../markdown/Rich";
import { Grouped, Section, SetRow } from "../settings/Controls";

const MONO = "monospace";

/** 记忆: policies, the owner's memory, each agent's profile and memory, closed decisions. */
export function RulesList(props: { hub: Hub; onOpen: (path: string) => void }) {
  const groups = signal<RuleGroup[] | null>(null);
  const error = signal("");
  /** Groups whose history is open; folded by default so the files in force are what the page shows. */
  const unfolded = signal<Set<string>>(new Set());
  const toggle = (key: string) => { const s = new Set(unfolded()); if (!s.delete(key)) s.add(key); unfolded.set(s); };
  void (async () => {
    const lists: Record<string, DataFile[]> = {};
    for (const pre of RULE_PREFIXES) {
      const r = await props.hub.api("GET", `/api/files/list?prefix=${encodeURIComponent(pre)}`);
      if (!r.ok) { error.set(r.status ? L(`Couldn’t load (${r.status})`, `读取失败（${r.status}）`) : L("Can’t reach the server", "连不上服务器")); return; }
      lists[pre] = (r.data.files as DataFile[] | undefined) ?? [];
    }
    groups.set(groupRules(lists));
  })();
  return (
    <Grouped testID="rules">
      <Text style={{ paddingHorizontal: 32, fontSize: 13, lineHeight: 18, color: colors.muted }}>{L("The rules and memory the team works by. Read-only; the team maintains them as it works.", "团队做事依据的规则和记忆。这里只读，内容由团队在工作中维护。")}</Text>
      <If when={groups()} else={<Text style={{ paddingHorizontal: 32, fontSize: 14, color: error() ? colors.danger : colors.faint }}>{error() || L("Loading…", "读取中…")}</Text>}>
        {(gs) => (
          <Each of={gs()} key={(g) => g.key}>
            {(g) => (
              <Section title={g().title} hint={g().hint} testID={`rules-${g().key}`}>
                <If when={g().items.length || g().older.length} else={<SetRow first label={L("Nothing yet", "暂无内容")} disabled />}>
                  <Each of={g().items} key={(it) => it.path}>
                    {(it, i) => (
                      <SetRow first={i() === 0} label={it().title} value={it().detail} chevron onPress={() => props.onOpen(it().path)} testID={`rule-${it().path}`} />
                    )}
                  </Each>
                  <If when={g().older.length}>
                    <SetRow
                      first={!g().items.length}
                      label={unfolded().has(g().key)
                        ? L("Hide history", "收起历史")
                        : g().key === "memory" ? L(`Archived (${g().older.length})`, `历史归档（${g().older.length}）`) : L(`${g().older.length} older`, `更早的 ${g().older.length} 项`)}
                      tone="accent"
                      onPress={() => toggle(g().key)}
                      testID={`rules-more-${g().key}`}
                    />
                    <If when={unfolded().has(g().key)}>
                      <Each of={g().older} key={(it) => it.path}>
                        {(it) => (
                          <SetRow label={it().title} value={it().detail} chevron onPress={() => props.onOpen(it().path)} testID={`rule-${it().path}`} />
                        )}
                      </Each>
                    </If>
                  </If>
                </If>
              </Section>
            )}
          </Each>
        )}
      </If>
    </Grouped>
  );
}

/** One rules or memory file, rendered as markdown. Read-only. */
export function RuleDoc(props: { hub: Hub; path: string; wide: boolean; env: RichEnv }) {
  const text = signal<string | null>(null);
  const error = signal("");
  void props.hub.api("GET", `/api/files/read?path=${encodeURIComponent(props.path)}`).then((r) => {
    if (r.ok && typeof r.data.content === "string") text.set(stripFrontMatter(r.data.content));
    else error.set(r.status === 404 ? L("This file no longer exists.", "这个文件已经不在了。") : r.status ? L(`Couldn’t load (${r.status})`, `读取失败（${r.status}）`) : L("Can’t reach the server", "连不上服务器"));
  });
  return (
    <Scroll testID="rule-doc" style={{ flex: 1, backgroundColor: colors.background }} contentStyle={pageContent}>
      <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", gap: 12, paddingHorizontal: props.wide ? 32 : 16, paddingTop: 20, paddingBottom: Math.max(32, safeArea().bottom + 16) }}>
        <PageHeader style={{ marginBottom: 8 }}>
          <Text style={{ fontSize: 20, fontWeight: "600", color: colors.text }}>{props.path.split("/").pop()!.replace(/\.md$/, "")}</Text>
          <Text style={{ fontFamily: MONO, fontSize: 12.5, color: colors.faint }}>{props.path}</Text>
        </PageHeader>
        <If when={text() !== null} else={<Text style={{ fontSize: 14, color: error() ? colors.danger : colors.faint }}>{error() || L("Loading…", "读取中…")}</Text>}>
          <If when={(text() ?? "").trim()} else={<Text style={{ fontSize: 14, color: colors.faint }}>{L("(Empty file)", "（空文件）")}</Text>}>
            <Rich env={props.env} text={text() ?? ""} />
          </If>
        </If>
      </View>
    </Scroll>
  );
}
