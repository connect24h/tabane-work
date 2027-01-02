import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './main.ts';

describe('goal CLI', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-goal-cli-'));
    vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('PARDEV_HOME', join(dir, 'runs'));
    vi.stubEnv('TABANE_WORK_PACE', '');
    for (const id of ['demo', 'other']) {
      const repo = join(dir, id);
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      exec(['project', 'add', '--id', id, '--repo', repo]);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function exec(argv: string[]) {
    let out = '';
    let err = '';
    const code = runCli(argv, {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      dbPath: join(dir, 'work.db'),
      now: () => new Date('2026-12-11T00:00:00.000Z'),
      isInteractive: false,
    });
    return { code, out, err };
  }

  function addGoal(project = 'demo'): number {
    const res = exec(['goal', 'add', '--project', project, '--title', 'Faster reviews', '--metric', 'median review wait (h)',
      '--baseline', '12', '--target', '4.5', '--due', '2026-12-31', '--json']);
    expect(res.code).toBe(0);
    return (JSON.parse(res.out) as { id: number }).id;
  }

  it('adds a goal and lists it with its metric, values and due date', () => {
    const id = addGoal();
    expect(exec(['goal', 'list']).out)
      .toBe(`#${String(id).padEnd(4)} demo           active   Faster reviews | median review wait (h): 12 -> 4.5 (now -) due 2026-12-31\n`);
    expect(JSON.parse(exec(['goal', 'list', '--json']).out)).toMatchObject([{ id, projectId: 'demo', baseline: 12, target: 4.5 }]);
  });

  it('updates values, clears one with none and closes the goal', () => {
    const id = addGoal();
    const updated = JSON.parse(exec(['goal', 'update', String(id), '--current', '8', '--due', 'none', '--json']).out);
    expect(updated).toMatchObject({ current: 8, dueDate: null, target: 4.5 });

    expect(exec(['goal', 'close', String(id), 'achieved']).out).toBe(`Goal #${id} -> achieved\n`);
    expect(exec(['goal', 'list']).out).toBe('No matching goals.\n');
    expect(exec(['goal', 'list', '--status', 'all']).out).toContain('achieved');
  });

  it.each([
    ['--due', '2026-02-30', '--due must be a valid calendar date (YYYY-MM-DD) or none'],
    ['--due', '2026-2-01', '--due must be a valid calendar date (YYYY-MM-DD) or none'],
    ['--title', '', '--title must be 1 to 200 characters'],
    ['--title', 'x'.repeat(201), '--title must be 1 to 200 characters'],
    ['--metric', '   ', '--metric must be 1 to 200 characters'],
    ['--metric', 'x'.repeat(201), '--metric must be 1 to 200 characters'],
  ])('rejects invalid %s on add and update without changing goals (case %#)', (option, value, message) => {
    const id = addGoal();
    const list = () => exec(['goal', 'list', '--status', 'all', '--json']).out;
    const original = list();
    const add = ['goal', 'add', '--project', 'demo'];
    if (option !== '--title') add.push('--title', 'New goal');
    if (option !== '--metric') add.push('--metric', 'Count');
    for (const cmd of [add, ['goal', 'update', String(id), '--current', '8']]) {
      expect(() => exec([...cmd, option, value])).toThrow(new Error(message));
      expect(list()).toBe(original);
    }
  });

  it('refuses malformed numbers, statuses and missing arguments', () => {
    const id = addGoal();
    expect(() => exec(['goal', 'update', String(id), '--target', '12abc'])).toThrow(/Invalid number "12abc"/);
    expect(() => exec(['goal', 'update', String(id), '--target', ''])).toThrow(/Invalid number/);
    expect(() => exec(['goal', 'close', String(id), 'finished'])).toThrow(/Usage: goal close/);
    expect(() => exec(['goal', 'add', '--project', 'demo', '--title', 'x'])).toThrow(/Usage: goal add/);
    expect(() => exec(['goal', 'list', '--status', 'open'])).toThrow(/Invalid value "open"/);
    expect(() => exec(['goal', 'forget'])).toThrow(/Unknown goal subcommand: forget/);
  });

  it('accepts decimal forms and negatives written with =, and refuses extra or non-decimal ids', () => {
    const id = addGoal();
    expect(JSON.parse(exec(['goal', 'update', String(id), '--baseline', '.5', '--target', '1e-3', '--current=-1', '--json']).out))
      .toMatchObject({ baseline: 0.5, target: 0.001, current: -1 });
    expect(() => exec(['goal', 'update', String(id), '2', '--title', 'x'])).toThrow(/Usage: goal update/);
    expect(() => exec(['goal', 'update', '0x1', '--title', 'x'])).toThrow(/Usage: goal update/);
    expect(() => exec(['goal', 'update', String(id), '--target', '0x10'])).toThrow(/Invalid number "0x10"/);
    const task = JSON.parse(exec(['task', 'add', '--project', 'demo', '--title', 'Plain', '--json']).out);
    expect(() => exec(['task', 'link', `0x${task.id.toString(16)}`, String(id)])).toThrow(/Usage: task link/);
  });

  it('keeps control characters in goal text out of the terminal', () => {
    exec(['goal', 'add', '--project', 'demo', '--title', 'Bad\u001b[2Jtitle', '--metric', 'm']);
    expect(exec(['goal', 'list']).out).not.toContain('\u001b');
  });

  it('links tasks to goals when adding them or later, and shows the link in the task list', () => {
    const id = addGoal();
    const created = JSON.parse(exec(['task', 'add', '--project', 'demo', '--title', 'Cache diffs', '--goal', String(id), '--json']).out);
    expect(created.goalId).toBe(id);
    expect(exec(['task', 'list']).out).toContain(`goal:#${id} Cache diffs`);

    const plain = JSON.parse(exec(['task', 'add', '--project', 'demo', '--title', 'Plain', '--json']).out);
    expect(exec(['task', 'link', String(plain.id), String(id)]).out).toBe(`Task #${plain.id} -> goal #${id}\n`);
    expect(exec(['task', 'link', String(plain.id), 'none']).out).toBe(`Task #${plain.id} -> no goal\n`);
    expect(() => exec(['task', 'link', String(plain.id), String(addGoal('other'))])).toThrow(/belongs to project other/);
    expect(() => exec(['task', 'add', '--project', 'demo', '--title', 'x', '--goal', 'abc'])).toThrow(/Invalid goal id/);
  });
});
