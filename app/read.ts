// One record per event, shared by the main chat and all channel views on this device.
type ReadEvent = { id: string; ts: string; kind: string; text: string; thread?: boolean; from?: string; settings_updated?: boolean };
export type MessageReadState = { through: string; ids: string[]; marked?: string[] };

/** Hub housekeeping that changed settings: hidden from the chat and never counted unread (structured, with legacy text fallback). */
export function isSettingsUpdate(e: { kind?: string; from?: string; text?: string; settings_updated?: boolean }): boolean {
  return e.settings_updated === true || (e.kind === "system" && /^⚙️\s*(?:设置已更新|settings updated|owner changed settings)/i.test(e.text ?? ""));
}

const quiet = (e: ReadEvent) => e.kind === "system" && (/^hub/.test(e.from ?? "") || isSettingsUpdate(e));

// Cached Sets per state object: isRead runs for every message on every render; rebuild only when state changes.
type ReadSets = { ids: Set<string>; marked: Set<string> };
const setCache = new WeakMap<MessageReadState, ReadSets>();
function setsOf(state: MessageReadState): ReadSets {
  let s = setCache.get(state);
  if (!s) {
    s = { ids: new Set(state.ids), marked: new Set(state.marked ?? []) };
    setCache.set(state, s);
  }
  return s;
}
function withSets(state: MessageReadState, sets: ReadSets): MessageReadState {
  setCache.set(state, sets);
  return state;
}

export const isRead = (e: ReadEvent, state: MessageReadState) => {
  if (e.kind === "owner" || quiet(e)) return true;
  const s = setsOf(state);
  return !s.marked.has(e.id) && (e.ts <= state.through || s.ids.has(e.id));
};

export function unreadEvents<T extends ReadEvent>(events: T[], state: MessageReadState): T[] {
  const s = setsOf(state);
  return events.filter((e) => !e.thread && e.kind !== "owner" && !quiet(e) && (s.marked.has(e.id) || (e.ts > state.through && !s.ids.has(e.id))));
}

/**
 * Mark `events` read. `universe` is every event on the device when available: `through` advances across the
 * contiguous read prefix and the per-event ids are compacted away, keeping explicit unread marks blocking.
 */
export function markRead(state: MessageReadState, events: ReadEvent[], universe: ReadEvent[] = events): MessageReadState {
  const old = setsOf(state);
  const add = events.filter((e) => e.kind !== "owner" && !e.thread && !quiet(e) && e.ts > state.through && !old.ids.has(e.id) && !old.marked.has(e.id));
  if (!add.length) return state;
  const ids = new Set(old.ids);
  for (const e of add) ids.add(e.id);
  const marked = new Set(old.marked);
  const all = [...universe, ...add].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const tsById = new Map<string, string>();
  for (const e of all) if (!tsById.has(e.id)) tsById.set(e.id, e.ts);
  let through = state.through;
  for (const e of all) {
    if (e.ts <= through) continue;
    if (e.kind === "owner" || quiet(e) || e.thread) continue;
    if (marked.has(e.id)) break;
    if (ids.has(e.id)) { through = e.ts; continue; }
    break;
  }
  for (const id of [...ids]) {
    const ts = tsById.get(id);
    if (ts !== undefined && ts <= through) ids.delete(id);
  }
  const next: MessageReadState = { ...state, through, ids: [...ids] };
  return withSets(next, { ids, marked });
}

export function toggleMessageRead(state: MessageReadState, e: ReadEvent): MessageReadState {
  const old = setsOf(state);
  const marked = new Set(old.marked);
  const ids = new Set(old.ids);
  if (isRead(e, state)) marked.add(e.id);
  else {
    marked.delete(e.id);
    ids.add(e.id);
  }
  return withSets({ ...state, marked: [...marked], ids: [...ids] }, { ids, marked });
}
