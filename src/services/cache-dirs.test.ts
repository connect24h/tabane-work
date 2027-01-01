import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cacheEnvironment, cachePaths, cacheRoot, pruneCache } from './cache-dirs.ts';
import { localWorkerProcessEnv } from './local-runner.ts';
import { verificationProcessEnvironment } from './verification-environment.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// What a service inherits when nothing is configured, plus values a caller may have pointed at the small temporary filesystem.
const INHERITED = {
  PATH: '/usr/bin', TMPDIR: '/tmp', NODE_COMPILE_CACHE: '/tmp/node-compile-cache', XDG_CACHE_HOME: '/tmp/fixture-cache-root',
};
const CACHE_NAMES = ['TMPDIR', 'NODE_COMPILE_CACHE', 'XDG_CACHE_HOME', 'PLAYWRIGHT_BROWSERS_PATH'];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-cache-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('cache locations', () => {
  it('defaults to the cache folder in the home directory, whatever the caller inherited', () => {
    const root = cacheRoot(INHERITED, '/srv/fixture-home');
    expect(root).toBe('/srv/fixture-home/.cache/tabane-work');
    for (const scope of ['worker', 'verify'] as const) {
      const paths = cachePaths(scope, root!, INHERITED, '/srv/fixture-home');
      for (const value of Object.values(paths)) {
        expect(value).not.toMatch(/^\/tmp(\/|$)/);
        expect(value!.startsWith(tmpdir() + '/')).toBe(false);
      }
      expect(paths.TMPDIR).toBe(`/srv/fixture-home/.cache/tabane-work/${scope}`);
      expect(paths.NODE_COMPILE_CACHE).toBe(`/srv/fixture-home/.cache/tabane-work/${scope}/node-compile-cache`);
    }
  });

  it('gives sandboxed workers their own cache home and keeps installed browsers reachable', () => {
    const worker = cachePaths('worker', '/srv/cache', {}, '/srv/fixture-home');
    expect(worker.XDG_CACHE_HOME).toBe('/srv/cache/worker/xdg-cache');
    expect(worker.PLAYWRIGHT_BROWSERS_PATH).toBe('/srv/fixture-home/.cache/ms-playwright');
    expect(cachePaths('worker', '/srv/cache', { PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers' }, '/srv/fixture-home'))
      .not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
    // Verification runs unsandboxed with the user's own cache home, which is already on disk.
    const verify = cachePaths('verify', '/srv/cache', {}, '/srv/fixture-home');
    expect(Object.keys(verify).sort()).toEqual(['NODE_COMPILE_CACHE', 'TMPDIR']);
  });

  it('reads the folder from TABANE_WORK_CACHE_DIR and turns off with TABANE_WORK_CACHE=0', () => {
    expect(cacheRoot({ TABANE_WORK_CACHE_DIR: join(dir, 'custom') }, '/srv/fixture-home')).toBe(join(dir, 'custom'));
    expect(cacheRoot({ TABANE_WORK_CACHE: '0' }, '/srv/fixture-home')).toBeUndefined();
    expect(cacheEnvironment('worker', { TABANE_WORK_CACHE: '0', TABANE_WORK_CACHE_DIR: dir })).toEqual({});
    expect(existsSync(join(dir, 'worker'))).toBe(false);
    expect(() => cacheRoot({ TABANE_WORK_CACHE_DIR: 'relative' }, '/srv/fixture-home')).toThrow();
  });

  it('creates private folders before handing them out', () => {
    const env = cacheEnvironment('worker', { TABANE_WORK_CACHE_DIR: dir });
    for (const name of ['TMPDIR', 'NODE_COMPILE_CACHE', 'XDG_CACHE_HOME']) {
      const stat = statSync(env[name]!);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o077).toBe(0);
    }
  });

  it('refuses a cache folder that is a symlink', () => {
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'worker'));
    expect(() => cacheEnvironment('worker', { TABANE_WORK_CACHE_DIR: dir })).toThrow();
  });
});

