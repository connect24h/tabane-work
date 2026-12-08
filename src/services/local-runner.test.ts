import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { localWorkerArgs, startLocalWorker } from './local-runner.ts';

it.each([
  ['codex', '--sandbox', 'read-only', 'workspace-write'],
  ['claude', '--permission-mode', 'dontAsk', 'acceptEdits'],
  ['agy', '--mode', 'plan', 'accept-edits'],
] as const)('chooses explicit permissions for %s', (worker, option, readOnly, implement) => {
  const reader = localWorkerArgs(worker, true);
  const writer = localWorkerArgs(worker, false);
  expect(reader[reader.indexOf(option) + 1]).toBe(readOnly);
  expect(writer[writer.indexOf(option) + 1]).toBe(implement);
  expect([...reader, ...writer].join(' ')).not.toMatch(/--yolo|dangerously-skip-permissions/);
});

it('removes the new worktree and branch when a prepared patch cannot be used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-runner-'));
  const repo = join(dir, 'repo');
  const metadata = join(dir, 'run');
  const runner = join(dir, 'runner.mjs');
  const patchPath = join(dir, 'fixture.patch');
  const branch = 'fixture/new-run';
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  try {
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Fixture');
    writeFileSync(runner, '');
    writeFileSync(patchPath, 'invalid patch fixture');
    expect(() => startLocalWorker(runner, {
      repo, metadata, patchPath, branch, base: 'main', worker: 'codex', promptPath: runner,
      worktree: join(metadata, 'worktree-checkout'), readOnly: false,
    })).toThrow();
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(git('branch', '--list', branch)).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
