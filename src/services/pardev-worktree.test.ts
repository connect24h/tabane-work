import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { attrSourceSupported, readWorktreeDiffStat, readWorktreePatch, rebaseIgnorePattern } from './pardev-worktree.ts';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

it('disables configured filesystem monitors and hooks during worktree inspection', () => {
  const git = vi.mocked(spawnSync);
  git.mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-worktree-')));
  try {
    const worktree = join(root, 'checkout');
    const commonDir = join(root, 'repo.git');
    const gitDir = join(commonDir, 'worktrees', 'checkout');
    mkdirSync(worktree);
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, 'gitdir'), `${join(worktree, '.git')}\n`);
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
    writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    const tree = { path: worktree, gitDir, commonDir, attrSource: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' };
    const base = '0123456789abcdef0123456789abcdef01234567';
    expect(readWorktreeDiffStat(tree, base)).toBe('');
    expect(readWorktreePatch(tree, base)).toBe('');

    // Each listing reads the base tree's ignore files (none here) before listing untracked files.
    expect(git.mock.calls).toHaveLength(6);
    for (const [command, args, options] of git.mock.calls) {
      expect(command).toBe('git');
      expect(args?.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`]);
      expect(args).toContain(worktree);
      // The checkout's own .git is worker-controlled, so git must not discover it.
      // Git reads a private snapshot of the admin dir, never the admin dir itself.
      const snapshot = args?.find((arg) => arg.startsWith('--git-dir='))?.slice('--git-dir='.length);
      expect(snapshot).toMatch(/tabane-work-git-/);
      expect(args).toEqual(expect.arrayContaining([`--work-tree=${worktree}`, `--attr-source=${tree.attrSource}`]));
      if (args?.includes('diff')) expect(args).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']));
      expect(options?.env).toMatchObject({ GIT_DIR: snapshot, GIT_COMMON_DIR: commonDir, GIT_CONFIG_NOSYSTEM: '1' });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ['git version 2.39.5 (Apple Git-154)', false],
  ['git version 2.40.1', false],
  ['git version 2.41.0', true],
  ['git version 2.53.0', true],
  ['git version 3.0.0', true],
  ['unexpected output', false],
])('uses --attr-source only where Git supports it: %s', (output, supported) => {
  expect(attrSourceSupported(output)).toBe(supported);
});

it.each([
  ['', 'node_modules/', 'node_modules/'],
  ['sub', 'out/', '/sub/**/out/'],
  ['sub', '/local.txt', '/sub/local.txt'],
  ['sub', 'a/b', '/sub/a/b'],
  ['sub', '**/gen', '/sub/**/gen'],
  ['sub', '!keep.log', '!/sub/**/keep.log'],
  ['sub', 'out/  ', '/sub/**/out/'],
  ['sub', 'name\\ ', '/sub/**/name\\ '],
  ['sub', '\\#literal', '/sub/**/\\#literal'],
  ['sub', 'x.txt\r', '/sub/**/x.txt'],
  ['we[ir]d*?', 'gen.txt', '/we\\[ir\\]d\\*\\?/**/gen.txt'],
  ['sub', '# comment', null],
  ['sub', '   ', null],
  ['sub', '!', null],
])('rewrites %s/.gitignore line %j relative to the top level', (dir, line, expected) => {
  expect(rebaseIgnorePattern(dir, line)).toBe(expected);
});
