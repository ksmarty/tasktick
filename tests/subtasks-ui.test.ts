/**
 * Interactive subtasks in the task popup and editor.
 *
 * Both surfaces offer a "Has subtasks" control, grow an inline `SubTaskList`
 * when it is on, create children with `parentId`, and offer Undo on the toast
 * fired by completing a subtask. The popup puts its toggle in the title bar
 * beside Edit, while the editor keeps a switch in the form. Both read the task
 * live so subtask writes cross between the surfaces without reopening them.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (relative: string): string =>
  readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

const DETAIL = source('src/components/tasks/ItemDetailSheet.tsx');
const EDITOR = source('src/components/tasks/TaskEditorSheet.tsx');
const SUBTASKS = source('src/components/tasks/SubTaskList.tsx');

describe('subtask controls in the task surfaces', () => {
  it('puts the task popup subtask toggle button left of Edit', () => {
    expect(DETAIL).toContain('aria-label="Has subtasks"');
    expect(DETAIL).toContain('aria-pressed={showSubtasks}');
    expect(DETAIL).toContain('onClick={() => setSubtasksOpen(!showSubtasks)}');
    expect(DETAIL).not.toContain('onCheckedChange={setSubtasksOpen}');
    expect(DETAIL).toContain(': showSubtasks ? (');
    expect(DETAIL).toContain('<SubTaskList');
    expect(DETAIL).toContain('compact');
    expect(DETAIL).toContain('showProgress={false}');
    expect(DETAIL).toContain('parentId: task.id');
    const toggle = DETAIL.indexOf('aria-label="Has subtasks"');
    const edit = DETAIL.indexOf('aria-label="Edit"');
    expect(toggle).toBeGreaterThan(-1);
    expect(edit).toBeGreaterThan(toggle);
  });

  it('reads the task live in both popup and editor so subtask writes cross surfaces', () => {
    expect(DETAIL).toContain('useResource<Task>');
    expect(DETAIL).toContain('activeTask = task ? (taskDetail.data ?? task) : null');
    expect(EDITOR).toContain('const activeTask = task ? (taskDetail.data ?? task) : null');
    expect(EDITOR).toContain('activeTask?.subtasks ?? []');
    expect(EDITOR).toContain('useResource<Task>');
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

  it('keeps the shared subtask list flat, compactable, and optionally counter-less', () => {
    expect(SUBTASKS).not.toContain('bg-card');
    expect(SUBTASKS).toContain('compact?: boolean');
    expect(SUBTASKS).toContain('showProgress?: boolean');
    expect(SUBTASKS).toContain('showProgress && subtasks.length');
  });
});
