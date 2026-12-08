import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { expect, it, vi } from 'vitest';
import { readWorktreeDiffStat, readWorktreePatch } from './pardev-worktree.ts';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

it('disables configured filesystem monitors and hooks during worktree inspection', () => {
  const git = vi.mocked(spawnSync);
  git.mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null });

  const worktree = '/tmp/fixture-worktree';
  const tree = { path: worktree, gitDir: '/tmp/fixture-repo/.git/worktrees/fixture' };
  expect(readWorktreeDiffStat(tree)).toBe('');
  expect(readWorktreePatch(tree, 'HEAD')).toBe('');

  expect(git.mock.calls).toHaveLength(4);
  for (const [command, args] of git.mock.calls) {
    expect(command).toBe('git');
    expect(args?.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`]);
    expect(args).toContain(worktree);
    // The checkout's own .git is worker-controlled, so git must not discover it.
    expect(args).toEqual(expect.arrayContaining([`--git-dir=${tree.gitDir}`, `--work-tree=${worktree}`]));
    if (args?.includes('diff')) expect(args).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']));
  }
});
