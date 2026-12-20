import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  openTrustedWorktree, readWorktreeArchive, readWorktreeDiffStat, readWorktreePatch, worktreeHasChanges,
} from './pardev-worktree.ts';

const hasLfs = spawnSync('git', ['lfs', 'version'], { stdio: 'ignore' }).status === 0;
const fixtureEnv = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_LFS_SKIP_SMUDGE: '0' };
let root: string;
let repo: string;
let checkout: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', `core.hooksPath=${devNull}`, '-C', cwd, ...args], {
    encoding: 'utf8', env: fixtureEnv,
  }).trim();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-lfs-')));
  repo = join(root, 'repo');
  checkout = join(root, 'checkout');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it.skipIf(!hasLfs)('detects real LFS edits and returns empty diffs for a clean smudged checkout', () => {
  git(repo, 'lfs', 'install', '--local', '--skip-repo');
  writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  const content = Buffer.from([0, 42, 255]);
  writeFileSync(join(repo, 'asset.bin'), content);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial');
  const base = git(repo, 'rev-parse', 'HEAD');
  expect(git(repo, 'show', 'HEAD:asset.bin')).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
  git(repo, 'worktree', 'add', '-q', '-b', 'worker', checkout, base);
  const asset = join(checkout, 'asset.bin');
  expect(readFileSync(asset)).toEqual(content);
  // Force Git to check the contents even if the index's file metadata was fresh after checkout.
  utimesSync(asset, 1, 1);
  expect(git(checkout, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all')).toBe('');

  git(repo, 'config', 'filter.lfs.process', join(root, 'missing-lfs-filter'));
  const tree = openTrustedWorktree(repo, checkout);
  expect(worktreeHasChanges(tree)).toBe(false);
  expect(readWorktreeArchive(tree)).toEqual({
    baseCommit: base, changes: Buffer.alloc(0), staged: Buffer.alloc(0), untracked: Buffer.alloc(0),
  });
  expect(readWorktreePatch(tree, base)).toBe('');
  expect(readWorktreeDiffStat(tree, base)).toBe('');

  writeFileSync(asset, Buffer.from([0, 43, 255, 42]));
  utimesSync(asset, 2, 2);
  expect(worktreeHasChanges(tree)).toBe(true);
  expect(readWorktreeDiffStat(tree, base)).toBe('1 files changed');
  const patch = readWorktreePatch(tree, base, { forReview: true });
  const oid = /^\+oid sha256:([0-9a-f]{64})$/m.exec(patch)?.[1];
  expect(oid).toBeDefined();
  expect(readWorktreeArchive(tree).changes.toString()).toContain(`+oid sha256:${oid}`);
  const object = oid!;
  expect(readFileSync(join(repo, '.git', 'lfs', 'objects', object.slice(0, 2), object.slice(2, 4), object)))
    .toEqual(readFileSync(asset));
});

it('ignores other filter definitions even when checkout attributes select them', () => {
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '--detach', checkout, base);
  git(repo, 'config', 'filter.fixture.clean', join(root, 'missing-filter'));
  git(repo, 'config', 'filter.fixture.required', 'true');
  writeFileSync(join(checkout, '.gitattributes'), '*.txt filter=fixture\n');
  writeFileSync(join(checkout, 'tracked.txt'), 'edited\n');

  expect(readWorktreePatch(openTrustedWorktree(repo, checkout), base)).toContain('+edited');
});
