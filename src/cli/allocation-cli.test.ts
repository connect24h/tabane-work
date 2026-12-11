import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './main.ts';

describe('project allocate', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-allocation-cli-'));
    vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('PARDEV_HOME', join(dir, 'runs'));
    vi.stubEnv('TABANE_WORK_PACE', '');
    const repo = join(dir, 'demo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    run(['project', 'add', '--id', 'demo', '--repo', repo]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(argv: string[]) {
    let out = '';
    const code = runCli(argv, {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: () => undefined },
      dbPath: join(dir, 'work.db'),
      now: () => new Date('2026-12-11T00:00:00.000Z'),
      isInteractive: false,
    });
    return { code, out };
  }

  it('sets, shows and clears a project allocation with the recent starts', () => {
    const set = run(['project', 'allocate', 'demo', '--feature', '50', '--maintenance', '30', '--cost', '20']);
    expect(set).toEqual({
      code: 0,
      out: 'Allocation for demo: feature 50% / maintenance 30% / cost 20% (starts in the last 7 days: feature 0, maintenance 0, cost 0)\n',
    });
    expect(run(['project', 'allocate', 'demo']).out).toBe(set.out);
    expect(JSON.parse(run(['project', 'list', '--json']).out)[0].allocation).toEqual({ feature: 50, maintenance: 30, cost: 20 });
    expect(run(['project', 'allocate', 'demo', '--clear']).out).toBe('Allocation for demo: none\n');
  });

  it('refuses partial, malformed or contradictory allocations', () => {
    expect(() => run(['project', 'allocate', 'demo', '--feature', '50'])).toThrow(/Usage: project allocate/);
    expect(() => run(['project', 'allocate', 'demo', '--feature', '5x', '--maintenance', '45', '--cost', '50'])).toThrow(/Invalid percent "5x"/);
    expect(() => run(['project', 'allocate', 'demo', '--feature', '50', '--maintenance', '30', '--cost', '30'])).toThrow(/add up to 100/);
    expect(() => run(['project', 'allocate', 'demo', '--clear', '--feature', '100', '--maintenance', '0', '--cost', '0'])).toThrow(/Usage: project allocate/);
    expect(() => run(['project', 'allocate'])).toThrow(/Usage: project allocate/);
  });
});
