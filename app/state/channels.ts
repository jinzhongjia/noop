import { cleanup, effect, signal, untracked } from "nsh";
import { type Channel, channelDigest, sortChannels } from "../channels";
import type { Hub } from "../net/hub-client";
import type { MessageReads } from "./reads";

/** How many channels the open Channels section lists before the rest fold under "More" (owner, T-10851: 5-10). */
export const CHANNELS_SHOWN = 8;

/** Channel snapshots refresh from pushed task/channel revisions, never on a timer. */
export function createChannels(hub: Hub, reads: MessageReads) {
  const list = signal<Channel[]>([]);
  let generation = 0;
  const load = async () => {
    const mine = ++generation;
    const r = await hub.api("GET", "/api/channels").catch(() => null);
    if (mine === generation && r?.ok && Array.isArray(r.data.channels)) list.set(sortChannels(r.data.channels as Channel[]));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = "";
  effect(() => {
    const st = hub.status();
    // A revision covers channel metadata and membership; older primaries send none, so fall back to task/decision diffs.
    const next = st?.channels_revision !== undefined
      ? `rev:${st.channels_revision}`
      : JSON.stringify(["legacy", st?.tasks, st?.decisions, st?.recent?.map((t) => [t.id, t.updated])]);
    if (next === revision) return;
    revision = next;
    clearTimeout(timer); timer = setTimeout(() => void load(), 150);
  });
  cleanup(() => { clearTimeout(timer); generation++; });
  return {
    list, load, reads,
    unread: (c: Channel) => {
      const refs = new Set(c.refs ?? c.items.filter((i) => i.kind !== "report").map((i) => i.id));
      // the same messages the channel shows, so opening it clears exactly what was counted
      return channelDigest(reads.unread(), [...refs], c.slug, Infinity).length;
    },
    async save(slug: string, patch: { name?: string; goal?: string; archived?: boolean }) {
      generation++;
      const r = await hub.api("POST", "/api/channels", { slug, ...patch });
      if (r.ok) list.set(sortChannels(untracked(list).map((c) => (c.slug === slug ? { ...c, ...(patch.name ? { name: patch.name } : {}), ...(patch.goal !== undefined ? { goal: patch.goal } : {}), ...(patch.archived !== undefined ? { status: patch.archived ? "archived" : "active" } : {}) } : c))));
      return r.ok;
    },
  };
}
export type Channels = ReturnType<typeof createChannels>;
