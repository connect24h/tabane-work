import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabaneStatusOutput, TabaneWindow } from '../domain/budget.ts';
import { readTabaneStatus } from './tabane-status.ts';

const { spawnStatus } = vi.hoisted(() => ({
  spawnStatus: vi.fn<() => Pick<SpawnSyncReturns<string>, 'stdout' | 'stderr' | 'status'>>(),
}));
vi.mock('node:child_process', () => ({ spawnSync: spawnStatus }));

const OBSERVED_AT = '2026-12-05T00:00:00.000Z';
const DEFAULT_RESET = '2026-12-09T00:00:00.000Z';

function windowFor(source: string, overrides: Partial<TabaneWindow> = {}): TabaneWindow {
  return {
    source,
    window: '7d',
    resetsAt: DEFAULT_RESET,
    observedAt: OBSERVED_AT,
    level: 'ok',
    usedPercent: 20,
    elapsed: 0.4,
    projectedPercent: 50,
    unusedPercent: 50,
    stale: false,
    ...overrides,
  };
}

describe('readTabaneStatus', () => {
  let dir: string;
  let cachePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-status-'));
    cachePath = join(dir, 'tabane', 'status-cache.json');
    vi.stubEnv('TABANE_WORK_STATE_DIR', undefined);
    vi.stubEnv('XDG_STATE_HOME', dir);
    vi.setSystemTime(new Date(OBSERVED_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function read(windows: TabaneWindow[], metadata: Partial<Omit<TabaneStatusOutput, 'windows'>> = {}) {
    const status = { windows, failures: [], warning: false, ...metadata };
    spawnStatus.mockReturnValueOnce({ stdout: JSON.stringify(status), stderr: '', status: status.warning ? 2 : 0 });
    return readTabaneStatus({ tabaneBin: 'tabane-fixture' });
  }

  it('fills only missing sources and replaces their snapshots when they return', () => {
    const claude = windowFor('claude');
    const codex = windowFor('codex');
    const codexShort = windowFor('codex', { window: '5h' });
    const currentCodex = windowFor('codex', {
      observedAt: '2026-12-05T01:00:00.000Z', level: 'warning', usedPercent: 95,
    });

    expect(read([claude, codex, codexShort]).windows).toEqual([claude, codex, codexShort]);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);

    vi.setSystemTime(new Date('2026-12-05T01:00:00.000Z'));
    const metadata = { failures: ['claude: observation unavailable'], warning: true };
    expect(read([currentCodex], metadata)).toEqual({ windows: [currentCodex, claude], ...metadata });
    expect(read([claude]).windows).toEqual([claude, currentCodex]);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it('drops a cached window at its reset time while retaining another window from that source', () => {
    const weekly = windowFor('claude');
    const resetsAt = '2026-12-05T01:00:00.000Z';
    const short = windowFor('claude', { window: '5h', resetsAt });
    read([weekly, short]);

    vi.setSystemTime(new Date(resetsAt));
    expect(read([]).windows).toEqual([weekly]);
  });

  it('expires each observation after six hours despite repeated fallback and cache writes', () => {
    const claude = windowFor('claude');
    const codex = windowFor('codex', { observedAt: '2026-12-05T06:00:00.000Z', resetsAt: null });
    read([claude]);

    vi.setSystemTime(new Date(codex.observedAt));
    expect(read([codex]).windows).toEqual([codex, claude]);

    vi.setSystemTime(new Date('2026-12-05T06:00:00.001Z'));
    expect(read([]).windows).toEqual([codex]);
  });

  it('caches only valid observations from a successful response', () => {
    const windows = [
      windowFor('claude', { usedPercent: null }),
      windowFor('codex', { observedAt: 'invalid' }),
      windowFor('agy', { level: 'stale' }),
      windowFor('grok', { stale: true }),
      windowFor('example', { resetsAt: 'invalid' }),
    ];

    expect(read(windows).windows).toEqual(windows);
    expect(read([]).windows).toEqual([]);
  });

  it.each(['{', '[{"source":"claude"}]'])('recovers from invalid cache data %s', (data) => {
    mkdirSync(join(dir, 'tabane'));
    writeFileSync(cachePath, data, { mode: 0o644 });
    const claude = windowFor('claude');

    expect(read([claude]).windows).toEqual([claude]);
    expect(read([]).windows).toEqual([claude]);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it('returns the current response when the cache cannot be written', () => {
    writeFileSync(join(dir, 'tabane'), 'not a directory');
    const claude = windowFor('claude');

    expect(read([claude]).windows).toEqual([claude]);
  });
});
