/**
 * Interactive subtasks in the task popup and editor.
 *
 * Both surfaces expose a "Has subtasks" toggle, grow an inline `SubTaskList`
 * when it is on, create children with `parentId`, and offer Undo on the toast
 * fired by completing a subtask. `ItemDetailSheet` also reads the task live so
 * the parent rollup and new children land without reopening the sheet.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (relative: string): string =>
  readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

const DETAIL = source('src/components/tasks/ItemDetailSheet.tsx');
const EDITOR = source('src/components/tasks/TaskEditorSheet.tsx');

describe('subtask controls in the task surfaces', () => {
  it('gates the task popup subtask list behind a toggle', () => {
    expect(DETAIL).toContain('Has subtasks');
    expect(DETAIL).toContain('checked={showSubtasks}');
    expect(DETAIL).toContain('onCheckedChange={setSubtasksOpen}');
    expect(DETAIL).toContain('{showSubtasks ? (');
    expect(DETAIL).toContain('<SubTaskList');
    expect(DETAIL).toContain('parentId: task.id');
  });

  it('reads the task live in the popup so created and completed subtasks render', () => {
    expect(DETAIL).toContain('useResource<Task>');
    expect(DETAIL).toContain('activeTask = task ? (taskDetail.data ?? task) : null');
  });

  it('offers undo after completing a subtask in the popup and editor', () => {
    for (const text of [DETAIL, EDITOR]) {
      expect(text).toContain('Subtask completed');
      expect(text).toContain("label: 'Undo'");
      expect(text).toContain('actions.complete(subtask, true)');
    }
  });

  it('gates the editor subtask list behind its toggle', () => {
    expect(EDITOR).toContain('Has subtasks');
    expect(EDITOR).toContain('checked={subtasksOpen}');
    expect(EDITOR).toContain('{subtasksOpen ? (');
    expect(EDITOR).toContain('<SubTaskList');
  });
});
