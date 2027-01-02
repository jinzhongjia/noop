/**
 * Shared Pull Requests UI pieces: bridge shape, small text helpers, Markdown, avatars, chips and the project menu.
 */
import type { HeaderItem, InputRef, JSX, ViewStyle } from "nsh";
import { computed, Image, openUrl, Scroll, Text, View } from "nsh";
import { Menu, TextView } from "nsh/base";
import { L } from "../i18n";
import { parseHubMarkdown } from "../markdown";
import { VIDEO } from "../markdown-media";
import { MarkdownImage, MarkdownVideo } from "../ui/markdown-media";
import { MediaMenu, openMedia } from "../ui/media-viewer";
import type { HubEvent, TaskInfo } from "../hub";
import { attachmentName, isDoc, isImage } from "../files";
import { menuBox, menuEnter, MenuPanel, MenuRow } from "../ui/menu";
import { alpha, colors, focusRing, Icon, isDark, mono, Spinner, tints, touch } from "../ui";
import { shortRepoName, type PrItem, type PrSnapshot } from "../prs";

export type PrsHubBridge = {
  prs: () => PrSnapshot;
  /** Authoritative configured repos from Settings (keeps the Dropdown Menu 100% in sync with Settings → GitHub). */
  configuredRepos?: () => string[];
  events?: () => HubEvent[];
  api: (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;
  onRefresh: (force?: boolean, repo?: string) => Promise<void>;
  onLoadPrs?: () => Promise<void>;
  onLoadDetail?: (repo: string, number: number) => Promise<void>;
  /** `act`: an agreed step to carry out, not something to talk about. */
  onSendToTask?: (taskId: string, text: string, act?: boolean) => Promise<void>;
  /** A sender's name as the chat shows it. */
  nameOf?: (from: string) => string;
  pendingPrOps?: () => Record<string, { kind: "merge" | "override"; at: number; opId?: string }>;
  prOpSettled?: () => { prId: string; kind: "merge" | "override"; ok: boolean; /** The PR left the open ones with it. */ gone?: boolean; message: string; at: number } | null;
  onMarkPrOpPending?: (prId: string, kind: "merge" | "override", opId?: string) => void;
  onClearPrOpPending?: (prId: string) => void;
  onPatchPrOptimistic?: (prId: string, patch: Partial<PrItem>) => void;
  onOpenTask: (id: string) => void;
  onOpenDocFile: (path: string) => void;
  onOpenMediaDoc: (path: string, name: string) => void;
  /** The owner's starred tasks: a PR's star is its task's. Absent or not ready (an older hub): no star is offered. */
  stars?: { ready: () => boolean; has: (id: string) => boolean; toggle: (t: { id: string; title: string; agent: string; state: string }) => Promise<void> };
  /** A hub media path as a URL the app can load. */
  mediaSrc?: (path: string) => string;
  onOpenDecision: (id: string) => void;
  onOpenGithubSettings?: () => void;
  onToast?: (msg: string, tone?: "success" | "danger") => void;
};

/** Clean display copy: strip markdown inline backticks so the UI stays refined and editorial. */
export function cleanTitle(raw: string): string {
  return raw.replace(/`([^`]+)`/g, "$1").trim();
}

export function cleanProse(raw: string): string {
  return raw
    .replace(/^[\s✅❌⚠️💡🟢🔴🟡]+/u, "")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

/** A PR body without the "## Description" it opens with (GitHub templates do): the card it is shown in has that title. */
export function descriptionBody(raw: string): string {
  let rest = raw.trimStart();
  // a template's leading comments, found by index: the text is anyone's, and a pattern over it could run for seconds
  while (rest.startsWith("<!--")) {
    const end = rest.indexOf("-->");
    if (end < 0) break;
    rest = rest.slice(end + 3).trimStart();
  }
  const title = /^#{1,6}[ \t]+(?:description|描述)[ \t]*(?:\r?\n|$)/i.exec(rest);
  return (title ? rest.slice(title[0].length) : raw).trim();
}

export function agoShort(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return L("just now", "刚刚");
  if (min < 60) return L(`${min}m`, `${min}分钟前`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr}h`, `${hr}小时前`);
  const d = Math.floor(hr / 24);
  return L(`${d}d`, `${d}天前`);
}

