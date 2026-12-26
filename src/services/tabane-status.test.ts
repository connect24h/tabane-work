import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateBudget, type TabaneStatusOutput, type TabaneWindow } from '../domain/budget.ts';
import { readTabaneStatus } from './tabane-status.ts';

const { spawnStatus } = vi.hoisted(() => ({
  spawnStatus: vi.fn<() => Pick<SpawnSyncReturns<string>, 'stdout' | 'stderr' | 'status' | 'error'>>(),
}));
vi.mock('node:child_process', () => ({ spawnSync: spawnStatus }));

const OBSERVED_AT = '2026-12-05T00:00:00.000Z';
const DEFAULT_RESET = '2026-12-09T00:00:00.000Z';
const LEDGER_FALLBACK = 'Shared ledger quota is unavailable. Using local quota status.';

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
    spawnStatus.mockReset();
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-status-'));
    cachePath = join(dir, 'tabane', 'status-cache-local.json');
    vi.stubEnv('TABANE_WORK_STATE_DIR', undefined);
    vi.stubEnv('XDG_STATE_HOME', dir);
    vi.stubEnv('TABANE_CORE_SCRIPT', undefined);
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

  it('keeps local and shared snapshots separate in either direction', () => {
    read([windowFor('claude')]);
    const ledger = { windows: [windowFor('codex')], failures: [], warning: false, ledgerState: 'partial' };
    spawnStatus.mockReturnValueOnce({ stdout: JSON.stringify(ledger), stderr: '', status: 1 });
    expect(readTabaneStatus({ quotaSource: 'ledger' })).toEqual(ledger);
    expect(read([]).windows).toEqual([windowFor('claude')]);
  });

  it('reads local quota by default', () => {
    const window = windowFor('codex');
    expect(read([window]).windows).toEqual([window]);
    expect(spawnStatus).toHaveBeenCalledExactlyOnceWith('tabane-fixture', ['status', '--json'], {
      encoding: 'utf-8', timeout: 30_000,
    });
  });

  it.each([0, 1, 2])('uses ledger windows and failures on exit %i', (exitCode) => {
    const status = {
      windows: [windowFor('codex', { usedPercent: 90 })],
      failures: exitCode === 1 ? ['claude: observation unavailable'] : [],
      warning: exitCode === 2,
    };
    spawnStatus.mockReturnValueOnce({ stdout: JSON.stringify(status), stderr: '', status: exitCode });
    expect(readTabaneStatus({ tabaneScript: '/tmp/tabane-fixture.mjs', quotaSource: 'ledger' })).toEqual(status);
    expect(spawnStatus).toHaveBeenCalledExactlyOnceWith(process.execPath, ['/tmp/tabane-fixture.mjs', 'status', '--ledger', '--json'], {
      encoding: 'utf-8', timeout: 30_000,
    });
  });

  it.each([
    { scenario: 'a spawn error', stdout: '', error: Object.assign(new Error('missing'), { code: 'ENOENT' }) },
    { scenario: 'a timeout', stdout: JSON.stringify({ windows: [windowFor('codex')], failures: [], warning: false }),
      error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
    { scenario: 'empty output', stdout: ' \n' },
    { scenario: 'invalid JSON', stdout: '{oops' },
    { scenario: 'invalid quota data', stdout: '{"windows":null,"failures":[],"warning":false}' },
    { scenario: 'an unsupported option', stdout: '', stderr: 'Unknown option --ledger', status: 1 },
    { scenario: 'no windows', stdout: '{"windows":[],"failures":["no shared data"],"warning":false}', status: 1 },
  ])('falls back to local quota after $scenario', ({ scenario: _scenario, ...result }) => {
    // A cached window must not make an empty ledger result look usable.
    read([windowFor('codex', { usedPercent: 80 })]);
    spawnStatus.mockClear();
    const local = { windows: [windowFor('codex')], failures: ['agy: observation unavailable'], warning: true };
    spawnStatus.mockReturnValueOnce({ stderr: '', status: null, ...result });
    spawnStatus.mockReturnValueOnce({ stdout: JSON.stringify(local), stderr: '', status: 2 });

    expect(readTabaneStatus({ tabaneBin: 'tabane-fixture', quotaSource: 'ledger' })).toEqual({
      ...local, failures: [...local.failures, LEDGER_FALLBACK],
    });
    const options = { encoding: 'utf-8', timeout: 30_000 };
    expect(spawnStatus.mock.calls).toEqual([
      ['tabane-fixture', ['status', '--ledger', '--json'], options],
      ['tabane-fixture', ['status', '--json'], options],
    ]);
  });

  it('provides no scheduling capacity when the CLI result is missing or invalid', () => {
    read([windowFor('claude')]);
    spawnStatus.mockReturnValueOnce({ stdout: '', stderr: 'unavailable', status: null });
    expect(readTabaneStatus({ tabaneBin: 'tabane-fixture' }).windows).toEqual([]);
    expect(read([windowFor('claude', { usedPercent: -1 })]).windows).toEqual([]);
  });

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
    expect(read([currentCodex], metadata)).toEqual({ windows: [currentCodex, claude], cachedSources: ['claude'], ...metadata });
    expect(read([claude]).windows).toEqual([claude, currentCodex]);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it.each<{ scenario: string; invalid: Partial<TabaneWindow> }>([
    { scenario: 'marked stale', invalid: { stale: true } },
    { scenario: 'at stale level', invalid: { level: 'stale' } },
    { scenario: 'missing a usage percentage', invalid: { usedPercent: null } },
    { scenario: 'at reset level', invalid: { level: 'reset', usedPercent: 0 } },
    { scenario: 'past its reset time', invalid: { resetsAt: '2026-12-05T00:59:59.999Z' } },
  ])('restores a valid cached source when its only live observation is $scenario', ({ invalid }) => {
    const weekly = windowFor('claude', { accountLabel: 'cached', usedPercent: 95, level: 'warning' });
    const short = windowFor('claude', { accountLabel: 'cached', window: '5h' });
    read([weekly, short]);

    const now = new Date('2026-12-05T01:00:00.000Z');
    vi.setSystemTime(now);
    const current = windowFor('claude', { accountLabel: 'live', observedAt: now.toISOString(), ...invalid });
    const codex = windowFor('codex');
    const status = read([current, codex]);

    expect(status.windows).toEqual([codex, weekly, short]);
    expect(evaluateBudget(status, now).workers.claude).toMatchObject({
      available: true, blocked: true, usedPercent: 95, recommendedConcurrency: 0,
    });

    vi.setSystemTime(new Date('2026-12-05T06:00:00.001Z'));
    expect(read([current]).windows).toEqual([current]);
  });

  it('keeps the live snapshot when a source has a valid 0% observation', () => {
    const cached = windowFor('claude', { accountLabel: 'cached' });
    read([cached]);

    const live = [
      windowFor('claude', { accountLabel: 'live', usedPercent: null }),
      windowFor('claude', { accountLabel: 'live', window: '5h', usedPercent: 0 }),
    ];

    expect(read(live).windows).toEqual(live);
    expect(read([]).windows).toEqual([live[1]]);
  });

  it('drops a cached window at its reset time while retaining another window from that source', () => {
    const weekly = windowFor('claude');
    const resetsAt = '2026-12-05T01:00:00.000Z';
    const short = windowFor('claude', { window: '5h', resetsAt });
    read([weekly, short]);

    vi.setSystemTime(new Date(resetsAt));
    expect(read([]).windows).toEqual([weekly]);
  });

  it('keeps every account window for a missing source and expires each independently', () => {
    const resetsAt = '2026-12-05T01:00:00.000Z';
    const first = { account: 1, accounts: 2, accountLabel: 'first' };
    const second = { account: 2, accounts: 2, accountLabel: 'second' };
    const weekly = [windowFor('claude', first), windowFor('claude', second)];
    const short = windowFor('claude', { ...second, window: '5h' });
    const expiring = windowFor('claude', { ...first, window: '5h', resetsAt });
    const codex = windowFor('codex');
    const snapshot = [...weekly, expiring, short];

    expect(read(snapshot).windows).toEqual(snapshot);
    expect(read([codex]).windows).toEqual([codex, ...snapshot]);
    vi.setSystemTime(new Date(resetsAt));
    expect(read([]).windows).toEqual([codex, ...weekly, short]);

    const refreshed = windowFor('claude', { account: 1, accounts: 1, accountLabel: 'second' });
    expect(read([refreshed]).windows).toEqual([refreshed, codex]);
    expect(read([]).windows).toEqual([refreshed, codex]);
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

  it('rejects live observations outside the six-hour window', () => {
    vi.setSystemTime(new Date('2026-12-05T06:00:00.000Z'));
    const valid = windowFor('claude');
    const status = read([
      valid,
      windowFor('codex', { observedAt: '2026-12-04T23:59:59.999Z' }),
      windowFor('agy', { observedAt: '2026-12-05T06:00:00.001Z' }),
    ]);
    expect(status.windows).toEqual([valid]);
    const { workers } = evaluateBudget(status, new Date());
    expect(workers.claude.blocked).toBe(false);
    expect(workers.codex.blocked).toBe(true);
    expect(workers.agy.blocked).toBe(true);
  });

  it('holds a source when its live snapshot has a bad timestamp', () => {
    const claude = windowFor('claude');
    read([claude]);
    const codex = windowFor('codex');
    const status = read([claude, codex, windowFor('claude', { window: '5h', observedAt: 'invalid' })]);
    expect(status.windows).toEqual([codex]);
    expect(evaluateBudget(status, new Date()).workers.claude.blocked).toBe(true);
  });

  it('caches only valid observations from a successful response', () => {
    const windows = [
      windowFor('claude', { usedPercent: null }),
      windowFor('codex', { observedAt: 'invalid' }),
      windowFor('agy', { level: 'stale' }),
      windowFor('grok', { stale: true }),
      windowFor('example', { resetsAt: 'invalid' }),
    ];

    expect(read(windows).windows).toEqual([windows[0], windows[2], windows[3]]);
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
