import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TabaneStatusOutput } from '../domain/budget.ts';
import { runCli } from './main.ts';

const MOCK_STATUS: TabaneStatusOutput = {
  windows: [
    {
      source: 'claude',
      window: '7d',
      resetsAt: '2026-12-09T17:00:00.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 6,
      elapsed: 0.34,
      projectedPercent: 17.5,
      unusedPercent: 82.5,
      stale: false,
    },
    {
      source: 'codex',
      window: '7d',
      resetsAt: '2026-12-10T08:30:42.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 9,
      elapsed: 0.25,
      projectedPercent: 36,
      unusedPercent: 64,
      stale: false,
    },
    {
      source: 'agy',
      window: '5h',
      resetsAt: '2026-12-05T05:35:15.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 19,
      elapsed: 0.4,
      projectedPercent: 48,
      unusedPercent: 52,
      stale: false,
    },
    {
      source: 'agy',
      window: '7d',
      resetsAt: '2026-12-08T05:58:47.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 18,
      elapsed: 0.55,
      projectedPercent: 33,
      unusedPercent: 67,
      stale: false,
    },
  ],
  failures: [],
  warning: false,
};

describe('tabane-work CLI', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-cli-'));
    dbPath = join(dir, 'work.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function exec(argv: string[]) {
    let out = '';
    let err = '';
    const code = runCli(argv, {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      dbPath,
      readStatus: () => MOCK_STATUS,
      now: () => new Date('2026-12-05T02:36:00.000Z'),
    });
    return { code, out, err };
  }

  it('should output JSON budget with recommended worker', () => {
    const res = exec(['budget', '--kind', 'implement', '--json']);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out) as { mode: string; recommended: { worker: string } };
    expect(parsed.mode).toBe('accelerate');
    expect(['claude', 'codex', 'agy']).toContain(parsed.recommended.worker);
  });

  it('should support full project, task, dry-run dispatch, and HTML board workflow', () => {
    expect(exec(['project', 'add', '--id', 'demo', '--repo', '/tmp/demo']).code).toBe(0);
    const low = exec([
      'task', 'propose', '--project', 'demo', '--title', 'Add tests',
      '--category', 'test', '--risk', 'low', '--json',
    ]);
    expect(low.code).toBe(0);
    expect((JSON.parse(low.out) as { status: string }).status).toBe('ready');

    const dry = exec(['dispatch', '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    const dryJson = JSON.parse(dry.out) as { plan: { assignments: unknown[] } };
    expect(dryJson.plan.assignments).toHaveLength(1);

    const htmlPath = join(dir, 'work.html');
    expect(exec(['board', '-o', htmlPath]).code).toBe(0);
    const html = readFileSync(htmlPath, 'utf-8');
    expect(html).toContain('tabane-work');
    expect(html).toContain('Add tests');
  });
});
