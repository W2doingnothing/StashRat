import type { Snapshot, Tweet } from "./types";

export type TaskFeed = {
  scope: string;
  tasks: Tweet[];
  firstIds: string;
  next: number;
  total: number;
  loading: boolean;
  error: string;
};

type TaskPage = Pick<Snapshot, "tasks" | "offset" | "total">;

// Only keep appended pages while the first page still describes the same result set.
export function refreshTaskFeed(old: TaskFeed | null, scope: string, page: TaskPage): TaskFeed {
  const firstIds = page.tasks.map((task) => task.id).join(",");
  if (old?.scope === scope && old.total === page.total && old.firstIds === firstIds) {
    return { ...old, tasks: [...page.tasks, ...old.tasks.slice(page.tasks.length)] };
  }
  return {
    scope,
    tasks: page.tasks,
    firstIds,
    next: page.tasks.length || page.total,
    total: page.total,
    loading: false,
    error: "",
  };
}

export function appendTaskPage(current: TaskFeed, page: TaskPage): TaskFeed {
  const seen = new Set(current.tasks.map((task) => task.id));
  const additions = [];
  for (const task of page.tasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    additions.push(task);
  }
  return {
    ...current,
    tasks: [...current.tasks, ...additions],
    next: page.offset === current.next && page.tasks.length ? page.offset + page.tasks.length : page.total,
    total: page.total,
    loading: false,
  };
}
