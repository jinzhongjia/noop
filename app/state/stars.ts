// The tasks the owner starred: a press shows at once, and the hub's list (Status.stars) takes over when it agrees.
import { computed, effect, signal, untracked } from "nsh";
import type { StarredTask, Status, TaskInfo } from "../hub";

/** How long a press stands without the hub's list agreeing: through the cloud the primary may be away for a while. */
const STANDS_MS = 120_000;
type Press = { on: boolean; task: StarredTask };

export function createStars(status: () => Status | null, api: (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number }>) {
  const pressed = signal<ReadonlyMap<string, Press>>(new Map());
  const drop = (id: string, press: Press) => {
    if (untracked(pressed).get(id) === press) pressed.update((m) => { const next = new Map(m); next.delete(id); return next; });
  };
  const saved = () => status()?.stars ?? [];
  // the hub has it: its copy is the one shown from now on
  effect(() => {
    const ids = new Set(saved().map((t) => t.id));
    untracked(() => { for (const [id, p] of pressed()) if (ids.has(id) === p.on) drop(id, p); });
  });
  const list = computed((): StarredTask[] => {
    const now = pressed(), kept = saved().filter((t) => !now.has(t.id));
    return [...[...now.values()].filter((p) => p.on).map((p) => p.task).reverse(), ...kept];
  });
  const ids = computed(() => new Set(list().map((t) => t.id)));
  return {
    /** The hub keeps stars (an older one does not, and then nothing offers them). */
    ready: () => Array.isArray(status()?.stars),
    list,
    has: (id: string) => ids().has(id),
    /** Stars the task, or takes its star back. False when the hub did not take it. */
    async toggle(t: Pick<TaskInfo, "id" | "title" | "agent" | "state">): Promise<boolean> {
      const on = !untracked(ids).has(t.id);
      const press: Press = { on, task: { id: t.id, title: t.title, agent: t.agent, state: t.state, starred_at: new Date().toISOString() } };
      pressed.update((m) => new Map(m).set(t.id, press));
      const r = await api("POST", "/api/tasks/star", { id: t.id, on });
      if (r.ok) setTimeout(() => drop(t.id, press), STANDS_MS);
      else drop(t.id, press);
      return r.ok;
    },
  };
}
export type Stars = ReturnType<typeof createStars>;
