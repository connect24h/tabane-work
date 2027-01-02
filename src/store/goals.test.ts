import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { GoalStore, type GoalCloseStatus } from './goals.ts';
import { WorkDb } from './work-db.ts';

const T0 = new Date('2026-12-11T00:00:00.000Z');
const T1 = new Date('2026-12-12T00:00:00.000Z');
const T2 = new Date('2026-12-13T00:00:00.000Z');

describe('goals', () => {
  let dir: string;
  let db: WorkDb;

  function addProject(id: string): void {
    db.upsertProject({
      id, repoPath: `/tmp/tabane-work-goals/${id}`, defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
  }

  function addTask(projectId: string, goalId?: number) {
    return db.createTask({
      projectId, title: 'Shorten review wait', description: '', kind: 'implement', category: 'feature',
      risk: 'medium', priority: 50, proposed: false, createdBy: 'user', ...(goalId === undefined ? {} : { goalId }),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-goals-'));
    db = new WorkDb(join(dir, 'work.db'));
    addProject('demo');
    addProject('other');
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds a goal with its metric, values and due date', () => {
    const goal = db.goals.add('demo', {
      title: '  Faster reviews ', metric: 'median review wait (hours)', baseline: 12, target: 4, current: 12, dueDate: '2026-12-31',
    }, T0);
    expect(goal).toEqual({
      id: goal.id, projectId: 'demo', title: 'Faster reviews', metric: 'median review wait (hours)',
      baseline: 12, target: 4, current: 12, dueDate: '2026-12-31', status: 'active',
      createdAt: T0.toISOString(), updatedAt: T0.toISOString(), closedAt: null,
    });
    expect(db.goals.get(goal.id)).toEqual(goal);
  });

  it('leaves optional values empty and rejects invalid input', () => {
    expect(db.goals.add('demo', { title: 'Keep costs flat', metric: 'monthly cost' }, T0))
      .toMatchObject({ baseline: null, target: null, current: null, dueDate: null });
    expect(() => db.goals.add('missing', { title: 'x', metric: 'y' }, T0)).toThrow(/Unknown project: missing/);
    expect(() => db.goals.add('demo', { title: ' ', metric: 'y' }, T0)).toThrow();
    expect(() => db.goals.add('demo', { title: 'x', metric: 'y', dueDate: '2026-02-30' }, T0)).toThrow(/due date/);
    expect(() => db.goals.add('demo', { title: 'x', metric: 'y', target: Number.NaN }, T0)).toThrow();
  });

  it('lists active goals by default and every goal on request', () => {
    const open = db.goals.add('demo', { title: 'Open', metric: 'm' }, T0);
    const done = db.goals.add('demo', { title: 'Done', metric: 'm' }, T0);
    const elsewhere = db.goals.add('other', { title: 'Elsewhere', metric: 'm' }, T0);
    db.goals.close(done.id, 'achieved', T1);

    expect(db.goals.list().map((g) => g.id)).toEqual([open.id, elsewhere.id]);
    expect(db.goals.list({ projectId: 'demo' }).map((g) => g.id)).toEqual([open.id]);
    expect(db.goals.list({ projectId: 'demo', status: 'all' }).map((g) => g.id)).toEqual([open.id, done.id]);
    expect(db.goals.list({ status: 'achieved' }).map((g) => g.id)).toEqual([done.id]);
  });

  it('updates the given fields, clears values set to null and keeps the rest', () => {
    const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours', baseline: 12, target: 4, dueDate: '2026-12-31' }, T0);
    const updated = db.goals.update(goal.id, { current: 8, dueDate: null }, T1);
    expect(updated).toMatchObject({ title: 'Faster reviews', baseline: 12, target: 4, current: 8, dueDate: null, updatedAt: T1.toISOString() });
    expect(() => db.goals.update(goal.id, {}, T1)).toThrow(/Nothing to update/);
    expect(() => db.goals.update(999, { current: 1 }, T1)).toThrow(/Goal not found: 999/);
  });

  it('closes a goal once and refuses to change a closed goal', () => {
    const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
    expect(db.goals.close(goal.id, 'dropped', T1)).toMatchObject({ status: 'dropped', closedAt: T1.toISOString() });
    expect(() => db.goals.close(goal.id, 'achieved', T1)).toThrow(/already dropped/);
    expect(() => db.goals.update(goal.id, { current: 1 }, T1)).toThrow(/already dropped/);
    const open = db.goals.add('demo', { title: 'Open', metric: 'm' }, T0);
    expect(() => db.goals.close(open.id, 'active' as never, T1)).toThrow(/Invalid closing status/);
  });

  describe('when another CLI closes the goal between the check and the write', () => {
    let raw: DatabaseSync;
    const opened: DatabaseSync[] = [];

    /** A store on its own connection whose next goal UPDATE is preceded by a competing write from another CLI. */
    function racingStore(compete: () => void): GoalStore {
      raw = new DatabaseSync(join(dir, 'work.db'));
      opened.push(raw);
      let pending = true;
      const racing = new Proxy(raw, {
        get(target, prop) {
          if (prop !== 'prepare') return Reflect.get(target, prop, target) as unknown;
          return (sql: string) => {
            if (pending && sql.startsWith('UPDATE goals')) {
              pending = false;
              compete();
            }
            return target.prepare(sql);
          };
        },
      });
      return new GoalStore(racing);
    }

    function addClosedMeanwhile(status: GoalCloseStatus) {
      const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours', baseline: 12, target: 4, current: 8 }, T0);
      const store = racingStore(() => {
        db.goals.update(goal.id, { current: 4 }, T1);
        db.goals.close(goal.id, status, T1);
      });
      return { goal, store, settled: () => db.goals.get(goal.id) };
    }

    afterEach(() => {
      for (const connection of opened.splice(0)) connection.close();
    });

    it('keeps the closed metrics and reports the conflict to a later update', () => {
      const { goal, store, settled } = addClosedMeanwhile('achieved');
      const before = { ...goal, current: 4, status: 'achieved', updatedAt: T1.toISOString(), closedAt: T1.toISOString() };
      expect(() => store.update(goal.id, { current: 99, target: 1, title: 'Rewritten' }, T2))
        .toThrow(/Conflict: goal #\d+ is already achieved/);
      expect(settled()).toEqual(before);
    });

    it('keeps the closing status and time and reports the conflict to a later close', () => {
      const { goal, store, settled } = addClosedMeanwhile('achieved');
      expect(() => store.close(goal.id, 'dropped', T2)).toThrow(/Conflict: goal #\d+ is already achieved/);
      expect(settled()).toMatchObject({ status: 'achieved', closedAt: T1.toISOString(), updatedAt: T1.toISOString(), current: 4 });

      const other = addClosedMeanwhile('dropped');
      expect(() => other.store.close(other.goal.id, 'achieved', T2)).toThrow(/Conflict: goal #\d+ is already dropped/);
      expect(other.settled()).toMatchObject({ status: 'dropped', closedAt: T1.toISOString(), updatedAt: T1.toISOString() });
    });

    it('reports the conflict when the goal is removed meanwhile', () => {
      const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
      const store = racingStore(() => { raw.prepare('DELETE FROM goals WHERE id = ?').run(goal.id); });
      expect(() => store.update(goal.id, { current: 1 }, T2)).toThrow(/Conflict: goal #\d+ was removed/);
    });

    it('still writes when nothing competes', () => {
      const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
      const store = racingStore(() => undefined);
      expect(store.update(goal.id, { current: 6 }, T1)).toMatchObject({ current: 6, status: 'active' });
      expect(store.close(goal.id, 'achieved', T2)).toMatchObject({ current: 6, status: 'achieved', closedAt: T2.toISOString() });
    });
  });

  it('links a task to an active goal of the same project when it is created or later', () => {
    const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
    expect(addTask('demo', goal.id).goalId).toBe(goal.id);

    const task = addTask('demo');
    expect(task.goalId).toBeNull();
    expect(db.linkTaskToGoal(task.id, goal.id, T0).updatedAt).toBe(T0.toISOString());
    expect(db.linkTaskToGoal(task.id, null, T1).updatedAt).toBe(T1.toISOString());
    const closed = db.rejectTask(task.id, 'closed', T1);
    expect(db.linkTaskToGoal(task.id, goal.id, T2)).toMatchObject({ goalId: goal.id, updatedAt: closed.updatedAt });
    expect(db.linkTaskToGoal(task.id, null, T2)).toMatchObject({ goalId: null, updatedAt: closed.updatedAt });
  });

  it('refuses links to a goal of another project, a closed goal or a missing one', () => {
    const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
    const elsewhere = db.goals.add('other', { title: 'Elsewhere', metric: 'm' }, T0);
    const task = addTask('demo');
    expect(() => db.linkTaskToGoal(task.id, elsewhere.id)).toThrow(/belongs to project other/);
    expect(() => addTask('demo', elsewhere.id)).toThrow(/belongs to project other/);
    expect(() => db.linkTaskToGoal(task.id, 999)).toThrow(/Goal not found: 999/);
    expect(() => db.linkTaskToGoal(999, goal.id)).toThrow(/Task not found: 999/);
    db.goals.close(goal.id, 'achieved', T1);
    expect(() => db.linkTaskToGoal(task.id, goal.id)).toThrow(/already achieved/);
  });

  it('unlinks tasks when their goal is deleted with its project', () => {
    const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, T0);
    const task = addTask('other');
    const raw = new DatabaseSync(join(dir, 'work.db'));
    raw.exec('PRAGMA foreign_keys = ON');
    raw.prepare('UPDATE tasks SET goal_id = ? WHERE id = ?').run(goal.id, task.id);
    raw.prepare('DELETE FROM projects WHERE id = ?').run('demo');
    raw.close();
    expect(db.goals.get(goal.id)).toBeNull();
    expect(db.getTask(task.id)?.goalId).toBeNull();
  });

  it('adds the goal column to a database created before goals existed', () => {
    db.close();
    const path = join(dir, 'old.db');
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready', priority INTEGER NOT NULL DEFAULT 50, created_by TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    raw.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, autonomy_json TEXT NOT NULL,
      test_command TEXT, source_manifest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    raw.prepare('INSERT INTO tasks (project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('demo', 'Old task', 't', 't');
    raw.close();
    db = new WorkDb(path);
    expect(db.listTasks().map((t) => [t.title, t.goalId])).toEqual([['Old task', null]]);
    const columns = new DatabaseSync(path).prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    expect(columns).toContain('goal_id');
    expect(db.goals.list()).toEqual([]);
  });
});
