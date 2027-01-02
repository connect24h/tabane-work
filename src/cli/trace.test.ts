import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkDb } from '../store/work-db.ts';
import { runCli, runCliCommand } from './main.ts';

const now = new Date('2026-12-11T12:00:00Z');
let root: string;
let dbPath: string;
let binary: string;

function fake(body: string) {
  writeFileSync(binary, '#!/usr/bin/env node\n' + body, { mode: 0o700 });
}

function log(project: string, name = 'private.jsonl', mtime = now) {
  const dir = join(root, 'projects', project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, 'private');
  utimesSync(path, mtime, mtime);
  return path;
}

function session(day: string, role: string, name = 'private.jsonl') {
  const path = log('../sessions/2026/12/' + day, name);
  const cwd = '/tmp/pardev/tw-run/' + role + '/worktree-checkout-abc';
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { cwd } }) + '\nprivate');
  return path;
}

beforeEach(() => {
  root = mkdtempSync('/tmp/work-trace-');
  dbPath = join(root, 'work.db');
  binary = join(root, 'fake trace');
  vi.stubEnv('TABANE_WORK_CONFIG', join(root, 'config.json'));
  vi.stubEnv('PARDEV_HOME', join(root, 'pardev'));
  vi.stubEnv('TABANE_WORK_STRATUM_TRACE', binary);
  vi.stubEnv('TABANE_WORK_CLAUDE_PROJECTS_DIR', join(root, 'projects'));
  vi.stubEnv('TABANE_WORK_CODEX_SESSIONS_DIR', join(root, 'sessions'));
  new WorkDb(dbPath).close();
  const db = new DatabaseSync(dbPath);
  const date = now.toISOString();
  db.prepare('INSERT INTO projects (id, repo_path, autonomy_json, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run('demo', root, '{}', date, date);
  for (const id of [12, 123, 3]) {
    const at = id === 3 ? '2026-11-01T00:00:00.000Z' : date;
    db.prepare(`INSERT INTO tasks (id, project_id, title, description, kind, status, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, 'demo', 'Task ' + id, '', id === 123 ? 'audit' : 'implement', 'ready', 'cli', at, at);
  }
  db.close();
  fake(`
    const [flag, harness, ...files] = process.argv.slice(2);
    require('node:fs').appendFileSync(process.argv[1] + '.check', [flag, harness, files.length].join(' ') + '\\n');
    if (flag !== '--harness' || files.length > 50 || process.env.TABANE_WORK_DB || process.env.PARDEV_HOME) process.exit(1);
    const results = files.map((file, file_index) => file.endsWith('bad.jsonl') ? {file_index,error:'invalid_log'} : ({
      file_index,harness,schema_version:1, started_at:1000,duration_ms:200,events:{total:4},
      tool_calls:{total:2,tool_errors:{Bash:2,'/private':32}},tokens:{total:34},
      anomalies:{by_kind:{unverified_edit:1,exploration_stall:5,error_burst:3,unknown:4}},secret:file
    }));
    process.stdout.write(JSON.stringify({results:results.reverse()}));
  `);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  let out = '';
  let err = '';
  const rt = { dbPath, now: () => now, stdout: { write: (s: string) => { out += s; } },
    stderr: { write: (s: string) => { err += s; } } };
  const code = await runCliCommand(args, rt);
  return { code, out, err };
}

it('keeps both report formats byte-identical when disabled and explains the missing setting', async () => {
  vi.stubEnv('TABANE_WORK_STRATUM_TRACE', undefined);
  for (const args of [['report'], ['report', '--json']]) {
    let expected = '';
    runCli(args, { dbPath, now: () => now, stdout: { write: s => { expected += s; } }, stderr: { write: () => {} } });
    expect((await cli(...args)).out).toBe(expected);
    expect(expected).not.toContain('trace');
  }
  expect(await cli('trace', '12')).toMatchObject({ code: 1, err: expect.stringContaining('未設定') });
});

it('matches exact roles, skips links and subagents, and filters anomalies before JSON and text', async () => {
  const dir = '-tmp-pardev-tw-run-t12-worktree-checkout-abc';
  const path = log(dir);
  log(dir.replace('t12', 't123'));
  log(dir + '/subagents');
  log('-tmp-r12-2-worktree-checkout');
  symlinkSync(path, join(root, 'projects', dir, 'link.jsonl'));
  symlinkSync(join(root, 'projects', dir), join(root, 'projects', '-t12-worktree-checkout'));
  session('10', 't12');
  session('12', 'r12-1');
  session('13', 't12');
  session('11', 't123');
  const second = session('11', 'other');
  writeFileSync(second, '{}\n' + JSON.stringify({ type: 'session_meta', payload: { cwd: '/t12/worktree-checkout' } }));
  const { out } = await cli('trace', '12', '--json');
  expect(out).not.toMatch(/private|exploration_stall|unknown|checkout/);
  const data = JSON.parse(out);
  expect(readFileSync(binary + '.check', 'utf8')).toBe('--harness claude 2\n--harness codex 2\n');
  expect(data.runs).toHaveLength(4);
  expect(data.totals).toMatchObject({ events: 16, toolCalls: 8, toolErrors: 8, tokens: 136,
    anomalies: { error_burst: 12, unverified_edit: 2 } });
  const text = (await cli('trace', '12')).out;
  expect(text.match(/異常検知は codex では未対応/g)).toHaveLength(1);
  expect(text).toContain('レビュー 2');
  expect(text).not.toMatch(/レビュー .*unverified_edit|private|exploration_stall/);
  expect((await cli('trace', '123', '--json')).out).not.toContain('unverified_edit');
});

it('explains disabled tracing even before the first database is created', async () => {
  vi.stubEnv('TABANE_WORK_STRATUM_TRACE', undefined);
  dbPath = join(root, 'missing.db');
  expect(await cli('trace', '12')).toMatchObject({ code: 1, err: expect.stringContaining('未設定') });
});

it('skips oversized session headers, linked sessions and unrelated day folders', async () => {
  const path = session('11', 't12');
  const header = readFileSync(path, 'utf8').split('\n')[0]!;
  writeFileSync(path, header.padEnd(1024 * 1024) + 'x\n');
  symlinkSync(session('13', 't12'), join(root, 'sessions/2026/12/11/link.jsonl'));
  expect(JSON.parse((await cli('trace', '12', '--json')).out).runs).toEqual([]);
});

it('reports missing tasks and empty logs', async () => {
  await expect(cli('trace', '99')).rejects.toThrow('Task not found: 99');
  expect(await cli('trace', '12')).toMatchObject({ code: 0, out: expect.stringContaining('ログ') });
});

it('batches by harness, counts affected runs and ranks recent tasks by errors', async () => {
  log('-t12-worktree-checkout');
  log('-r12-1-worktree-checkout');
  log('-t123-worktree-checkout');
  log('-t3-worktree-checkout');
  session('11', 't12');
  const { out } = await cli('report', '--days', '90', '--json');
  expect(out).not.toMatch(/private|exploration_stall|unknown|checkout/);
  expect(JSON.parse(out).trace).toMatchObject({
    byHarness: { claude: { runs: 3, toolErrors: 6, tokens: 102 }, codex: { runs: 1, toolErrors: 2, tokens: 34 } },
    anomalyRuns: { error_burst: 4, unverified_edit: 2 },
    topTasks: [{ id: 12, title: 'Task 12', toolErrors: 6 }, { id: 123, title: 'Task 123', toolErrors: 2 }],
  });
  expect((await cli('report')).out).toContain('## Trace（直近7日）');
});

it('counts first-attempt and retried review logs once each under the original task and round', async () => {
  log('-tmp-r12-0-worktree-checkout-abc');
  log('-tmp-r12-0-retry1-worktree-checkout-abc');
  log('-tmp-r12-0-retry2-worktree-checkout-abc');
  session('11', 'r12-1');
  session('11', 'r12-1-retry1', 'first.jsonl');
  session('11', 'r12-1-retry2', 'second.jsonl');
  for (const bad of ['r12-0-retry0', 'r12-0-retry3', 'r12-0-retry', 'r12-0-retry12', 'r12-0-retry1x', 'r12-0-again1',
    'r12-retry1', 't12-retry1', 'r12-0-retry1-retry2', 'r123-0-retry1', 'r99-0-retry1']) {
    log('-tmp-' + bad + '-worktree-checkout-abc');
    session('12', bad, bad + '.jsonl');
  }
  const data = JSON.parse((await cli('trace', '12', '--json')).out);
  expect(readFileSync(binary + '.check', 'utf8')).toBe('--harness claude 3\n--harness codex 3\n');
  expect(data.runs).toHaveLength(6);
  expect(data.totals).toMatchObject({ runs: 6, events: 24, toolCalls: 12, toolErrors: 12, tokens: 204 });
  const text = (await cli('trace', '12')).out;
  expect(text.match(/レビュー 0/g)).toHaveLength(3);
  expect(text.match(/レビュー 1/g)).toHaveLength(3);
  const report = JSON.parse((await cli('report', '--json')).out).trace;
  expect(report).toMatchObject({
    byHarness: { claude: { runs: 4, toolErrors: 8, tokens: 136 }, codex: { runs: 4, toolErrors: 8, tokens: 136 } },
    topTasks: [{ id: 12, toolErrors: 12 }, { id: 123, toolErrors: 4 }],
  });
});

it('excludes unrelated Claude logs from task and weekly totals while keeping reviews and retries', async () => {
  const old = new Date('2026-12-09T12:00:00Z');
  for (const role of ['t12', 'r12-1', 'r12-1-retry1']) {
    const dir = '-' + role + '-worktree-checkout';
    log(dir, 'old.jsonl', old);
    log(dir);
  }
  log('-t12-worktree-checkout', 'future.jsonl', new Date('2026-12-12T12:00:01Z'));
  const data = JSON.parse((await cli('trace', '12', '--json')).out);
  expect(data.runs).toHaveLength(3);
  expect(data.totals).toMatchObject({ tokens: 102, toolErrors: 6, anomalies: { unverified_edit: 1 } });
  const report = JSON.parse((await cli('report', '--json')).out).trace;
  expect(report.byHarness.claude).toMatchObject({ runs: 3, tokens: 102, toolErrors: 6 });
  expect(report.anomalyRuns).toMatchObject({ error_burst: 3, unverified_edit: 1 });
});

it('includes both Claude mtime boundaries and uses the task finish time for the upper bound', async () => {
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE tasks SET created_at = ?, finished_at = ? WHERE id = ?')
    .run('2026-12-08T12:00:00Z', '2026-12-09T12:00:00Z', 12);
  db.close();
  const dir = '-t12-worktree-checkout';
  log(dir, 'start.jsonl', new Date('2026-12-07T12:00:00Z'));
  log(dir, 'end.jsonl', new Date('2026-12-10T12:00:00Z'));
  log(dir, 'late.jsonl');
  expect(JSON.parse((await cli('trace', '12', '--json')).out).runs).toHaveLength(2);
});

it('keeps Claude logs when the creation time cannot be parsed', async () => {
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run('invalid', 12);
  db.close();
  log('-t12-worktree-checkout', 'later.jsonl', new Date('2026-12-13T12:00:00Z'));
  expect(JSON.parse((await cli('trace', '12', '--json')).out).runs).toHaveLength(1);
});

it('keeps the newest 50 across harnesses and warns about partial failures', async () => {
  const dir = '-t12-worktree-checkout';
  log(dir, 'bad.jsonl', new Date('2026-12-11T11:00:00Z'));
  for (let i = 0; i < 50; i++) log(dir, i + '.jsonl');
  const result = await cli('trace', '12', '--json');
  expect(JSON.parse(result.out)).toMatchObject({ truncated: true, totals: { runs: 50 } });
  expect(result.err).toBe('');
  log('-t123-worktree-checkout', 'bad.jsonl');
  log('-t123-worktree-checkout');
  expect(await cli('trace', '123')).toMatchObject({ code: 0, err: expect.stringContaining('警告'), out: expect.stringContaining('34') });
});

it('splits weekly batches at 50 and does not count a task twice', async () => {
  log('-t12-worktree-checkout', 'old.jsonl', new Date('2026-12-09T12:00:00Z'));
  for (let i = 0; i < 50; i++) log('-t12-worktree-checkout', i + '.jsonl');
  log('-t123-worktree-checkout');
  const { out } = await cli('report', '--json');
  expect(JSON.parse(out).trace).toMatchObject({ truncated: [], byHarness: { claude: { runs: 51 } } });
  expect(readFileSync(binary + '.check', 'utf8')).toBe('--harness claude 50\n--harness claude 1\n');
});

it('kills a hanging child at the remaining weekly deadline and preserves the report', async () => {
  log('-t12-worktree-checkout');
  fake("process.stderr.write('private'); setInterval(() => {}, 1000)");
  const clock = performance.now.bind(performance);
  const start = clock();
  vi.spyOn(performance, 'now').mockImplementationOnce(() => start).mockImplementation(() => clock() + 29_700);
  const { code, out, err } = await cli('report');
  expect(code).toBe(0);
  expect(out).toContain('30秒');
  expect(out + err).not.toContain('private');
});

it.each(['process.stdout.write("private")', 'process.exit(2)', 'process.exit(1)',
  'process.stdout.write(JSON.stringify({results:[{file_index:0,schema_version:2}]}))',
])('warns without leaking output on %s', async body => {
  log('-t12-worktree-checkout');
  fake(body);
  const result = await cli('trace', '12');
  expect(result.code).toBe(0);
  expect(result.err.trim().split('\n')).toHaveLength(1);
  expect(result.err).toContain('警告');
  expect(result.err + result.out).not.toContain('private');
});
