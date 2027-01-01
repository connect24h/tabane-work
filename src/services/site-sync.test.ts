import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { handleSiteSync } from '../cli/site-sync-cli.ts';
import { planCleanup, runCleanup } from './cleanup.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { createSiteApiServer } from './site-api.ts';
import { withSiteCheckout } from './site-git.ts';
import { runSite } from './site-runner.ts';
import { openTrustedWorktree, readWorktreeDiffStat } from './pardev-worktree.ts';
import { syncSites } from './site-sync.ts';

const NOW = new Date('2026-12-11T04:00:00.000Z');
let dir: string;
let db: WorkDb;
let origin: string;
let repo: string;
let token: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...SAFE_GIT_ARGS, '-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
}

function remoteRef(ref: string): string {
  return git(origin, 'for-each-ref', '--format=%(objectname)', ref);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-site-sync-')));
  vi.stubEnv('TABANE_WORK_STATE_DIR', dir);
  origin = join(dir, 'origin.git');
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'tracked'), 'original\n');
  git(repo, 'add', 'tracked');
  git(repo, 'commit', '-q', '-m', 'Initial');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  db = new WorkDb(join(dir, 'work.db'));
  db.upsertProject({
    id: 'demo', repoPath: repo, defaultBranch: 'main', priority: 50, concurrency: 2, testCommand: null,
    lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
  }, NOW);
  token = db.sites.add({ id: 'lab', os: 'linux', workers: ['codex'], projects: ['demo'] }, NOW);
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function claimTask() {
  const task = db.createTask({
    // Unique, because a site never claims a duplicate of an implementation that is running or in review.
    projectId: 'demo', title: `Change tracked ${db.listTasks().length + 1}`, description: 'Edit the file', kind: 'implement', category: 'bugfix',
    risk: 'low', priority: 50, proposed: false, createdBy: 'user',
  }, NOW);
  const auth = { id: 'lab', token };
  db.siteAttempts.operate(auth, { action: 'heartbeat', freeDiskGb: 100 }, NOW);
  const reply = db.siteAttempts.operate(auth, { action: 'claim' }, NOW);
  if (reply.kind !== 'claimed') throw new Error(`claim failed: ${reply.kind}`);
  return { task, attempt: reply.claim.attempt, branch: `tw/lab/${task.id}-${reply.claim.attempt.id}` };
}