export function agoPhrase(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return L("just now", "刚刚");
  if (min < 60) return L(`${min}m ago`, `${min} 分钟前`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr}h ago`, `${hr} 小时前`);
  const d = Math.floor(hr / 24);
  return L(`${d}d ago`, `${d} 天前`);
}

/** High-contrast scannable pill matching the owner's workflow (green Approved / red Request Changes). */
export function PrVerdictPill(props: { pr: PrItem }) {
  const kind = () => {
    const p = props.pr;
    if (p.isDraft) return "draft" as const;
    if (p.reviewStatus === "approved") return "approved" as const;
    if (p.reviewStatus === "changes_requested") return "rc" as const;
    if (p.reviewStatus === "needs_decision") return "decision" as const;
    return "none" as const;
  };
  const rcLabel = () =>
    props.pr.staleRcDays >= 7
      ? L(`Request Changes · ${props.pr.staleRcDays}d`, `需要修改 · ${props.pr.staleRcDays} 天`)
      : L("Request Changes", "需要修改");
  const pill = (bg: string, fg: string, icon: Parameters<typeof Icon>[0]["name"] | null, label: string) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 24,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderCurve: "circular",
        backgroundColor: bg,
      }}
    >
      <If when={icon !== null}>
        <Icon name={icon!} size={13} tint={fg} />
      </If>
      <Text style={{ fontSize: 12, fontWeight: "600", color: fg }}>{label}</Text>
    </View>
  );
  return (
    <>
      <If when={kind() === "draft"}>{pill(alpha(colors.text, 0.06), colors.muted, null, "Draft")}</If>
      <If when={kind() === "approved"}>{pill(tints.up, colors.up, "check-circle", "Approved")}</If>
      <If when={kind() === "rc"}>{pill(tints.danger, colors.danger, "x-circle", rcLabel())}</If>
      <If when={kind() === "decision"}>{pill(tints.warn, colors.warn, "clock", L("Needs call", "待拍板"))}</If>
    </>
  );
}

/** Compact per-repo PR count helper for the project dropdown menu. */
export function repoPrCount(items: PrItem[], repo: string): number {
  let n = 0;
  for (const p of items) if (p.repo === repo) n++;
  return n;
}

const AVATAR_TONES = ["#4f6d9a", "#5f7d6e", "#8c6d5a", "#6e6292", "#4c7b8b", "#8a5c72"];
function avatarFallbackBg(login: string): string {
  let h = 0;
  for (let i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

/** Crisp circular GitHub avatar with deterministic initial monogram fallback underneath. */
export function GithubAvatar(props: { login: string; avatarUrl?: string; size?: number }) {
  const sz = props.size ?? 28;
  const cleanLogin = () => props.login.replace(/\[bot\]$/i, "").trim();
  const uri = () => {
    if (props.avatarUrl) return props.avatarUrl;
    const handle = cleanLogin();
    if (!handle || handle === "unknown" || !/^[\w-]+$/.test(handle)) return "";
    return `https://github.com/${handle}.png?size=64`;
  };
  const initial = () => (cleanLogin()[0] ?? "?").toUpperCase();
  return (
    <View
      style={{
        width: sz,
        height: sz,
        borderRadius: sz / 2,
        borderCurve: "circular",
        overflow: "hidden",
        backgroundColor: avatarFallbackBg(props.login),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        borderWidth: 0.5,
        borderColor: alpha(colors.text, isDark() ? 0.16 : 0.10),
      }}
    >
      <Text style={{ fontSize: Math.max(9, Math.round(sz * 0.42)), fontWeight: "600", color: "#ffffff" }}>
        {initial()}
      </Text>
      <If when={!!uri()}>
        <Image
          src={uri()}
          accessibilityLabel={props.login}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: sz,
            height: sz,
            borderRadius: sz / 2,
            objectFit: "cover",
          }}
        />
      </If>
    </View>
  );
}

