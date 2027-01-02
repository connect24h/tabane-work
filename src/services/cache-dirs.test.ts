import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cacheEnvironment, cachePaths, cacheRoot, canPinDirectories, listCacheFiles, pruneCache, removeCacheFiles, removeCacheTree,
  withCacheEnvironment,
} from './cache-dirs.ts';
import { localWorkerProcessEnv } from './local-runner.ts';
import { verificationProcessEnvironment } from './verification-environment.ts';

const hasSetfacl = spawnSync('setfacl', ['--version']).status === 0;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// What a service inherits when nothing is configured, plus values a caller may have pointed at the small temporary filesystem.
const INHERITED = {
  PATH: '/usr/bin', TMPDIR: '/tmp', NODE_COMPILE_CACHE: '/tmp/node-compile-cache', XDG_CACHE_HOME: '/tmp/fixture-cache-root',
};

// Lets one test make a folder unreadable, which file modes cannot do for a privileged user.
const unreadable = vi.hoisted(() => ({ suffix: undefined as string | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const refuse = (path: unknown): void => {
    if (unreadable.suffix !== undefined && String(path).endsWith(unreadable.suffix)) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
  };
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      refuse(args[0]);
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      refuse(args[0]);
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync('/tmp/tabane-work-cache-');
});
afterEach(() => {
  unreadable.suffix = undefined;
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
      expect(paths).not.toHaveProperty('TMPDIR');
    }
  });

  it('keeps a compile cache for verification only, so a worker launcher never loads code a sandboxed command wrote', () => {
    const verify = cachePaths('verify', '/srv/cache', {}, '/srv/fixture-home');
    expect(verify.NODE_COMPILE_CACHE).toBe('/srv/cache/verify/node-compile-cache');
    expect(verify).not.toHaveProperty('NODE_DISABLE_COMPILE_CACHE');
    const worker = cachePaths('worker', '/srv/cache', {}, '/srv/fixture-home');
    expect(worker).not.toHaveProperty('NODE_COMPILE_CACHE');
    expect(worker.NODE_DISABLE_COMPILE_CACHE).toBe('1');
  });

  it('gives sandboxed workers their own cache home and keeps installed browsers reachable', () => {
    const worker = cachePaths('worker', '/srv/cache', {}, '/srv/fixture-home');
    expect(worker.XDG_CACHE_HOME).toBe('/srv/cache/worker/xdg-cache');
    expect(worker.PLAYWRIGHT_BROWSERS_PATH).toBe('/srv/fixture-home/.cache/ms-playwright');
    expect(cachePaths('worker', '/srv/cache', { PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers' }, '/srv/fixture-home'))
      .not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
    // Verification runs unsandboxed with the user's own cache home, which is already on disk.
    const verify = cachePaths('verify', '/srv/cache', {}, '/srv/fixture-home');
    expect(Object.keys(verify).sort()).toEqual(['NODE_COMPILE_CACHE']);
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
    for (const name of ['XDG_CACHE_HOME']) {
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
  it('defaults to disk and rejects system temporary and hidden paths', async () => {
    const { temporaryParent } = await vi.importActual<typeof import('./temporary-base.ts')>('./temporary-base.ts');
    const base = process.platform === 'darwin' ? '/private/var/tmp' : '/var/tmp';
    expect(temporaryParent(INHERITED)).toBe(join(base, `tabane-work-${process.getuid?.()}`));
    for (const path of ['relative', '/tmp', '/tmp/custom', '/private/tmp/custom', '/srv/.cache/fixture']) {
      expect(() => temporaryParent({ TABANE_WORK_TMP_DIR: path })).toThrow(/TABANE_WORK_TMP_DIR/);
    }
  });

  it('refuses a linked or group-accessible user root without changing it', () => {
    const source = { TABANE_WORK_CACHE: '0', TABANE_WORK_TMP_DIR: dir };
    const parent = join(dir, `tabane-work-${process.getuid?.()}`);
    const target = join(dir, 'target');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, parent);
    expect(() => verificationProcessEnvironment(source)).toThrow(/private directory/);
    expect(existsSync(join(target, 'verify'))).toBe(false);
    rmSync(parent);
    mkdirSync(parent, { mode: 0o700 });
    chmodSync(parent, 0o750);
    expect(() => verificationProcessEnvironment(source)).toThrow(/private directory/);
    expect(statSync(parent).mode & 0o777).toBe(0o750);
  });

  it.skipIf(!hasSetfacl)('rejects an inherited default ACL before verification', () => {
    expect(spawnSync('setfacl', ['-d', '-m', 'u::rwx,g::---,o::---', dir]).status).toBe(0);
    expect(() => verificationProcessEnvironment({ TABANE_WORK_CACHE: '0', TABANE_WORK_TMP_DIR: dir })).toThrow(/ACL/);
  });

  it.skipIf(!hasSetfacl)('rechecks ACLs on existing folders', () => {
    const source = { TABANE_WORK_CACHE: '0', TABANE_WORK_TMP_DIR: dir };
    const { TMPDIR } = verificationProcessEnvironment(source);
    const changed = spawnSync('setfacl', ['-d', '-m', 'u::rwx,g::---,o::---', TMPDIR]);
    expect(changed.status).toBe(0);
    expect(() => verificationProcessEnvironment(source)).toThrow(/ACL/);
  });

  it('clears inherited TMPDIR until the worker launcher assigns a per-run folder', () => {
    for (const worker of ['codex', 'claude', 'agy'] as const) {
      const env = localWorkerProcessEnv(worker, { ...INHERITED, TABANE_WORK_CACHE_DIR: dir });
      expect(env).not.toHaveProperty('TMPDIR');
      expect(env.XDG_CACHE_HOME).toBe(join(dir, 'worker', 'xdg-cache'));
      expect(env.PATH).toBe('/usr/bin');
      // The inherited compile cache may be writable from the sandbox, so it is dropped as well as disabled.
      expect(env).not.toHaveProperty('NODE_COMPILE_CACHE');
      expect(env.NODE_DISABLE_COMPILE_CACHE).toBe('1');
    }
  });

  it('drops an inherited compile cache for workers only, and leaves the caller\'s environment untouched', () => {
    const source = { ...INHERITED, TABANE_WORK_CACHE_DIR: dir };
    const worker = withCacheEnvironment('worker', source);
    expect(worker).not.toHaveProperty('NODE_COMPILE_CACHE');
    expect(worker.NODE_DISABLE_COMPILE_CACHE).toBe('1');
    expect(source.NODE_COMPILE_CACHE).toBe('/tmp/node-compile-cache');
    const verify = withCacheEnvironment('verify', source);
    expect(verify.NODE_COMPILE_CACHE).toBe(join(dir, 'verify', 'node-compile-cache'));
    expect(verify).not.toHaveProperty('NODE_DISABLE_COMPILE_CACHE');
  });

  it('replaces the temporary directory for verification and keeps the allowlist', () => {
    const env = verificationProcessEnvironment({
      ...INHERITED, FIXTURE_SECRET: 'synthetic-value', TABANE_WORK_CACHE_DIR: join(dir, '.cache'), TABANE_WORK_TMP_DIR: dir,
    });
    expect(env).toEqual({
      PATH: '/usr/bin', TMPDIR: join(dir, `tabane-work-${process.getuid?.()}`, 'verify'),
      NODE_COMPILE_CACHE: join(dir, '.cache', 'verify', 'node-compile-cache'),
    });
  });

  it('keeps TMPDIR on disk even with caches off', () => {
    const source = { ...INHERITED, TABANE_WORK_CACHE: '0', TABANE_WORK_TMP_DIR: dir };
    expect(localWorkerProcessEnv('codex', source)).not.toHaveProperty('TMPDIR');
    const { TMPDIR } = verificationProcessEnvironment(source);
    expect(TMPDIR).toBe(join(dir, `tabane-work-${process.getuid?.()}`, 'verify'));
    expect(TMPDIR.split('/').some((part) => part.startsWith('.'))).toBe(false);
    expect(statSync(TMPDIR).mode & 0o777).toBe(0o700);
  });
});

describe('pruneCache', () => {
  const now = Date.UTC(2027, 0, 1);
  function file(path: string, ageMs: number, bytes = 10): string {
    const full = resolve(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, Buffer.alloc(bytes));
    const time = new Date(now - ageMs);
    utimesSync(full, time, time);
    return full;
  }
  const env = (extra: NodeJS.ProcessEnv = {}) => ({ TABANE_WORK_CACHE_DIR: dir, TABANE_WORK_TMP_DIR: dir, ...extra });

  it('keeps a newly initialized Git repository usable in verification scratch space', () => {
    const { TMPDIR } = verificationProcessEnvironment(env());
    const repo = join(TMPDIR, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    const old = file(join(TMPDIR, 'expired', 'nested', 'old'), 9 * DAY_MS);

    expect(pruneCache({ env: env(), now }).files).toBe(1);
    expect(existsSync(dirname(dirname(old)))).toBe(false);
    expect(execFileSync('git', ['rev-parse', '--git-dir'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('.git');
  });

  it('includes verification scratch files in cache limits but leaves worker runs to sync', () => {
    const { TMPDIR } = verificationProcessEnvironment(env());
    const old = file(join(TMPDIR, 'tsx', 'old'), 9 * DAY_MS);
    const live = file(join(dirname(TMPDIR), 'worker-tmp', 'run-abcdef', 'keep'), 9 * DAY_MS);
    expect(pruneCache({ env: env(), now }).files).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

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

  it.runIf(canPinDirectories())('does not follow a folder that a worker swapped for a link after the listing', () => {
    const scope = join(dir, 'worker');
    file('worker/sub/old', 30 * DAY_MS);
    file('worker/sub/deeper/old', 30 * DAY_MS);
    const outside = file('outside/old', 30 * DAY_MS);
    const outsideDeep = file('outside/deeper/old', 30 * DAY_MS);
    mkdirSync(join(dir, 'outside', 'empty'));
    const listed = listCacheFiles(scope);
    expect(listed.map(({ path }) => path).sort()).toEqual(['sub/deeper/old', 'sub/old']);

    // The swap happens between the listing and the removal.
    rmSync(join(scope, 'sub'), { recursive: true });
    symlinkSync(join(dir, 'outside'), join(scope, 'sub'));
    const removed = removeCacheFiles(scope, new Map(listed.map(({ path, size }) => [path, size])));

    expect(removed).toEqual({ files: 0, bytes: 0 });
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(outsideDeep)).toBe(true);
    expect(existsSync(join(dir, 'outside', 'empty'))).toBe(true);
  });

  it.runIf(canPinDirectories())('does not enter a linked folder when listing or removing empty folders', () => {
    const outside = file('outside/old', 30 * DAY_MS);
    mkdirSync(join(dir, 'outside', 'empty'));
    mkdirSync(join(dir, 'worker'), { recursive: true });
    symlinkSync(join(dir, 'outside'), join(dir, 'worker', 'sub'));

    expect(listCacheFiles(join(dir, 'worker')).map(({ path }) => path)).toEqual(['sub']);
    pruneCache({ env: env({ TABANE_WORK_CACHE_MAX_AGE_DAYS: '1' }), now });
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(join(dir, 'outside', 'empty'))).toBe(true);
  });

  it.runIf(canPinDirectories())('removes a tree containing only empty folders', () => {
    const run = join(dir, 'run');
    mkdirSync(join(run, 'nested', 'empty'), { recursive: true });

    expect(removeCacheTree(run, () => true)).toBe(true);
    expect(existsSync(run)).toBe(false);
  });

  it.runIf(canPinDirectories())('removes a whole folder only when it is the expected one, and never through a link', () => {
    const outside = file('outside/keep', 0);
    file('worker/run/nested/deep/file', 0);
    symlinkSync(join(dir, 'outside'), join(dir, 'worker', 'run', 'nested', 'link'));
    symlinkSync(join(dir, 'worker', 'run'), join(dir, 'worker', 'alias'));

    expect(removeCacheTree(join(dir, 'worker', 'run'), () => false)).toBe(false);
    expect(removeCacheTree(join(dir, 'worker', 'alias'), () => true)).toBe(false);
    expect(existsSync(join(dir, 'worker', 'run', 'nested', 'deep', 'file'))).toBe(true);
    expect(removeCacheTree(join(dir, 'worker', 'run'), (stat) => stat.isDirectory())).toBe(true);
    expect(existsSync(join(dir, 'worker', 'run'))).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  it('keeps applying the limits when one folder cannot be read', () => {
    const hidden = file('worker/locked/old', 30 * DAY_MS);
    const old = file('worker/open/old', 30 * DAY_MS);
    const other = file('verify/old', 30 * DAY_MS);
    unreadable.suffix = '/locked';

    expect(pruneCache({ env: env(), now })).toEqual({ files: 2, bytes: 20 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(hidden)).toBe(true);
  });

  it('does nothing when the folders do not exist or the cache is off', () => {
    expect(pruneCache({ env: env(), now })).toEqual({ files: 0, bytes: 0 });
    const old = file('worker/old', 30 * DAY_MS);
    expect(pruneCache({ env: env({ TABANE_WORK_CACHE: '0' }), now })).toEqual({ files: 0, bytes: 0 });
    expect(existsSync(old)).toBe(true);
  });
});
