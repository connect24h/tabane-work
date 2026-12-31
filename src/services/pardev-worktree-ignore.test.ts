import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import {
  MAX_UNTRACKED_BYTES, MAX_UNTRACKED_FILES, openTrustedWorktree, readWorktreeDiffStat, readWorktreePatch,
  worktreeHasChanges, type TrustedWorktree,
} from './pardev-worktree.ts';

let dir: string;
let repo: string;
let worktree: string;
let base: string;
let tree: TrustedWorktree;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...SAFE_GIT_ARGS, '-C', cwd, ...args], { encoding: 'utf-8' }).trim();
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

/** Paths that the patch adds as new files. */
function addedFiles(patch: string): string[] {
  return [...patch.matchAll(/^diff --git a\/(.+) b\/\1\nnew file mode /gm)].map((match) => match[1]!);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-ignore-')));
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.name', 'Test Author');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  // The fixture must not depend on the developer's global ignore file.
  git(repo, 'config', 'core.excludesFile', devNull);
  write(repo, 'Makefile', 'test:\n\t@echo ok\n');
  write(repo, '.gitignore', 'node_modules/\n*.log\n');
  write(repo, 'sub/.gitignore', 'out/\n/local.txt\n!keep.log\n');
  write(repo, 'sub/tracked.txt', 'tracked\n');
  write(repo, 'br[a]ck/.gitignore', 'gen.txt\n');
  write(repo, 'br[a]ck/tracked.txt', 'tracked\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Initial');
  base = git(repo, 'rev-parse', 'HEAD');
  worktree = join(dir, 'checkout');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
  tree = openTrustedWorktree(repo, worktree);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('worker-written ignore rules', () => {
  it.each([
    ['the tracked root .gitignore', () => write(worktree, '.gitignore', '*\n')],
    ['a new nested .gitignore', () => write(worktree, 'payload/.gitignore', '*\n')],
    ['a tracked nested .gitignore', () => write(worktree, 'sub/.gitignore', '*\n')],
    ['info/exclude in the shared git directory', () => write(join(repo, '.git'), 'info/exclude', '*\n')],
  ])('do not hide new files when written to %s', (_label, hide) => {
    hide();
    write(worktree, '.h.sh', 'echo hidden-payload\n');
    write(worktree, 'payload/run.sh', 'echo nested-payload\n');
    write(worktree, 'sub/added.txt', 'sub-payload\n');
    write(worktree, 'Makefile', 'test:\n\t@. ./.h.sh; echo ok\n');

    const patch = readWorktreePatch(tree, base);
    expect(patch).toContain('+echo hidden-payload');
    expect(patch).toContain('+echo nested-payload');
    expect(patch).toContain('+sub-payload');
    expect(addedFiles(patch)).toEqual(expect.arrayContaining(['.h.sh', 'payload/run.sh', 'sub/added.txt']));
    expect(readWorktreeDiffStat(tree, base)).toMatch(/^[4-9] files changed$/);
  });

  it('never classifies a change that only adds files as empty', () => {
    write(worktree, 'tools/.gitignore', '*\n');
    write(worktree, 'tools/run.sh', 'echo hidden\n');

    expect(readWorktreeDiffStat(tree, base)).toBe('2 files changed');
    expect(worktreeHasChanges(tree)).toBe(true);
    expect(addedFiles(readWorktreePatch(tree, base)).sort()).toEqual(['tools/.gitignore', 'tools/run.sh']);
  });
});

it("keeps the base commit's own ignore rules, including nested files, anchors and negations", () => {
  const ignored = [
    'node_modules/dep/index.js', 'top.log', 'sub/out/a.txt', 'sub/deeper/out/b.txt', 'sub/local.txt',
    'sub/x/y.log', 'br[a]ck/gen.txt', 'br[a]ck/deep/gen.txt',
  ];
  const shown = ['new.txt', 'sub/deeper/local.txt', 'sub/keep.log', 'brack/gen.txt'];
  for (const file of [...ignored, ...shown]) write(worktree, file, `content of ${file}\n`);
  // Git's own reading of the unchanged ignore files is the reference.
  const reference = git(worktree, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  expect(reference.sort()).toEqual([...shown].sort());

  // A worker that deletes or rewrites the base rules changes neither result.
  write(worktree, 'sub/.gitignore', '');
  write(worktree, '.gitignore', 'new.txt\n');
  const patch = readWorktreePatch(tree, base);
  expect(addedFiles(patch).sort()).toEqual([...shown].sort());
  expect(readWorktreeDiffStat(tree, base)).toBe(`${shown.length + 2} files changed`);
// Runs many git processes, which exceeds the default 5 s limit on a loaded host.
}, 30_000);

describe('limits on untracked content', () => {
  it('fails closed when a worker adds more files than can be reviewed', () => {
    for (let i = 0; i <= MAX_UNTRACKED_FILES; i += 1) write(worktree, `generated/f${i}.txt`, 'x');

    expect(() => readWorktreeDiffStat(tree, base)).toThrow(/untracked files exceed/);
    expect(() => readWorktreePatch(tree, base)).toThrow(/untracked files exceed/);
    // Cleanup only needs to know that something is left, so it does not throw.
    expect(worktreeHasChanges(tree)).toBe(true);
  });

  it('fails closed when untracked files are larger than can be reviewed', () => {
    write(worktree, 'build/bundle.js', '');
    truncateSync(join(worktree, 'build/bundle.js'), MAX_UNTRACKED_BYTES + 1);

    expect(() => readWorktreeDiffStat(tree, base)).toThrow(/untracked files exceed/);
    expect(() => readWorktreePatch(tree, base)).toThrow(/untracked files exceed/);
  });

  it('reports the Git output limit when a new text file expands past the buffer', () => {
    // Git prefixes every diff line with '+', so 16 MiB of newlines needs over 32 MiB of output.
    write(worktree, 'blank-lines.txt', '\n'.repeat(MAX_UNTRACKED_BYTES));
    expect(() => readWorktreePatch(tree, base)).toThrow(expect.objectContaining({
      message: 'git diff output exceeded 32 MiB',
      cause: expect.objectContaining({ code: 'ENOBUFS' }),
    }));
  }, 30_000);

  it('bounds the combined patch even if each individual Git result fits', () => {
    const lines = '\n'.repeat(MAX_UNTRACKED_BYTES / 2);
    write(worktree, 'a.txt', lines);
    write(worktree, 'b.txt', lines);
    expect(() => readWorktreePatch(tree, base)).toThrow('worktree patch exceeds the review limit of 32 MiB');
  }, 30_000);

  it('fails closed on an untracked nested repository, whose files git does not list', () => {
    execFileSync('git', ['init', '-q', join(worktree, 'vendor')]);
    write(worktree, 'vendor/payload.sh', 'echo hidden\n');

    expect(() => readWorktreeDiffStat(tree, base)).toThrow(/nested repository/);
    expect(() => readWorktreePatch(tree, base)).toThrow(/nested repository/);
  });
});