/** Native Markdown renderer using NSH `TextView` (headings, inline code, code blocks, GFM tables, lists, clickable links). */
export function PrMarkdown(props: { text: string; compact?: boolean; testID?: string }) {
  const fs = () => (props.compact ? 13.5 : 14);
  const lh = () => (props.compact ? 21 : 22);
  // Every push of the PR list makes new PR objects: parse again only when the text itself changed.
  const text = computed(() => props.text);
  const doc = computed(() => parseHubMarkdown(text(), true));
  return (
    <View testID={props.testID} style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
      <TextView
        document={doc()}
        selectable
        renderImage={(image, context) => <MarkdownImage image={image} linked={!!context.link} doc={doc} />}
        renderCustom={(node) => node.name === VIDEO ? <MarkdownVideo src={node.attributes?.src ?? ""} inline={!!node.attributes?.inline} doc={doc} /> : null}
        onLinkPress={({ url }) => {
          if (/^(https?|mailto):/i.test(url)) void openUrl(url).catch(() => {});
        }}
        classes={{ heading: "mt-2.5 first:mt-0" }}
        styles={{
          root: { width: "100%", minWidth: 0, gap: props.compact ? 7 : 9, fontSize: fs(), lineHeight: lh(), color: colors.text },
          code: { fontFamily: mono, fontSize: props.compact ? 12.5 : 13, color: colors.text, backgroundColor: alpha(colors.text, isDark() ? 0.12 : 0.065) },
          emphasis: { fontStyle: "normal", fontWeight: "600" },
          link: { color: colors.accent },
          heading1: { fontSize: 17, lineHeight: 24 },
          heading2: { fontSize: 15.5, lineHeight: 22 },
          heading3: { fontSize: 14.5, lineHeight: 21 },
          heading4: { fontSize: fs(), lineHeight: lh() },
          heading5: { fontSize: fs(), lineHeight: lh() },
          heading6: { fontSize: fs(), lineHeight: lh() },
        }}
      />
    </View>
  );
}

