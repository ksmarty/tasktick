/**
 * Subtask roll-up and undo.
 *
 * A parent is complete exactly when every subtask is, so ticking the last one
 * finishes the parent and unticking any one reopens it. Adding a fresh open
 * subtask to a finished parent reopens that parent too — otherwise the new
 * work would be hidden behind a completed checkbox.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { completeTask, createTask, getTask, uncompleteTask } from '@/server/repos/tasks';
import { disposeTempDatabase, seedAccount, useTempDatabase } from './sync-helpers';

const ZONE = 'UTC';

let databaseFile = '';

beforeEach(async () => {
  databaseFile = await useTempDatabase();
});

afterEach(async () => {
  await disposeTempDatabase(databaseFile);
});

describe('subtask roll-up and undo', () => {
  it('completes the parent only when the last subtask is done, and undo reopens it', async () => {
    const { userId } = await seedAccount();
    const parent = await createTask(userId, { title: 'Trip' }, ZONE);
    const first = await createTask(userId, { title: 'Book flight', parentId: parent.id }, ZONE);
    const second = await createTask(userId, { title: 'Pack bag', parentId: parent.id }, ZONE);

    await completeTask(userId, first.id, ZONE);
    expect((await getTask(userId, parent.id))?.status).toBe('todo');

    await completeTask(userId, second.id, ZONE);
    const done = await getTask(userId, parent.id);
    expect(done?.status).toBe('completed');
    expect(done?.completedAtMs).not.toBeNull();

    await uncompleteTask(userId, first.id);
    const reopened = await getTask(userId, parent.id);
    expect(reopened?.status).toBe('todo');
    expect(reopened?.completedAtMs).toBeNull();
  });

  it('reopens a completed parent when a new open subtask is added', async () => {
    const { userId } = await seedAccount();
    const parent = await createTask(userId, { title: 'Trip' }, ZONE);
    const only = await createTask(userId, { title: 'Book flight', parentId: parent.id }, ZONE);
    await completeTask(userId, only.id, ZONE);
    expect((await getTask(userId, parent.id))?.status).toBe('completed');

    await createTask(userId, { title: 'Pack bag', parentId: parent.id }, ZONE);
    const reopened = await getTask(userId, parent.id);
    expect(reopened?.status).toBe('todo');
    expect(reopened?.subtasks).toHaveLength(2);
  });

  it('uncompleting an already-completed parent via its last subtask records one completion', async () => {
    const { userId } = await seedAccount();
    const parent = await createTask(userId, { title: 'Trip' }, ZONE);
    const only = await createTask(userId, { title: 'Book flight', parentId: parent.id }, ZONE);

    await completeTask(userId, only.id, ZONE);
    await uncompleteTask(userId, only.id);
    expect((await getTask(userId, only.id))?.status).toBe('todo');
    expect((await getTask(userId, parent.id))?.status).toBe('todo');
  });
});
