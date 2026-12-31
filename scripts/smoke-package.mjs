import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const bundle = resolve(process.argv[2] ?? 'dist/tabane-work.mjs');
const root = mkdtempSync(join(tmpdir(), 'tabane-work-package-'));
const repo = join(root, 'repo');
const bin = join(root, 'bin');
const env = {
  TABANE_WORK_STATE_DIR: join(root, 'state'),
  TABANE_WORK_DB: join(root, 'state', 'work.db'),
  TABANE_WORK_CONFIG: join(root, 'fixture-config.json'),
  TABANE_CORE_BIN: join(root, 'missing-tabane'),
  PARDEV_HOME: join(root, 'runs'),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
};

function run(args) {
  return execFileSync(process.execPath, [bundle, ...args], { cwd: root, env, encoding: 'utf8', timeout: 15_000 });
}

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], {
    env: { ...env, GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z' },
    encoding: 'utf8',
  });
}

async function waitForTask(id, matches) {
  for (let attempt = 0; attempt < 40; attempt++) {
    run(['sync']);
    const task = JSON.parse(run(['task', 'list', '--json'])).find(item => item.id === id);
    if (matches(task)) return;
    if (task.status === 'failed' || task.reviewStatus === 'error') throw new Error('Fixture worker failed');
    await delay(100);
  }
  throw new Error('Fixture worker did not finish');
}

async function smokeIntegration() {
  git(['config', 'user.name', 'Fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  const dir = join(root, 'manifests');
  mkdirSync(dir);
  writeFileSync(join(dir, 'demo.yaml'), JSON.stringify({
    id: 'demo', repo_path: repo, test_command: 'grep -q verified fixture.txt', autonomy: { local_merge: 'auto' },
  }));
  run(['project', 'import', '--dir', dir]);
  writeFileSync(env.TABANE_CORE_SCRIPT, [
    "const windows = ['codex', 'claude'].map(source => ({source, window:'7d', observedAt:new Date().toISOString(),",
    "resetsAt:new Date(Date.now()+86400000).toISOString(), level:'ok', usedPercent:10, elapsed:0.8,",
    "projectedPercent:13, unusedPercent:87, stale:false}));",
    "process.stdout.write(JSON.stringify({ windows, failures:[], warning:false }));",
  ].join('\n'));
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\ncat >/dev/null\necho verified >fixture.txt\n', { mode: 0o700 });
  writeFileSync(join(bin, 'claude'), [
    '#!/bin/sh', 'cat >/dev/null', 'grep -q "^+verified" .tabane-review.patch || exit 1',
    `echo '{"verdict":"PASS","summary":"Fixture checked","issues":[]}'`,
  ].join('\n'), { mode: 0o700 });
  const { id } = JSON.parse(run(['task', 'add', '--project', 'demo', '--title', 'Add fixture', '--risk', 'low',
    '--worker', 'codex', '--require', 'test', '--json']));
  for (const matches of [task => task.status === 'review', task => task.reviewStatus === 'passed']) {
    assert.equal(JSON.parse(run(['dispatch', '--json'])).executed[0]?.taskId, id);
    await waitForTask(id, matches);
  }
  const args = ['merge-local', '--project', 'demo'];
  assert.deepEqual(JSON.parse(run(args)), [{ id, state: 'ready' }]);
  assert.deepEqual(JSON.parse(run([...args, '--apply'])), [{ id, state: 'merged' }]);
  assert.equal(git(['show', 'HEAD:fixture.txt']).trim(), 'verified');
  assert.equal(git(['status', '--porcelain']), '');
}

try {
  // The tiny synthetic checkout must fit on a small tmpfs, independently of the production disk reserve.
  writeFileSync(env.TABANE_WORK_CONFIG, JSON.stringify({ limits: { minFreeDiskGB: 0.1 } }), { mode: 0o600 });
  mkdirSync(repo);
  mkdirSync(bin);
  git(['init', '-q', '-b', 'main']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Fixture']);
  assert.match(run(['--version']), /^\d+\.\d+\.\d+/);
  run(['project', 'add', '--id', 'demo', '--repo', repo]);
  const task = JSON.parse(run(['task', 'add', '--project', 'demo', '--title', 'Inspect fixture', '--kind', 'research',
    '--category', 'docs', '--risk', 'low', '--worker', 'agy', '--json']));
  assert.equal(JSON.parse(run(['dispatch', '--dry-run', '--json'])).plan.assignments.length, 0);
  const report = join(root, 'board.html');
  run(['board', '-o', report]);
  assert.ok(readFileSync(report, 'utf8').includes('Inspect fixture'));
  assert.equal(statSync(report).mode & 0o777, 0o600);

  env.TABANE_CORE_SCRIPT = join(root, 'quota.mjs');
  writeFileSync(env.TABANE_CORE_SCRIPT, [
    "const now = Date.now();",
    "process.stdout.write(JSON.stringify({ windows: [{ source: 'agy', window: '7d', resetsAt: new Date(now + 86400000).toISOString(),",
    "  observedAt: new Date(now).toISOString(), level: 'ok', usedPercent: 10, elapsed: 0.8,",
    "  projectedPercent: 13, unusedPercent: 87, stale: false }], failures: [], warning: false }));",
  ].join('\n'));
  writeFileSync(join(bin, 'agy'), [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (!args.includes('--sandbox') || args[args.indexOf('--mode') + 1] !== 'plan') process.exit(1);",
    "process.stdout.write('worker fixture completed');",
  ].join('\n') + '\n', { mode: 0o700 });

  const launched = JSON.parse(run(['dispatch', '--max', '1', '--json'])).executed;
  assert.equal(launched[0]?.taskId, task.id);
  const { pardevRun, pardevTask, worktreePath } = launched[0];
  // The worktree is recorded by its real path; on macOS the temp dir under /var is a link to /private/var.
  assert.equal(worktreePath, realpathSync(join(env.PARDEV_HOME, pardevRun, pardevTask, 'worktree-checkout')));
  assert.notEqual(worktreePath, repo);
  for (let attempt = 0; attempt < 40; attempt++) {
    const statuses = JSON.parse(run(['sync', '--json']));
    if (statuses.some((status) => status.taskId === task.id && status.status === 'done')) break;
    await delay(100);
  }
  const tasks = JSON.parse(run(['task', 'list', '--json']));
  assert.equal(tasks.find((item) => item.id === task.id)?.status, 'done');
  assert.equal(git(['status', '--porcelain']).trim(), '');
  await smokeIntegration();
  process.stdout.write('Packaged tabane-work: board, dispatch, cross-review and local integration passed.\n');
} finally {
  rmSync(root, { recursive: true, force: true });
}
