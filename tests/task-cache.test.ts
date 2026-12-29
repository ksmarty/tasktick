/**
 * A task write returns the hydrated row it changed. The cache folds that body
 * into every matching read synchronously, before the service-worker
 * invalidation/refetch round trip, so the popup and editor agree on subtasks
 * immediately instead of only after both are closed and reopened.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  patchTaskCache,
  removeTaskFromCache,
  taskDetailKey,
} from '@/lib/task-cache';
import type { SubTask, Task } from '@/lib/types';

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'parent',
    title: 'Parent',
    status: 'todo',
    completedAtMs: null,
    sortOrder: '0',
    parentId: null,
    ...overrides,
  } as Task;
}

function subtask(overrides: Partial<SubTask> = {}): SubTask {
  return {
    id: 'child',
    title: 'Child',
    status: 'todo',
    completedAtMs: null,
    sortOrder: '0',
    ...overrides,
  };
}

describe('task-cache saved-task reducer', () => {
  it('adds a new subtask to both the cached parent detail and the task list', () => {
    const parent = task();
    const saved = task({ id: 'new', title: 'New child', parentId: 'parent' });

    const list = patchTaskCache([parent], saved, '/api/tasks', true) as Task[];
    expect(list[0].subtasks).toEqual([
      {
        id: 'new',
        title: 'New child',
        status: 'todo',
        completedAtMs: null,
        sortOrder: '0',
      },
    ]);

    const detail = patchTaskCache(parent, saved, taskDetailKey('parent'), true) as Task;
    expect(detail.subtasks?.map((item) => item.id)).toEqual(['new']);
  });

  it('replaces the matching cached detail with the hydrated saved task', () => {
    const stale = task({ subtasks: [subtask({ title: 'Old' })] });
    const saved = task({
      subtasks: [
        subtask({ title: 'Old' }),
        subtask({ id: 'second', title: 'Second' }),
      ],
    });

    expect(patchTaskCache(stale, saved, taskDetailKey('parent'), false)).toBe(saved);
  });

  it('updates an existing child in place rather than appending a duplicate', () => {
    const parent = task({ subtasks: [subtask({ title: 'Before' })] });
    const saved = task({ id: 'child', title: 'After', parentId: 'parent' });

    const next = patchTaskCache(parent, saved, taskDetailKey('parent'), false) as Task;
    expect(next.subtasks).toHaveLength(1);
    expect(next.subtasks?.[0].title).toBe('After');
  });

  it('reopens a completed parent only for writes that reconcile parent status', () => {
    const parent = task({
      status: 'completed',
      completedAtMs: 100,
      subtasks: [subtask({ status: 'completed', completedAtMs: 100 })],
    });
    const reopenedChild = task({ id: 'child', title: 'Child', parentId: 'parent' });

    const reconciled = patchTaskCache(parent, reopenedChild, taskDetailKey('parent'), true) as Task;
    expect(reconciled.status).toBe('todo');
    expect(reconciled.completedAtMs).toBeNull();

    const patched = patchTaskCache(parent, reopenedChild, taskDetailKey('parent'), false) as Task;
    expect(patched.status).toBe('completed');
    expect(patched.completedAtMs).toBe(100);
  });

  it('leaves entries that do not contain the changed task untouched', () => {
    const other = task({ id: 'other' });
    const saved = task({ id: 'elsewhere', parentId: 'other-parent' });

    const original = [other];
    expect(patchTaskCache(original, saved, '/api/tasks', true)).toBe(original);
    expect(patchTaskCache(other, saved, taskDetailKey('other'), true)).toBe(other);
  });
});

describe('task-cache removed-task reducer', () => {
  it('strips the deleted subtask from lists and parent details', () => {
    const parent = task({
      subtasks: [
        subtask({ id: 'a' }),
        subtask({ id: 'b', title: 'Keep' }),
      ],
    });

    const list = removeTaskFromCache([parent], 'a') as Task[];
    expect(list[0].subtasks?.map((item) => item.id)).toEqual(['b']);

    const detail = removeTaskFromCache(parent, 'a') as Task;
    expect(detail.subtasks?.map((item) => item.id)).toEqual(['b']);
  });

  it('removes a top-level task and reopens a completed parent when an incomplete child remains', () => {
    const parent = task({
      status: 'completed',
      completedAtMs: 100,
      subtasks: [
        subtask({ id: 'done', status: 'completed', completedAtMs: 100 }),
        subtask({ id: 'left', status: 'todo' }),
      ],
    });

    const next = removeTaskFromCache([parent], 'done') as Task[];
    expect(next[0].status).toBe('todo');
    expect(next[0].completedAtMs).toBeNull();
    expect(next[0].subtasks?.map((item) => item.id)).toEqual(['left']);

    expect(removeTaskFromCache([parent], 'parent')).toEqual([]);
  });

  it('returns the same reference when nothing matched', () => {
    const parent = task({ subtasks: [subtask()] });
    expect(removeTaskFromCache(parent, 'missing')).toBe(parent);
    const list = [parent];
    expect(removeTaskFromCache(list, 'missing')).toBe(list);
  });
});

describe('task actions wire the synchronous cache patch', () => {
  const ACTIONS = readFileSync(
    new URL('../src/components/tasks/useTaskActions.ts', import.meta.url),
    'utf8',
  );

  it('folds complete, create, patch and remove responses into the cache', () => {
    expect(ACTIONS).toContain('cacheTaskSaved(result.task, true)');
    expect(ACTIONS).toContain('cacheTaskSaved(saved, true)');
    expect(ACTIONS).toContain('cacheTaskSaved(saved, false)');
    expect(ACTIONS).toContain('cacheTaskRemoved(id)');
  });

  it('patches before returning to the mutation hook that awaits invalidation', () => {
    const completePatch = ACTIONS.indexOf('cacheTaskSaved(result.task, true)');
    const completeReturn = ACTIONS.indexOf('return result;', completePatch);
    expect(completePatch).toBeGreaterThan(-1);
    expect(completeReturn).toBeGreaterThan(completePatch);

    const createPatch = ACTIONS.indexOf('cacheTaskSaved(saved, true)');
    const createReturn = ACTIONS.indexOf('return saved;', createPatch);
    expect(createPatch).toBeGreaterThan(-1);
    expect(createReturn).toBeGreaterThan(createPatch);
  });
});
