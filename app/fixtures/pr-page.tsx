/**
 * The entry `prs.test.tsx` opens: one PR's own page over the demo's data, that stays up after its PR is merged, as the
 * real page does while the merge sheet closes over it. It says when the page asked to be removed.
 */
import { effect, mount, signal, Text, View } from "nsh";
import { PrsPage } from "../prs/PrsPage";
import { createDemoHub } from "../demo";
import type { PrSnapshot } from "../prs";

const hub = createDemoHub({ pace: 0 });
const prs = signal<PrSnapshot>({ items: [], repos: [], updatedAt: "" });

async function api(method: string, path: string, body?: unknown) {
  const r = await hub.handle(method, path, body);
  return { ok: r.status < 400, status: r.status, data: r.data as Record<string, unknown> };
}
const load = async () => prs.set((await api("GET", "/api/prs")).data as unknown as PrSnapshot);

function Fixture() {
  const gone = signal(false);
  effect(() => void load());
  return (
    <View style={{ flex: 1 }}>
      <If when={gone()}><Text>page asked to go</Text></If>
      <PrsPage
        alone
        wide={false}
        selectedId="longbridge/nsh#8625"
        onSelect={() => {}}
        onGone={() => gone.set(true)}
        bridge={{ prs, api, onRefresh: load, onLoadPrs: load, onOpenTask() {}, onOpenDocFile() {}, onOpenMediaDoc() {}, onOpenDecision() {} }}
      />
    </View>
  );
}

mount(() => <Fixture />);
