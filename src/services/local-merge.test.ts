import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { mergeLocal, patchDigest } from './local-merge.ts';
import { openTrustedWorktree, readWorktreePatch } from './pardev-worktree.ts';

let root: string, repo: string, tree: string, base: string, id: number, db: WorkDb;
function git(...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tabane-merge-'));
  repo = join(root, 'repo');
  tree = join(root, 'worker');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '--allow-empty', '-qm', 'base');
  base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '-b', 'worker', tree);
  writeFileSync(join(tree, 'code.txt'), 'verified\n');
  db = new WorkDb(join(root, 'work.db'));
  db.upsertProject({
    id: 'demo', enabled: true, repoPath: repo, defaultBranch: 'main', priority: 50, concurrency: 1,
    testCommand: 'true', lintCommand: null, slackChannel: null, quietHours: null,
    autonomy: { ...DEFAULT_AUTONOMY, local_merge: 'auto' }, sourceManifest: null,
  });
  id = db.createTask({ projectId: 'demo', title: 'demo', description: '', kind: 'implement',
    category: 'test', risk: 'low', priority: 50, proposed: false, createdBy: 'fixture', requiredCheck: 'test' }).id;
});

afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

function review(changed = false) {
  const run = { pardevRun: 'run', pardevTask: 'task' };
  db.markTaskRunning(id, { ...run, worker: 'codex', orchestrator: 'timer', branch: 'worker', worktreePath: tree, baseCommit: base });
  const digest = patchDigest(readWorktreePatch(openTrustedWorktree(repo, tree), base, { forReview: true }));
  db.markTaskFinished({ id, ...run }, { status: 'review', resultSummary: '', verificationSummary: 'configured verification passed',
    exitCode: 0, diffStat: '1', verifiedDigest: digest });
  db.markReviewRunning(id, { ...run, worker: 'claude' });
  db.bindReviewPatch(id, run, changed ? 'different' : digest);
  db.markReviewFinished(id, { reviewStatus: 'passed', reviewNotes: '' });
}

it('previews without changing HEAD, applies only the reviewed patch once', () => {
  review();
  expect(mergeLocal(db, 'demo', false)).toEqual([{ id, state: 'ready' }]);
  expect(git('rev-parse', 'HEAD')).toBe(base);
  expect(mergeLocal(db, 'demo', true)).toEqual([{ id, state: 'merged' }]);
  expect(git('show', 'HEAD:code.txt')).toBe('verified');
  expect(db.getTask(id)?.status).toBe('done');
  expect(mergeLocal(db, 'demo', true)).toEqual([]);
});

it.each([
  ['review', 'missing-evidence'], ['worker', 'patch-changed'], ['dirty', 'target-changed'], ['branch', 'target-changed'],
  ['policy', 'policy'], ['focus', 'policy'], ['advanced', 'target-changed'],
])('holds on %s changes', (reason, code) => {
  review(reason === 'review');
  if (reason === 'worker') writeFileSync(join(tree, 'code.txt'), 'different');
  if (reason === 'dirty') writeFileSync(join(repo, 'pending'), 'local');
  if (reason === 'branch') git('switch', '-qc', 'other');
  if (reason === 'advanced') git('commit', '--allow-empty', '-qm', 'new');
  if (reason === 'focus') db.setProjectFocus('demo', new Date(Date.now() + 60_000).toISOString());
  if (reason === 'policy') db.upsertProject({ ...db.getProject('demo')!, autonomy: DEFAULT_AUTONOMY });
  const head = git('rev-parse', 'HEAD');
  expect(mergeLocal(db, 'demo', false)).toEqual([{ id, state: 'held', reason: code }]);
  expect(mergeLocal(db, 'demo', true)).toEqual([{ id, state: 'held', reason: code }]);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(db.getTask(id)?.status).toBe('review');
});

it.each([['sensitive', 'sensitive-path'], ['symlink', 'unsupported-entry']])('holds unsupported %s changes in preview and apply', (reason, code) => {
  if (reason === 'symlink') symlinkSync('code.txt', join(tree, 'link'));
  else writeFileSync(join(tree, '.env'), 'fixture');
  review();
  for (const apply of [false, true]) expect(mergeLocal(db, 'demo', apply)).toEqual([{ id, state: 'held', reason: code }]);
  expect(git('rev-parse', 'HEAD')).toBe(base);
});

it('reports an in-progress Git operation', () => {
  review();
  writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${base}\n`);
  for (const apply of [false, true]) expect(mergeLocal(db, 'demo', apply)).toEqual([{ id, state: 'held', reason: 'git-in-progress' }]);
  expect(git('rev-parse', 'HEAD')).toBe(base);
});

it('maps unexpected errors to a generic reason without their text', () => {
  review();
  const secret = join(root, 'private-detail');
  db.validateRepoPath = () => { throw new Error(secret); };
  for (const apply of [false, true]) {
    const results = mergeLocal(db, 'demo', apply);
    expect(results).toEqual([{ id, state: 'held', reason: 'unknown' }]);
    expect(JSON.stringify(results)).not.toContain('private-detail');
  }
});
