import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectInteractiveWorkers, isRepoRecentlyActive } from './interactive.ts';

it('should detect all worker commands on Linux and macOS terminals', () => {
  expect(detectInteractiveWorkers('  pts/0 claude\n tty1 /bin/codex\n ttys005 agy\n ? agy\n')).toEqual(
    new Set(['claude', 'codex', 'agy']),
  );
  expect(detectInteractiveWorkers(' ? claude\n ?? /bin/codex\n - agy\n pts/0 agy-helper\n')).toEqual(new Set());
});

describe('isRepoRecentlyActive', () => {
  const now = new Date('2026-12-05T02:36:00Z');
  const old = new Date('2026-12-05T01:36:00Z');
  let dir: string;

  function git(...args: string[]) {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-activity-'));
    git('init');
    git('config', 'user.name', 'Test Author');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'tracked'), 'original\n');
    git('add', 'tracked');
    execFileSync('git', ['-C', dir, '-c', `core.hooksPath=${devNull}`, 'commit', '-m', 'Initial'], {
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should use commit time with a configurable window and reject a missing repository', () => {
    expect(isRepoRecentlyActive(dir, now)).toBe(false);
    expect(isRepoRecentlyActive(dir, now, 60)).toBe(true);
    expect(isRepoRecentlyActive(join(dir, 'missing'), now)).toBe(false);
  });

  it('should use unstaged and staged rename mtimes, including names with spaces', () => {
    const path = join(dir, 'name with spaces');
    renameSync(join(dir, 'tracked'), path);
    writeFileSync(path, 'changed\n');
    utimesSync(path, now, now);
    expect(isRepoRecentlyActive(dir, now)).toBe(true);
    git('add', '-A');
    expect(isRepoRecentlyActive(dir, now)).toBe(true);
    utimesSync(path, old, old);
    expect(isRepoRecentlyActive(dir, now)).toBe(false);
  });

  it('detects recent tracked edits when porcelain output exceeds 1 MiB', () => {
    const nested = join(dir, ...Array<string>(3).fill('x'.repeat(230)));
    mkdirSync(nested, { recursive: true });
    const paths = Array.from({ length: 1600 }, (_, i) => join(nested, `file-${i}`));
    for (const path of paths) writeFileSync(path, '');
    git('add', '.');
    // Like SAFE_GIT_ARGS: the fixture repository must not run the machine's global commit hooks on 1,600 files.
    execFileSync('git', ['-C', dir, '-c', `core.hooksPath=${devNull}`, 'commit', '-qm', 'Many tracked files'], {
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
    });
    git('rm', '--cached', '-qr', '.');
    utimesSync(paths.at(-1)!, now, now);
    expect(isRepoRecentlyActive(dir, now)).toBe(true);
  }, 30_000);
});
