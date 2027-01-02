/**
 * The entry `prs.test.tsx` opens: the list beside the selected PR, over the demo's data. F9 is a push that gives the first
 * PR conflicts, so that it leaves the list being shown and the page moves on to the next one. It shows what was merged.
 */
import { effect, keymap, mount, signal, Text, untracked, View } from "nsh";
import { PrsPage } from "../prs/PrsPage";
import { createDemoHub } from "../demo";
import type { PrSnapshot } from "../prs";

const hub = createDemoHub({ pace: 0 });
const prs = signal<PrSnapshot>({ items: [], repos: [], updatedAt: "" });
const merged = signal("");

async function api(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  if (path === "/api/prs/merge") {
    merged.set(`asked to merge #${(body as { number: number }).number}`);
    return { ok: true, status: 200, data: { queued: true } };
  }
  const r = await hub.handle(method, path, body);
  return { ok: r.status < 400, status: r.status, data: r.data as Record<string, unknown> };
}
// a second PR that can be merged, for the page to move on to
const load = async () => {
  const snap = (await api("GET", "/api/prs")).data as unknown as PrSnapshot;
  prs.set({ ...snap, items: snap.items.map((p) => (p.number === 8559 ? { ...p, reviewStatus: "approved" as const } : p)) });
};

function Fixture() {
  effect(() => void load());
  keymap.bind("f9", () => {
    const now = untracked(prs);
    prs.set({ ...now, items: now.items.map((p) => (p.number === 8625 ? { ...p, mergeable: "CONFLICTING" as const } : p)) });
  }, { when: "always" });
  return (
    <View style={{ flex: 1 }}>
      <Text>{merged()}</Text>
      <PrsPage
        wide
        selectedId="longbridge/nsh#8625"
        onSelect={() => {}}
        bridge={{ prs, configuredRepos: () => ["longbridge/nsh"], api, onRefresh: load, onLoadPrs: load, onOpenTask() {}, onOpenDocFile() {}, onOpenMediaDoc() {}, onOpenDecision() {} }}
      />
    </View>
  );
}

mount(() => <Fixture />);