/** The site clones the remote, commits on top of main and pushes the commits to its work branch. */
function sitePush(branch: string, commits = 1, edit?: (site: string) => void): string {
  const site = join(dir, `site-${commits}-${Math.random().toString(36).slice(2)}`);
  execFileSync('git', ['clone', '-q', origin, site]);
  for (let i = 0; i < commits; i += 1) {
    if (edit) edit(site);
    else writeFileSync(join(site, 'tracked'), `changed ${i}\n`);
    git(site, 'add', '--all');
    git(site, 'commit', '-q', '--allow-empty', '-m', `Site change ${i}`);
  }
  git(site, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(site, 'rev-parse', 'HEAD');
}

function report(claim: ReturnType<typeof claimTask>, result: { status: 'succeeded' | 'failed'; branch: string; commit: string }) {
  const reply = db.siteAttempts.operate({ id: 'lab', token }, {
    action: 'result', id: claim.attempt.id, generation: claim.attempt.generation, result: { ...result, summary: 'Site summary' },
  }, NOW);
  expect(reply.kind).toBe('ok');
}

const sync = (connection = db) => syncSites(connection, { checkoutRoot: join(dir, 'site-checkouts'), now: NOW });

/** Runs one site pass through the API; the worker appends a line to the file the first attempt added. */
async function runSiteRework(): Promise<void> {
  const site = join(dir, 'rework');
  git(dir, 'clone', '-q', '--single-branch', origin, site);
  git(site, 'config', 'user.name', 'Fixture');
  git(site, 'config', 'user.email', 'fixture@example.invalid');
  const server = createSiteApiServer({ openDb: () => new WorkDb(join(dir, 'work.db')), now: () => NOW, minFreeDiskGB: 0 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing API port');
    const code = await runSite({
      baseUrl: `http://127.0.0.1:${address.port}`, siteId: 'lab', token, worker: 'codex', workDir: dir,
      projects: new Map([['demo', { repoPath: site, testCommand: ['fixture-test'] }]]),
    }, {
      once: true, tests: async () => {},
      worker: async ({ cwd }) => {
        const file = join(cwd, 'added');
        writeFileSync(file, readFileSync(file, 'utf8') + 'second\n');
      },
    });
    expect(code).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function reportedChange() {
  const claim = claimTask();
  report(claim, { status: 'succeeded', branch: claim.branch, commit: sitePush(claim.branch) });
  return claim.task.id;
}

function expectReviewDiff(taskId: number) {
  const task = db.getTask(taskId)!;
  expect(task.status).toBe('review');
  const tree = openTrustedWorktree(repo, task.worktreePath!);
  expect(readWorktreeDiffStat(tree, task.baseCommit!)).toBe('1 files changed');
}

describe('site sync', () => {
  it.each(['after listing', 'before applying'])('preserves the review checkout when sync overlaps %s', (stage) => {
    const taskId = reportedChange();
    const other = new WorkDb(join(dir, 'work.db'));
    const pending = db.siteResults.pending.bind(db.siteResults);
    const apply = db.siteResults.apply.bind(db.siteResults);
    const otherPending = vi.spyOn(other.siteResults, 'pending');
    const otherApply = vi.spyOn(other.siteResults, 'apply');
    const firstApply = vi.spyOn(db.siteResults, 'apply');
    const reports: ReturnType<typeof sync>[] = [];
    try {
      if (stage === 'after listing') {
        vi.spyOn(db.siteResults, 'pending').mockImplementationOnce(() => {
          const snapshot = pending();
          reports.push(sync(other));
          return snapshot;
        });
      } else {
        firstApply.mockImplementationOnce((...args) => {
          reports.push(sync(other));
          return apply(...args);
        });
      }
      reports.push(sync());
      expect(otherPending.mock.results[0]?.value).toMatchObject([{ taskId }]);
      expect(reports.flatMap((run) => run.errors)).toEqual([]);
      expect(reports.flatMap((run) => run.harvested)).toEqual([{ taskId, outcome: 'review' }]);
      expect(firstApply.mock.calls.length + otherApply.mock.calls.length).toBe(1);
      expectReviewDiff(taskId);
    } finally {
      other.close();
    }
  });

  it('retries an interrupted sync with a registered checkout left before apply', () => {
    const taskId = reportedChange();
    vi.spyOn(db.siteResults, 'apply').mockImplementationOnce(() => { throw new Error('interrupted'); });
    expect(sync().errors).toEqual([`task #${taskId}: interrupted`]);
    expect(db.siteResults.pending()).toMatchObject([{ taskId }]);
    expect(sync()).toMatchObject({ errors: [], harvested: [{ taskId, outcome: 'review' }] });
    expectReviewDiff(taskId);
  });

  it('publishes the base branch of every project a site serves', () => {
    const report = sync();
    expect(remoteRef('refs/heads/tw/base/demo')).toBe(git(repo, 'rev-parse', 'main'));
    expect(report.bases).toEqual(['demo']);
  });

  it('harvests a commit with more than 1 MiB of raw tracked diff output', () => {
    const claim = claimTask();
    const commit = sitePush(claim.branch, 1, (site) => {
      const nested = join(site, ...Array<string>(3).fill('x'.repeat(230)));
      mkdirSync(nested, { recursive: true });
      for (let i = 0; i < 1600; i += 1) writeFileSync(join(nested, `file-${i}`), '');
    });
    report(claim, { status: 'succeeded', branch: claim.branch, commit });
    expect(sync()).toMatchObject({ errors: [], harvested: [{ taskId: claim.task.id, outcome: 'review' }] });
  }, 30_000);

  it('turns a succeeded result into a reviewable checkout and deletes the branch once the task is finished', () => {
    const claim = claimTask();
    const commit = sitePush(claim.branch);
    report(claim, { status: 'succeeded', branch: claim.branch, commit });

    expect(sync().harvested).toEqual([{ taskId: claim.task.id, outcome: 'review' }]);
    const task = db.getTask(claim.task.id)!;
    expect(task).toMatchObject({
      status: 'review', reviewStatus: 'pending', baseCommit: git(repo, 'rev-parse', 'main'),
      verificationSummary: 'site tests passed; site work is not run on the VPS before review',
    });
    expect(readFileSync(join(task.worktreePath!, 'tracked'), 'utf8')).toBe('changed 0\n');
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
    // A second run changes nothing, and the branch stays until the task is finished.
    expect(sync().harvested).toEqual([]);
    expect(remoteRef(`refs/heads/${claim.branch}`)).toBe(commit);

    db.rejectTask(claim.task.id, 'Not needed', NOW);
    expect(sync().deleted).toEqual([claim.branch]);
    expect(remoteRef(`refs/heads/${claim.branch}`)).toBe('');
    expect(sync().deleted).toEqual([]);
  });

  it('restores reviewed work without running filters selected by its .gitattributes', async () => {
    const { task, attempt, branch } = claimTask();
    const commit = sitePush(branch, 1, (site) => {
      writeFileSync(join(site, '.gitattributes'), 'added filter=fixture\n');
      writeFileSync(join(site, 'added'), 'first\n');
    });
    const marker = join(dir, 'filter-ran');
    git(repo, 'config', 'filter.fixture.smudge', `touch "${marker}" && cat`);
    await withSiteCheckout({
      repoPath: repo, projectId: 'demo', taskId: task.id, siteId: 'lab', attemptId: attempt.id,
      reviewedWork: { siteId: 'lab', attemptId: attempt.id, commit },
      workDir: dir, signal: new AbortController().signal, onCleanupFailure: vi.fn(),
    }, ({ path }) => {
      expect(readFileSync(join(path, 'added'), 'utf8')).toBe('first\n');
      expect(existsSync(marker)).toBe(false);
      return Promise.resolve();
    });
  });

  it('reviews both changes in one commit and cleans up only the replaced site checkout', async () => {
    db.setProjectSiteOnly('demo', true, NOW);
    const claim = claimTask();
    const id = claim.task.id;
    const commit = sitePush(claim.branch, 1, (site) => writeFileSync(join(site, 'added'), 'first\n'));
    report(claim, { status: 'succeeded', branch: claim.branch, commit });
    expect(sync().harvested).toEqual([{ taskId: id, outcome: 'review' }]);
    const base = db.getTask(id)!.baseCommit!;
    db.markReviewRunning(id, { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' }, NOW);
    db.proposeTaskRework(id, { reviewNotes: 'Extend the new file' }, NOW);
    db.approveTask(id, NOW);

    const previous = db.getTask(id)!.worktreePath!;
    expect(planCleanup(db)).toEqual([]);
    await runSiteRework();

    expect(sync()).toMatchObject({ harvested: [{ taskId: id, outcome: 'review' }], errors: [] });
    const task = db.getTask(id)!;
    expect(task).toMatchObject({ status: 'review', reviewStatus: 'pending', baseCommit: base });
    expect(git(task.worktreePath!, 'rev-parse', 'HEAD^@')).toBe(base);
    expect(readFileSync(join(task.worktreePath!, 'added'), 'utf8')).toBe('first\nsecond\n');
    const plan = planCleanup(db);
    expect(plan).toMatchObject([{ taskId: id, worktree: previous, branch: null, removeWorktree: true }]);
    writeFileSync(join(previous, 'notes'), 'keep');
    expect(runCleanup(db, plan)).toMatchObject([{ result: 'skipped' }]);
    expect(planCleanup(db)).toMatchObject([{ worktree: previous, removeWorktree: false }]);
    rmSync(join(previous, 'notes'));
    expect(runCleanup(db, planCleanup(db))).toMatchObject([{ result: 'removed' }]);
    expect(existsSync(previous)).toBe(false);
    expect(db.getTask(id)?.worktreePath).toBe(task.worktreePath);
    expect(existsSync(task.worktreePath!)).toBe(true);
    expect(planCleanup(db)).toEqual([]);
  });

  it('keeps the reviewed branch when a site-only rework fails so an approved retry restores the change', async () => {
    db.setProjectSiteOnly('demo', true, NOW);
    const claim = claimTask();
    const id = claim.task.id;
    const commit = sitePush(claim.branch, 1, (site) => writeFileSync(join(site, 'added'), 'first\n'));
    report(claim, { status: 'succeeded', branch: claim.branch, commit });
    expect(sync().harvested).toEqual([{ taskId: id, outcome: 'review' }]);
    const base = db.getTask(id)!.baseCommit!;
    db.markReviewRunning(id, { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' }, NOW);
    db.proposeTaskRework(id, { reviewNotes: 'Extend the new file' }, NOW);
    db.approveTask(id, NOW);

    const failed = db.siteAttempts.operate({ id: 'lab', token }, { action: 'claim' }, NOW);
    if (failed.kind !== 'claimed') throw new Error(`claim failed: ${failed.kind}`);
    expect(failed.claim.task.id).toBe(id);
    report({ ...claim, attempt: failed.claim.attempt }, { status: 'failed', branch: '', commit: '' });
    const failedSync = sync();
    expect(failedSync).toMatchObject({ harvested: [{ taskId: id, outcome: 'failed' }], errors: [] });
    expect(failedSync.deleted).toEqual([`tw/lab/${id}-${failed.claim.attempt.id}`]);
    expect(db.getTask(id)).toMatchObject({ status: 'failed', reviewRounds: 1, worktreePath: null });
    const previous = join(dir, 'site-checkouts', claim.attempt.id);
    const plan = planCleanup(db);
    expect(plan).toMatchObject([{ taskId: id, worktree: previous, removeWorktree: true }]);
    expect(runCleanup(db, plan)).toMatchObject([{ result: 'removed' }]);
    expect(existsSync(previous)).toBe(false);
    expect(remoteRef(`refs/heads/${claim.branch}`)).toBe(commit);
    expect(sync().deleted).toEqual([]);

    db.approveTask(id, NOW);
    await runSiteRework();
    expect(sync()).toMatchObject({ harvested: [{ taskId: id, outcome: 'review' }], errors: [], deleted: [] });
    const task = db.getTask(id)!;
    expect(task).toMatchObject({ status: 'review', baseCommit: base });
    expect(git(task.worktreePath!, 'rev-parse', 'HEAD^@')).toBe(base);
    expect(readFileSync(join(task.worktreePath!, 'added'), 'utf8')).toBe('first\nsecond\n');

    // Once the task is finished, the reviewed branch and the retry's branch are both deleted.
    db.rejectTask(id, 'Not needed', NOW);
    const deleted = sync().deleted;
    expect(deleted).toHaveLength(2);
    expect(deleted).toContain(claim.branch);
    expect(remoteRef(`refs/heads/${claim.branch}`)).toBe('');
  });

  it('rechecks site checkout references from other tasks before removal', () => {
    const id = reportedChange();
    expect(sync().harvested).toEqual([{ taskId: id, outcome: 'review' }]);
    const previous = db.getTask(id)!.worktreePath!;
    db.rejectTask(id, 'Finished', NOW);
    expect(planCleanup(db)).toMatchObject([{ worktree: previous, removeWorktree: true }]);
    db.clearTaskWorktree(id, previous);
    const plan = planCleanup(db);
    expect(plan).toMatchObject([{ worktree: previous, removeWorktree: true }]);

    const alias = join(dir, 'active');
    symlinkSync(previous, alias);
    const other = db.createTask({
      projectId: 'demo', title: 'Other work', description: '', kind: 'implement', category: 'bugfix',
      risk: 'low', priority: 50, proposed: false, createdBy: 'user',
    }, NOW);
    db.markTaskRunning(other.id, {
      worker: 'codex', orchestrator: 'test', pardevRun: 'run', pardevTask: 't2', branch: 'work', worktreePath: alias,
    }, NOW);
    expect(planCleanup(db)).toEqual([]);
    expect(runCleanup(db, plan)).toMatchObject([{ result: 'skipped' }]);
    expect(existsSync(previous)).toBe(true);
  });

  it('fails the task for a failed result without fetching anything', () => {
    const claim = claimTask();
    report(claim, { status: 'failed', branch: '', commit: '' });
    expect(sync().harvested).toEqual([{ taskId: claim.task.id, outcome: 'failed' }]);
    expect(db.getTask(claim.task.id)).toMatchObject({ status: 'failed', worktreePath: null });
    expect(db.siteResults.branchesToDelete()).toEqual([]);
  });

  it.each([
    ['a commit other than the reported one', 'does not match the reported commit'],
    ['an unexpected branch name', 'reported an unexpected branch'],
    ['more than one commit', 'must be one commit on top of the base'],
  ])('fails the task when the site pushed %s', (kind, reason) => {
    const claim = claimTask();
    const commits = kind === 'more than one commit' ? 2 : 1;
    const commit = sitePush(claim.branch, commits);
    const reported = kind === 'a commit other than the reported one' ? git(repo, 'rev-parse', 'main') : commit;
    const branch = kind === 'an unexpected branch name' ? 'main' : claim.branch;
    report(claim, { status: 'succeeded', branch, commit: reported });

    expect(sync().harvested).toEqual([{ taskId: claim.task.id, outcome: 'failed' }]);
    const task = db.getTask(claim.task.id)!;
    expect(task.status).toBe('failed');
    expect(task.verificationSummary).toContain(reason);
    expect(task.worktreePath).toBeNull();
  });

  it('reports through the CLI and exits 1 when something could not be synced', () => {
    let out = '';
    const rt = { stdout: { write: (chunk: string) => { out += chunk; } }, stderr: { write: () => {} }, now: () => NOW };
    expect(handleSiteSync([], db, rt)).toBe(0);
    expect(out).toBe('base published: demo\n');
    git(repo, 'remote', 'set-url', 'origin', join(dir, 'missing.git'));
    out = '';
    expect(handleSiteSync(['--json'], db, rt)).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ bases: [], errors: ['demo: could not publish the base branch'] });
  });

  it('fails the task when the site pushed a merge commit that brings in other history', () => {
    const claim = claimTask();
    const site = join(dir, 'site-merge');
    execFileSync('git', ['clone', '-q', origin, site]);
    git(site, 'checkout', '-q', '--orphan', 'other');
    writeFileSync(join(site, 'unrelated'), 'other history\n');
    git(site, 'add', 'unrelated');
    git(site, 'commit', '-q', '-m', 'Unrelated');
    git(site, 'checkout', '-q', 'main');
    git(site, 'merge', '-q', '--allow-unrelated-histories', '--no-edit', 'other');
    git(site, 'push', '-q', 'origin', `HEAD:refs/heads/${claim.branch}`);
    report(claim, { status: 'succeeded', branch: claim.branch, commit: git(site, 'rev-parse', 'HEAD') });

    expect(sync().harvested).toEqual([{ taskId: claim.task.id, outcome: 'failed' }]);
    expect(db.getTask(claim.task.id)?.verificationSummary).toContain('must be one commit on top of the base');
  });

  it('refuses a symlink in the site work', () => {
    const claim = claimTask();
    const commit = sitePush(claim.branch, 1, (site) => symlinkSync('/etc/hostname', join(site, 'link')));
    report(claim, { status: 'succeeded', branch: claim.branch, commit });
    sync();
    expect(db.getTask(claim.task.id)).toMatchObject({ status: 'failed', worktreePath: null });
    expect(db.getTask(claim.task.id)?.verificationSummary).toContain('must not add symlinks or submodules');
  });

  it('does not run the project tests on site work, reuses a leftover checkout and marks empty work done', () => {
    db.upsertProject({ ...db.getProject('demo')!, testCommand: 'touch ran-on-vps; exit 1' }, NOW);
    const changed = claimTask();
    mkdirSync(join(dir, 'site-checkouts', changed.attempt.id), { recursive: true });
    report(changed, { status: 'succeeded', branch: changed.branch, commit: sitePush(changed.branch) });
    expect(sync().harvested).toEqual([{ taskId: changed.task.id, outcome: 'review' }]);
    expect(existsSync(join(db.getTask(changed.task.id)!.worktreePath!, 'ran-on-vps'))).toBe(false);

    const empty = claimTask();
    report(empty, { status: 'succeeded', branch: empty.branch, commit: sitePush(empty.branch, 1, () => {}) });
    expect(sync().harvested).toEqual([{ taskId: empty.task.id, outcome: 'done' }]);
    // The finished task's branch is deleted in the same run.
    expect(remoteRef(`refs/heads/${empty.branch}`)).toBe('');
  });

  it('deletes the branch of an attempt a person released', () => {
    const claim = claimTask();
    sitePush(claim.branch);
    db.siteAttempts.release(claim.attempt.id, NOW);
    expect(sync().deleted).toEqual([claim.branch]);
    expect(remoteRef(`refs/heads/${claim.branch}`)).toBe('');
  });

  it('keeps the task running and retries when the work branch cannot be fetched yet', () => {
    const claim = claimTask();
    report(claim, { status: 'succeeded', branch: claim.branch, commit: 'b'.repeat(40) });
    const result = sync();
    expect(result.harvested).toEqual([]);
    expect(result.errors).toEqual([`task #${claim.task.id}: could not fetch the site work branch`]);
    expect(db.getTask(claim.task.id)?.status).toBe('running');
    expect(existsSync(join(dir, 'site-checkouts'))).toBe(false);
  });
});
