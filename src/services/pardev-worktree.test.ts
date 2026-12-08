import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { expect, it, vi } from 'vitest';
import { readWorktreeDiffStat, readWorktreePatch } from './pardev-worktree.ts';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

it('disables configured filesystem monitors and hooks during worktree inspection', () => {
  const git = vi.mocked(spawnSync);
  git.mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null });

  const worktree = '/tmp/fixture-worktree';
  expect(readWorktreeDiffStat(worktree)).toBe('');
  expect(readWorktreePatch(worktree, 'HEAD')).toBe('');

  expect(git.mock.calls).toHaveLength(4);
  for (const [command, args] of git.mock.calls) {
    expect(command).toBe('git');
    expect(args?.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`]);
    expect(args).toContain(worktree);
  }
});
