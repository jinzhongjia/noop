// The tasks the owner starred: a list only the owner fills, so what matters to them stays in sight after it is done.
// stars.json (synced): task id → when, and its title, which outlives the task's file. Kept apart from the task files:
// a run writes its task back from the copy it started with, and would drop a star set meanwhile.
import { existsSync, readFileSync } from "node:fs";
import { P, readDoc } from "./core";
import { writeFileAtomic } from "./integrity";

type Stars = Record<string, { at: string; title: string }>;
type Seen = { id: string; title: string; agent?: string; state?: string; updated?: string };
export type StarredTask = Seen & { starred_at: string };

const FILE = () => P("stars.json");
const FOLDERS = ["active", "inbox", "waiting", "blocked", "proposed", "done", "failed", "rejected"];
export const TASK_ID = /^T-[A-Z]?\d{4,}$/;

function load(): Stars {
  if (!existsSync(FILE())) return {};
  const all = JSON.parse(readFileSync(FILE(), "utf8"));
  return all && typeof all === "object" && !Array.isArray(all) ? all : {};
}

function find(id: string): Seen | undefined {
  for (const folder of FOLDERS) {
    const p = P("tasks", folder, `${id}.md`);
    if (!existsSync(p)) continue;
    const { meta: m } = readDoc(p);
    const state = folder === "rejected" ? "cancelled" : folder === "waiting" && (m.wake_at || m.wait_kind) ? "parked" : folder;
    return { id, title: m.title ?? id, agent: m.agent, state, updated: m.finished ?? m.cancelled ?? m.started ?? m.created };
  }
}

/** Stars a task or takes the star back. False when there is no such task, or nothing changed. */
export function starTask(id: string, on: boolean, now = new Date().toISOString()): boolean {
  if (!TASK_ID.test(id)) return false;
  const all = load(); // an unreadable list throws here: writing over it would lose every star
  if (!!all[id] === on) return false;
  if (on) {
    const t = find(id);
    if (!t) return false;
    all[id] = { at: now, title: t.title };
  } else delete all[id];
  writeFileAtomic(FILE(), JSON.stringify(all, null, 1) + "\n");
  return true;
}

/** The starred tasks as they stand now, the newest star first. `seen`: tasks already read for the dashboard. */
export function starredTasks(seen: Seen[] = []): StarredTask[] {
  let all: Stars;
  try { all = load(); } catch { return []; }
  return Object.entries(all).filter(([id]) => TASK_ID.test(id)).map(([id, s]) => {
    const t = seen.find((x) => x.id === id) ?? find(id);
    return { id, title: t?.title || s.title || id, agent: t?.agent, state: t?.state, updated: t?.updated, starred_at: String(s.at ?? "") };
  }).sort((a, b) => b.starred_at.localeCompare(a.starred_at));
}