describe('process environments', () => {
  it('replaces inherited temporary and cache locations for workers', () => {
    for (const worker of ['codex', 'claude', 'agy'] as const) {
      const env = localWorkerProcessEnv(worker, { ...INHERITED, TABANE_WORK_CACHE_DIR: dir });
      for (const name of CACHE_NAMES) expect(dirname(env[name]!).startsWith(dir) || name === 'PLAYWRIGHT_BROWSERS_PATH').toBe(true);
      expect(env.TMPDIR).toBe(join(dir, 'worker'));
      expect(env.PATH).toBe('/usr/bin');
    }
  });

  it('replaces the temporary directory for verification and keeps the allowlist', () => {
    const env = verificationProcessEnvironment({ ...INHERITED, FIXTURE_SECRET: 'synthetic-value', TABANE_WORK_CACHE_DIR: dir });
    expect(env).toEqual({
      PATH: '/usr/bin', TMPDIR: join(dir, 'verify'), NODE_COMPILE_CACHE: join(dir, 'verify', 'node-compile-cache'),
    });
  });

  it('leaves the environment alone when turned off', () => {
    const source = { ...INHERITED, TABANE_WORK_CACHE: '0' };
    expect(localWorkerProcessEnv('codex', source)).toEqual(source);
    expect(verificationProcessEnvironment(source)).toEqual({ PATH: '/usr/bin', TMPDIR: '/tmp' });
  });
});

describe('pruneCache', () => {
  const now = Date.UTC(2027, 0, 1);
  function file(path: string, ageMs: number, bytes = 10): string {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, Buffer.alloc(bytes));
    const time = new Date(now - ageMs);
    utimesSync(full, time, time);
    return full;
  }
  const env = (extra: NodeJS.ProcessEnv = {}) => ({ TABANE_WORK_CACHE_DIR: dir, ...extra });

  it('removes only files older than the age limit and the folders they leave empty', () => {
    const old = file('worker/node-compile-cache/v22/old', 8 * DAY_MS);
    const lonely = file('verify/tsx-0/gone/old', 30 * DAY_MS);
    const fresh = file('worker/node-compile-cache/v22/fresh', 6 * DAY_MS);
    const outside = file('other/old', 30 * DAY_MS);

    expect(pruneCache({ env: env(), now })).toEqual({ files: 2, bytes: 20 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(dirname(lonely))).toBe(false);
    expect(existsSync(join(dir, 'verify'))).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('honours TABANE_WORK_CACHE_MAX_AGE_DAYS, and 0 turns the age limit off', () => {
    const old = file('worker/a', 3 * DAY_MS);
    expect(pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_AGE_DAYS: '0' }), now }).files).toBe(0);
    expect(pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_AGE_DAYS: '2' }), now }).files).toBe(1);
    expect(existsSync(old)).toBe(false);
  });

  it('removes the oldest files only until the total fits the size limit', () => {
    const size = 400 * 1024;
    const files = [5, 4, 3, 2].map((hours) => file(`worker/xdg-cache/prisma/engine-${hours}`, hours * HOUR_MS, size));
    const inUse = file('verify/just-written', 10 * 60 * 1000);
    // 0.001 GB is about 1 MiB: four files of 400 KiB are over, two are under.
    const result = pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_GB: '0.001' }), now });

    expect(result).toEqual({ files: 2, bytes: 2 * size });
    expect(files.map((path) => existsSync(path))).toEqual([false, false, true, true]);
    expect(existsSync(inUse)).toBe(true);
  });

  it('never evicts a file written within the last hour for size', () => {
    const recent = file('worker/recent', 30 * 60 * 1000, 2 * 1024 * 1024);
    expect(pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_GB: '0.001' }), now }).files).toBe(0);
    expect(existsSync(recent)).toBe(true);
  });

  it('removes an old symlink without touching its target', () => {
    const target = file('other/target', 30 * DAY_MS);
    mkdirSync(join(dir, 'worker'), { recursive: true });
    symlinkSync(join(dir, 'other'), join(dir, 'worker', 'link'));
    utimesSync(join(dir, 'other'), new Date(now - 30 * DAY_MS), new Date(now - 30 * DAY_MS));

    pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_AGE_DAYS: '0', TABANE_WORK_CACHE_MAX_GB: '0.000001' }), now });
    expect(existsSync(target)).toBe(true);
  });

  it('does nothing when the folders do not exist or the cache is off', () => {
    expect(pruneCache({ env: env(), now })).toEqual({ files: 0, bytes: 0 });
    const old = file('worker/old', 30 * DAY_MS);
    expect(pruneCache({ env: env({ TABANE_WORK_CACHE: '0' }), now })).toEqual({ files: 0, bytes: 0 });
    expect(existsSync(old)).toBe(true);
  });
});