/** What a message of the task brought along: pictures as thumbnails, reports as files that open in the reader. */
export function ChatFiles(props: { files: string[]; bridge: PrsHubBridge }) {
  const images = () => (props.bridge.mediaSrc ? props.files.filter(isImage) : []);
  const docs = () => props.files.filter((f) => !isImage(f) && isDoc(f));
  const zoom = (file: string) => void openMedia(images().map((f) => ({ src: props.bridge.mediaSrc!(f), name: attachmentName(f) })), images().indexOf(file));
  return (
    <If when={images().length + docs().length}>
      <View testID="pr-chat-files" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
        <Each of={images()} key={(f) => f}>
          {(f) => (
            <MediaMenu src={props.bridge.mediaSrc!(f())} name={attachmentName(f())} onZoom={() => zoom(f())}>
              <View role="button" accessibilityLabel={L(`View ${attachmentName(f())}`, `查看 ${attachmentName(f())}`)} onPress={() => zoom(f())} focusVisibleStyle={focusRing()} style={{ borderRadius: 8, cursor: "zoom-in" }}>
                <Image src={props.bridge.mediaSrc!(f())} accessibilityLabel="" style={{ width: 168, height: 112, borderRadius: 8, backgroundColor: colors.inset, objectFit: "cover" }} />
              </View>
            </MediaMenu>
          )}
        </Each>
        <Each of={docs()} key={(f) => f}>
          {(f) => (
            <View role="button" testID={`pr-chat-doc-${attachmentName(f())}`} onPress={() => props.bridge.onOpenMediaDoc(f(), attachmentName(f()))}
              hoverStyle={{ backgroundColor: alpha(colors.text, 0.08) }} focusVisibleStyle={focusRing()}
              style={{ height: touch ? 40 : 30, maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 10, borderRadius: 8, borderCurve: "continuous", backgroundColor: alpha(colors.text, isDark() ? 0.05 : 0.035), cursor: "default" }}>
              <Icon name="document" size={14} tint={colors.muted} />
              <Text style={{ flexShrink: 1, fontSize: 12.5, color: colors.text, numberOfLines: 1 }}>{attachmentName(f())}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

/** One refined row in the inset-grouped Evidence card (Noob-style calm hierarchy). */
export function EvidenceRow(props: {
  icon: Parameters<typeof Icon>[0]["name"];
  iconTint?: string;
  title: string;
  subtitle?: string;
  trailing?: string;
  first?: boolean;
  onPress?: () => void;
  chevron?: boolean;
  testID?: string;
}) {
  return (
    <View
      role={props.onPress ? "button" : undefined}
      testID={props.testID}
      onPress={props.onPress}
      hoverStyle={props.onPress ? { backgroundColor: colors.glassHover } : undefined}
      activeStyle={props.onPress ? { backgroundColor: colors.glassPressed } : undefined}
      focusVisibleStyle={props.onPress ? focusRing() : undefined}
      style={{
        minHeight: touch ? 52 : 48,
        paddingHorizontal: 16,
        paddingVertical: 11,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        cursor: "default",
      }}
    >
      <If when={!props.first}>
        <View style={{ position: "absolute", top: 0, left: 44, right: 0, height: 0.5, backgroundColor: colors.line }} />
      </If>
      <View style={{ width: 18, alignItems: "center" }}>
        <Icon name={props.icon} size={16} tint={props.iconTint ?? colors.muted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: touch ? 15 : 13.5, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>{props.title}</Text>
        <If when={props.subtitle}>
          <Text style={{ fontSize: touch ? 13 : 12.5, color: colors.muted, numberOfLines: 1 }}>{props.subtitle}</Text>
        </If>
      </View>
      <If when={props.trailing}>
        <Text style={{ fontSize: 12.5, color: colors.faint, fontFamily: /^[TD]-/.test(props.trailing!) ? mono : undefined, fontVariant: ["tabular-nums"] }}>{props.trailing}</Text>
      </If>
      <If when={props.chevron !== false && !!props.onPress}>
        <Icon name="chevron" size={14} tint={colors.faint} />
      </If>
    </View>
  );
}

/** Project dropdown menu: one active repository, no cross-repo "All" view. */
export function PrRepoMenu(props: {
  repos: string[];
  active: string;
  snap: PrSnapshot;
  pickRepo: (repo: string) => void;
  align: "start" | "center";
  trigger: JSX.Element;
}) {
  const list = (r: () => string) => {
    const n = () => repoPrCount(props.snap.items, r());
    return (
      <MenuRow
        testID={`prs-repo-${r().replace("/", "-")}`}
        label={shortRepoName(r())}
        right={n() ? <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{String(n())}</Text> : undefined}
        checked={props.active === r()}
        onSelect={() => props.pickRepo(r())}
      />
    );
  };
  return (
    <Menu
      placement="bottom"
      align={props.align}
      offset={6}
      margin={8}
      popupStyle={menuBox()}
      popupStartingStyle={menuEnter("bottom")}
      trigger={props.trigger}
    >
      <MenuPanel style={{ minWidth: 210 }}>
        <If
          when={props.repos.length > 10}
          else={<Each of={props.repos} key={(r) => r}>{(r) => list(r)}</Each>}
        >
          <Scroll
            style={{ maxHeight: 300, marginHorizontal: -4, marginVertical: -4 }}
            contentStyle={{ padding: 4, paddingRight: 10 }}
          >
            <Each of={props.repos} key={(r) => r}>{(r) => list(r)}</Each>
          </Scroll>
        </If>
      </MenuPanel>
    </Menu>
  );
}

/** What a page on a phone shows in the navigation bar instead of in its own content. */
export type PrsBar = {
  /** Replaces the page's title. */
  title?: () => JSX.Element;
  /** The buttons at the bar's trailing end, first at the edge. iOS draws them, and their menus, itself. */
  items: () => HeaderItem[];
  /** The same as views, for where the system draws no bar (tests without a window). */
  right: () => JSX.Element;
};

export type PrTaskLite = { id: string; title: string; state: string; agent: string };
export type PrHistory = { id: string; events: HubEvent[]; decisions: string[]; loading: boolean; task?: TaskInfo };
