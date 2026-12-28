import type * as ChildProcess from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ProjectRecord } from '../store/work-db.ts';
import { resolveExecutable } from './executable.ts';
import { gitLfsFilterArgs } from './git-safety.ts';
import {
  attrSourceSupported, latestReviewBase, readWorktreeDiffStat, readWorktreePatch, rebaseIgnorePattern,
} from './pardev-worktree.ts';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('./git-safety.ts', { spy: true });

it.each([false, true])('isolates Git inspection configuration with trusted LFS available: %s', (hasLfs) => {
  const git = vi.mocked(spawnSync);
  git.mockClear();
  git.mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null });
  vi.mocked(gitLfsFilterArgs).mockReturnValue(hasLfs ? ['-c', 'filter.lfs.required=true'] : []);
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
      expect(command).toBe(resolveExecutable('git'));
      expect(args?.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`]);
      expect(args).toContain(worktree);
      // The checkout's own .git is worker-controlled, so git must not discover it.
      // Git reads a private snapshot of the admin dir, never the admin dir itself.
      const snapshot = args?.find((arg) => arg.startsWith('--git-dir='))?.slice('--git-dir='.length);
      expect(snapshot).toMatch(/tabane-work-git-/);
      expect(args).toContain(`--work-tree=${worktree}`);
      expect(args?.includes(`--attr-source=${tree.attrSource}`)).toBe(!hasLfs);
      expect(args?.includes('filter.lfs.required=true')).toBe(hasLfs);
      if (args?.includes('diff')) expect(args).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']));
      expect(options?.env).toMatchObject({
        GIT_DIR: snapshot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_LFS_SKIP_SMUDGE: '1',
      });
      expect(options?.env).not.toHaveProperty('GIT_COMMON_DIR');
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

it.each([
  ['an empty sandbox placeholder', (path: string) => writeFileSync(path, ''), true],
  ['a file with settings', (path: string) => writeFileSync(path, '[core]\n\tfsmonitor = /tmp/fixture-hook\n'), false],
  ['a symlink to an empty file', (path: string) => { writeFileSync(`${path}.target`, ''); symlinkSync(`${path}.target`, path); }, false],
])('treats config.worktree as %s', (_name, create, accepted) => {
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
    create(join(gitDir, 'config.worktree'));
    const tree = { path: worktree, gitDir, commonDir, attrSource: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' };
    const read = () => readWorktreeDiffStat(tree, '0123456789abcdef0123456789abcdef01234567');
    if (accepted) expect(read()).toBe('');
    else expect(read).toThrow('must not contain config.worktree');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

type UpstreamRelation = 'none' | 'equal' | 'behind' | 'ahead' | 'diverged';
type RealSpawnSync = typeof ChildProcess.spawnSync;

const LOCAL = 'refs/heads/main';
const UPSTREAM = 'refs/remotes/origin/main';

/** Fixture commands run real git without inherited GIT_* values or the user's own configuration. */
function fixtureGit(real: RealSpawnSync, repo: string): (...args: string[]) => void {
  return (...args) => {
    const inherited = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_'));
    const env = { ...Object.fromEntries(inherited), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
    const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
    const result = real('git', [...identity, '-c', `core.hooksPath=${devNull}`, '-C', repo, ...args], { env, encoding: 'utf-8' });
    if (result.status !== 0) throw new Error(`fixture git ${args[0]} failed (${result.status}): ${result.stderr}`);
  };
}

/** Creates a repository whose `main` is in the given relation to its remote-tracking branch. */
function reviewBaseRepo(real: RealSpawnSync, repo: string, relation: UpstreamRelation): string {
  mkdirSync(repo);
  const git = fixtureGit(real, repo);
  const commit = (message: string) => git('commit', '-q', '--allow-empty', '-m', message);
  git('init', '-q', '-b', 'main');
  commit('Shared');
  if (relation === 'none') return repo;
  git('config', 'remote.origin.url', join(repo, 'origin.git'));
  git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git('config', 'branch.main.remote', 'origin');
  git('config', 'branch.main.merge', LOCAL);
  // The upstream gains a commit that the local branch lacks.
  if (relation === 'behind' || relation === 'diverged') commit('Upstream only');
  git('update-ref', UPSTREAM, 'HEAD');
  if (relation === 'behind' || relation === 'diverged') git('reset', '-q', '--soft', 'HEAD~1');
  if (relation === 'ahead' || relation === 'diverged') commit('Local only');
  return repo;
}

/** Lets the code under test reach real git through the mocked module and removes the fixture afterwards. */
async function withRealGit(run: (real: RealSpawnSync, root: string) => void): Promise<void> {
  const { spawnSync: real } = await vi.importActual<typeof ChildProcess>('node:child_process');
  const git = vi.mocked(spawnSync);
  git.mockReset();
  git.mockImplementation(real as typeof spawnSync);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-review-base-')));
  try {
    run(real, root);
  } finally {
    vi.unstubAllEnvs();
    git.mockReset();
    rmSync(root, { recursive: true, force: true });
  }
}

const reviewProject = (repoPath: string, defaultBranch = 'main') => ({ repoPath, defaultBranch }) as ProjectRecord;

it.each<[UpstreamRelation, string]>([
  ['none', LOCAL],
  ['equal', UPSTREAM],
  ['behind', UPSTREAM],
  ['ahead', LOCAL],
  ['diverged', LOCAL],
])('reviews against the newer of the default branch and its upstream: %s', async (relation, expected) => {
  await withRealGit((real, root) => {
    const repo = reviewBaseRepo(real, join(root, 'repo'), relation);
    expect(latestReviewBase(reviewProject(repo))).toBe(expected);
  });
});

it('keeps a default branch that is not a local branch as configured', async () => {
  await withRealGit((real, root) => {
    const repo = reviewBaseRepo(real, join(root, 'repo'), 'behind');
    const git = fixtureGit(real, repo);
    git('tag', 'v1');
    git('checkout', '-q', '--detach');
    for (const ref of ['v1', 'HEAD', UPSTREAM, 'origin/main']) {
      expect(latestReviewBase(reviewProject(repo, ref))).toBe(ref);
    }
    // Nothing after the ref lookup runs, so no ancestor check is made for these refs.
    const calls = vi.mocked(spawnSync).mock.calls;
    expect(calls.some(([, args]) => args?.includes('merge-base'))).toBe(false);
    expect(() => latestReviewBase(reviewProject(repo, 'missing'))).toThrow('git rev-parse failed');
  });
});

it('ignores an inherited GIT_DIR when comparing the default branch with its upstream', async () => {
  await withRealGit((real, root) => {
    const repo = reviewBaseRepo(real, join(root, 'repo'), 'behind');
    // The other repository has the same refs in the opposite order, so reading it would flip the answer.
    const decoy = reviewBaseRepo(real, join(root, 'decoy'), 'ahead');
    vi.stubEnv('GIT_DIR', join(decoy, '.git'));
    vi.stubEnv('GIT_WORK_TREE', decoy);
    expect(latestReviewBase(reviewProject(repo))).toBe(UPSTREAM);

    const calls = vi.mocked(spawnSync).mock.calls;
    expect(calls).toHaveLength(3);
    for (const [, args, options] of calls) {
      expect(args).toEqual(expect.arrayContaining(['-C', repo]));
      expect(Object.keys(options?.env ?? {}).filter((name) => name.toUpperCase().startsWith('GIT_'))).toEqual([]);
    }
    const ancestry = calls.find(([, args]) => args?.includes('merge-base'))?.[1];
    expect(ancestry?.slice(-5)).toEqual(['merge-base', '--is-ancestor', '--end-of-options', LOCAL, UPSTREAM]);
  });
});
