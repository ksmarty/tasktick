/**
 * Applies task mutation responses to the client cache immediately.
 *
 * Task mutations return the hydrated row they changed, but `useMutation` then
 * waits on `invalidate()` — a service worker acknowledgement plus a refetch.
 * That round trip is what let a subtask added in the editor stay invisible in
 * the detail sheet (and vice versa) until both were closed and reopened. These
 * helpers fold the response into every cached task read right away; the
 * follow-up invalidation still reconciles with the server afterwards.
 */
import { forget, writeCached } from './store';
import type { SubTask, Task } from './types';

export const TASK_CACHE_PREFIX = '/api/tasks';

export function taskDetailKey(id: string): string {
  return `${TASK_CACHE_PREFIX}/${id}`;
}

function isTask(value: unknown): value is Task {
  if (!value || typeof value !== 'object') return false;
  const task = value as Partial<Task>;
  return typeof task.id === 'string' && typeof task.title === 'string' && typeof task.status === 'string';
}

function toSubtask(task: Task): SubTask {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    completedAtMs: task.completedAtMs,
    sortOrder: task.sortOrder,
  };
}

/**
 * Merges a saved child into a parent's nested list. When the server would have
 * run `refreshParentStatus()` for this write, an incomplete child reopens a
 * parent that was completed directly — the local copy must agree.
 */
function withSubtask(parent: Task, childTask: Task, reconcileParent: boolean): Task {
  const child = toSubtask(childTask);
  const current = parent.subtasks ?? [];
  const exists = current.some((item) => item.id === child.id);
  const subtasks = exists
    ? current.map((item) => (item.id === child.id ? child : item))
    : [...current, child];

  let next: Task = { ...parent, subtasks };
  if (
    reconcileParent &&
    subtasks.length > 0 &&
    subtasks.some((item) => item.status !== 'completed') &&
    next.status === 'completed'
  ) {
    next = { ...next, status: 'todo', completedAtMs: null };
  }
  return next;
}

function withoutSubtask(parent: Task, childId: string): Task {
  const current = parent.subtasks;
  if (!current?.some((item) => item.id === childId)) return parent;

  const subtasks = current.filter((item) => item.id !== childId);
  let next: Task = { ...parent, subtasks };
  if (
    subtasks.length > 0 &&
    subtasks.some((item) => item.status !== 'completed') &&
    next.status === 'completed'
  ) {
    next = { ...next, status: 'todo', completedAtMs: null };
  }
  return next;
}

/**
 * Pure cache reducer for a saved task body. Returns the same reference when
 * nothing under this key changed, or `undefined` when the entry should be left
 * as-is (empty detail slots are not filled here).
 */
export function patchTaskCache(
  current: unknown,
  saved: Task,
  key: string,
  reconcileParent: boolean,
): unknown {
  if (key === taskDetailKey(saved.id)) {
    return isTask(current) ? saved : current;
  }

  if (Array.isArray(current)) {
    let changed = false;
    const next = current.map((item) => {
      if (!isTask(item)) return item;
      let patched: Task = item;
      if (item.id === saved.id) {
        patched = saved;
      } else if (
        saved.parentId === item.id ||
        item.subtasks?.some((subtask) => subtask.id === saved.id)
      ) {
        patched = withSubtask(item, saved, reconcileParent);
      }
      if (patched !== item) changed = true;
      return patched;
    });
    return changed ? next : current;
  }

  if (isTask(current)) {
    if (current.id === saved.id) return saved;
    if (
      saved.parentId === current.id ||
      current.subtasks?.some((subtask) => subtask.id === saved.id)
    ) {
      return withSubtask(current, saved, reconcileParent);
    }
  }
  return current;
}

/** Pure cache reducer for a removed task or subtask. */
export function removeTaskFromCache(current: unknown, id: string): unknown {
  if (Array.isArray(current)) {
    let changed = false;
    const next: unknown[] = [];
    for (const item of current) {
      if (!isTask(item)) {
        next.push(item);
        continue;
      }
      if (item.id === id) {
        changed = true;
        continue;
      }
      const patched = withoutSubtask(item, id);
      if (patched !== item) changed = true;
      next.push(patched);
    }
    return changed ? next : current;
  }

  if (isTask(current)) {
    if (current.id === id) return undefined;
    return withoutSubtask(current, id);
  }
  return current;
}

/**
 * Folds a create/update/complete response into the cache. `reconcileParent`
 * mirrors whether the server ran `refreshParentStatus()` for this mutation.
 */
export function cacheTaskSaved(saved: Task, reconcileParent: boolean): void {
  writeCached(TASK_CACHE_PREFIX, (current, key) =>
    patchTaskCache(current, saved, key, reconcileParent),
  );
}

/** Drops a deleted task from cached lists and removes it from any parent. */
export function cacheTaskRemoved(id: string): void {
  forget(taskDetailKey(id));
  writeCached(TASK_CACHE_PREFIX, (current, key) => {
    if (key === taskDetailKey(id)) return undefined;
    return removeTaskFromCache(current, id);
  });
}
