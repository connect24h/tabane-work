import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCliCommand } from '../cli/main.ts';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import * as executables from './executable.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import * as limits from './limits.ts';
import { createSiteApiServer } from './site-api.ts';
import { createSiteClient } from './site-client.ts';
import { loadSiteRunConfig } from './site-config.ts';
import { runSite } from './site-runner.ts';

const SITE_ID = 'fixture-site';
const NOW = Date.parse('2026-12-11T04:00:00.000Z');

describe('site runner with the central API', () => {
  let dir: string;
  let repo: string;
  let remote: string;
  let configPath: string;
  let dbPath: string;
  let db: WorkDb;
  let server: Server;
  let now: Date;
  let token: string;
  let baseUrl: string;

  function git(path: string, ...args: string[]): string {
    return execFileSync('git', [...SAFE_GIT_ARGS, '-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }

  function makeRepository(): string {
    mkdirSync(repo);
    mkdirSync(remote);
    git(remote, 'init', '--bare', '--initial-branch=main');
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'remote', 'add', 'origin', remote);
    writeFileSync(join(repo, 'tracked'), 'base branch\n');
    git(repo, 'add', 'tracked');
    git(repo, 'commit', '-m', 'Base');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', 'origin', 'HEAD:refs/heads/tw/base/demo');
    git(repo, 'tag', '-a', 'fixture-tag', '-m', 'Local only');
    writeFileSync(join(repo, 'tracked'), 'local main\n');
    git(repo, 'commit', '-am', 'Local main');
    writeFileSync(join(repo, 'tracked'), 'uncommitted main\n');
    git(repo, 'config', 'push.followTags', 'true');
    git(repo, 'config', 'remote.origin.mirror', 'true');
    git(repo, 'config', 'remote.origin.push', 'HEAD:refs/heads/main');
    return base;
  }

  function createTask(): number {
    return db.createTask({
      projectId: 'demo', title: 'Fixture', description: 'Details', kind: 'implement',
      category: 'bugfix', risk: 'low', priority: 50, proposed: false, createdBy: 'user',
    }, now).id;
  }

  function writeConfig(overrides: object = {}): void {
    writeFileSync(configPath, JSON.stringify({
      baseUrl, siteId: SITE_ID, worker: 'codex',
      projects: { demo: { repoPath: 'project', testCommand: ['fixture-test', '--flag'] } },
      ...overrides,
    }));
  }

  function loadConfig() {
    return loadSiteRunConfig(configPath, { TABANE_WORK_SITE_TOKEN: token });
  }

  function audit() {
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return raw.prepare('SELECT action, detail FROM site_audit ORDER BY rowid').all();
    } finally {
      raw.close();
    }
  }

  function interceptFetch(intercept: (path: string, init?: RequestInit) => Response | undefined) {
    const fetch = globalThis.fetch;
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      intercept(new URL(String(input)).pathname, init) ?? await fetch(input, init));
  }

  function editTracked({ cwd }: { cwd: string }): Promise<void> {
    writeFileSync(join(cwd, 'tracked'), 'edit\n');
    return Promise.resolve();
  }

  function recordRetryWait(waits: number[]) {
    return async (ms: number, signal: AbortSignal) => {
      if (ms === 1) await once(signal, 'abort');
      else waits.push(ms);
    };
  }

  function heartbeatTicks() {
    const events = new EventEmitter();
    const wait = async (_ms: number, signal: AbortSignal) => {
      const tick = once(events, 'tick', { signal });
      events.emit('waiting');
      await tick;
    };
    return {
      wait,
      async advance(until: 'waiting' | Promise<unknown>) {
        const next = until === 'waiting' ? once(events, 'waiting') : until;
        events.emit('tick');
        await next;
      },
    };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'site-run-fixture-'));
    repo = join(dir, 'project');
    remote = join(dir, 'remote');
    configPath = join(dir, 'site.json');
    dbPath = join(dir, 'work.db');
    now = new Date(NOW);
    db = new WorkDb(dbPath);
    db.upsertProject({
      id: 'demo', repoPath: repo, defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    }, now);
    token = db.sites.add({ id: SITE_ID, os: 'linux', workers: ['codex', 'claude'], projects: ['demo'] }, now);
    vi.spyOn(limits, 'measureFreeDisk').mockImplementation((path) => ({ path, freeBytes: 30 * 1024 ** 3 }));
    server = createSiteApiServer({ openDb: () => new WorkDb(dbPath), now: () => now });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeConfig();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('checks in and exits after an empty --once claim', async () => {
    vi.stubEnv('TABANE_WORK_SITE_TOKEN', token);
    vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'unused-local-config.json'));
    const write = vi.fn();
    const rt = { stdout: { write }, stderr: { write }, dbPath: join(dir, 'missing', 'unused.db') };
    expect(await runCliCommand(['site', 'run', '--once', '--config', configPath], rt)).toBe(0);
    expect(db.sites.get(SITE_ID)).toMatchObject({ lastSeenAt: now.toISOString(), freeDiskGb: 30 });
    expect(limits.measureFreeDisk).toHaveBeenCalledWith(tmpdir());
    expect(audit().map((row) => row.action)).toEqual(['claim_empty']);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { status: 503, expectedWaits: [30_000, 60_000] },
    { status: 429, expectedWaits: [30_000] },
    { status: 408, expectedWaits: [30_000] },
  ])('backs off after claim HTTP $status, then accepts and completes a task', async ({ status, expectedWaits }) => {
    makeRepository();
    createTask();
    const stop = new AbortController();
    const waits: number[] = [];
    const log = vi.fn((line: string) => { if (line.includes('work branch was pushed')) stop.abort(); });
    let claims = 0;
    interceptFetch((path) => {
      if (path === '/v1/claim' && ++claims <= expectedWaits.length) return new Response(token, { status });
    });
    expect(await runSite(loadConfig(), {
      signal: stop.signal, worker: editTracked, tests: async () => {},
      wait: recordRetryWait(waits), heartbeatIntervalMs: 1, log,
    })).toBe(0);
    expect(claims).toBe(expectedWaits.length + 1);
    expect(waits).toEqual(expectedWaits);
    expect(db.siteAttempts.list()[0]?.result?.status).toBe('succeeded');
    expect(log).toHaveBeenCalledTimes(expectedWaits.length + 1);
    expect(log.mock.calls[0]?.[0]).toContain(String(status));
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it.each([503, 429, 408])('exits with code 1 after one claim %i under --once', async (status) => {
    const fetch = interceptFetch((path) => {
      if (path === '/v1/claim') return new Response(token, { status });
    });
    const wait = vi.fn(async () => {});
    const log = vi.fn();

    expect(await runSite(loadConfig(), { once: true, wait, log })).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(wait).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it('completes the original attempt when its first claim response is lost', async () => {
    makeRepository();
    const taskId = createTask();
    const stop = new AbortController();
    const fetch = globalThis.fetch;
    let originalId: string | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      if (new URL(String(input)).pathname === '/v1/claim' && originalId === undefined) {
        await response.arrayBuffer();
        originalId = db.siteAttempts.list()[0]?.id;
        throw new Error('Fixture lost claim response');
      }
      return response;
    });
    const worker = vi.fn(editTracked);
    const waits: number[] = [];

    expect(await runSite(loadConfig(), {
      signal: stop.signal, worker, tests: async () => {}, wait: recordRetryWait(waits), heartbeatIntervalMs: 1,
      log: (line) => { if (line.includes('work branch was pushed')) stop.abort(); },
    })).toBe(0);
    expect(originalId).toBeTypeOf('string');
    expect(waits).toEqual([30_000]);
    expect(worker).toHaveBeenCalledOnce();
    expect(db.siteAttempts.list()).toMatchObject([{ id: originalId, taskId, generation: 1, status: 'reported' }]);
    expect(audit().map(({ action }) => action)).toContain('claim_resume');
  });

  it('caps the retry wait at five minutes when waiting heartbeats keep throwing', async () => {
    const stop = new AbortController();
    const fetch = interceptFetch(() => { throw new Error(token); });
    const waits: number[] = [];
    const wait = async (ms: number) => {
      waits.push(ms);
      if (waits.length === 6) stop.abort();
    };
    const log = vi.fn();

    expect(await runSite(loadConfig(), { signal: stop.signal, wait, log })).toBe(0);
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(
      Array.from({ length: 6 }, () => '/v1/heartbeat'));
    expect(log).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it('works from the fetched base and reports the pushed commit with the current generation', async () => {
    const base = makeRepository();
    const taskId = createTask();
    const client = createSiteClient(loadConfig());
    await client.heartbeat(new AbortController().signal);
    const response = await fetch(`${baseUrl}/v1/claim`, {
      method: 'POST', body: '{}',
      headers: { authorization: `Bearer ${token}`, 'x-tabane-site': SITE_ID, 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    db.siteAttempts.release(db.siteAttempts.list()[0]!.id, now);
    const worker = vi.fn(async ({ cwd }: { cwd: string }) => {
      expect(readFileSync(join(cwd, 'tracked'), 'utf8')).toBe('base branch\n');
      writeFileSync(join(cwd, 'tracked'), 'worker edit\n');
    });
    const tests = vi.fn(async ({ cwd, testCommand }: { cwd: string; testCommand: readonly string[] }) => {
      expect(testCommand).toEqual(['fixture-test', '--flag']);
      expect(readFileSync(join(cwd, 'tracked'), 'utf8')).toBe('worker edit\n');
    });

    expect(await runSite(loadConfig(), { once: true, worker, tests })).toBe(0);
    expect(worker).toHaveBeenCalledOnce();
    expect(tests).toHaveBeenCalledOnce();
    const attempt = db.siteAttempts.list()[1]!;
    const branch = `tw/${SITE_ID}/${taskId}-${attempt.id}`;
    const commit = git(remote, 'rev-parse', `refs/heads/${branch}`);
    expect(git(remote, 'rev-parse', `${commit}^`)).toBe(base);
    expect(git(remote, 'show', `${commit}:tracked`)).toBe('worker edit');
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe(
      [`refs/heads/${branch}`, 'refs/heads/tw/base/demo'].sort().join('\n'));
    expect(readFileSync(join(repo, 'tracked'), 'utf8')).toBe('uncommitted main\n');
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(attempt).toMatchObject({ generation: 2, status: 'reported', result: { status: 'succeeded', branch, commit } });
    expect(audit().filter((row) => row.action === 'progress' || row.action === 'result').map((row) =>
      JSON.parse(String(row.detail)))).toEqual([
      { attemptId: attempt.id, generation: 2, note: 'Tests passed. Preparing to push.' },
      { attemptId: attempt.id, generation: 2 },
    ]);
  });

  async function prepareRework() {
    const base = makeRepository();
    db.setProjectSiteOnly('demo', true, now);
    const id = createTask();
    const worker = async ({ cwd }: { cwd: string }) => writeFileSync(join(cwd, 'added'), 'first\n');
    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    const first = db.siteResults.pending()[0]!;
    db.siteResults.apply(first, {
      outcome: 'review', resultSummary: 'First change', verificationSummary: 'Passed', worktreePath: null, baseCommit: base,
    }, now);
    db.markReviewRunning(id, { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' }, now);
    db.proposeTaskRework(id, { reviewNotes: 'Extend the new file' }, now);
    db.approveTask(id, now);
    return { base, first };
  }

  it('restores the reviewed change on its original base even after the published base advances', async () => {
    const { base } = await prepareRework();
    git(repo, '-c', 'remote.origin.mirror=false', 'push', 'origin', 'HEAD:refs/heads/tw/base/demo');
    const worker = vi.fn(async ({ cwd }: { cwd: string }) => {
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
      expect(readFileSync(join(cwd, 'added'), 'utf8')).toBe('first\n');
      writeFileSync(join(cwd, 'added'), 'first\nsecond\n');
    });
    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    expect(worker).toHaveBeenCalledOnce();
    const { commit } = db.siteResults.pending()[0]!.result;
    expect(git(remote, 'rev-list', '--parents', '-n', '1', commit)).toBe(`${commit} ${base}`);
    expect(git(remote, 'show', `${commit}:added`)).toBe('first\nsecond');
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('stops before running the worker if the reviewed branch has moved', async () => {
    const { first, base } = await prepareRework();
    git(remote, 'update-ref', `refs/heads/${first.result.branch}`, base);
    const worker = vi.fn(editTracked);
    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(1);
    expect(worker).not.toHaveBeenCalled();
    expect(db.siteResults.pending()[0]!.result).toMatchObject({ status: 'failed', branch: '', commit: '' });
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('reports a test failure without pushing or disclosing command errors', async () => {
    makeRepository();
    createTask();
    const worker = async ({ cwd }: { cwd: string }) => writeFileSync(join(cwd, 'tracked'), 'edit\n');
    const tests = async () => { throw new Error(token); };

    expect(await runSite(loadConfig(), { once: true, worker, tests })).toBe(1);
    expect(db.siteAttempts.list()[0]).toMatchObject({
      status: 'reported', result: { status: 'failed', branch: '', commit: '', summary: 'Site tests failed.' },
    });
    expect(JSON.stringify(db.siteAttempts.list())).not.toContain(token);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/tw/base/demo');
  });

  it.each([
    { worker: 'codex', reviewNotes: '', name: 'launches Codex with restricted flags and no site token' },
    { worker: 'claude', reviewNotes: '', name: 'launches Claude with restricted flags and no site token' },
    { worker: 'codex', reviewNotes: 'Fix the boundary', name: 'passes review notes to the site-only rework worker' },
  ] as const)('$name', async ({ worker, reviewNotes }) => {
    makeRepository();
    const taskId = createTask();
    if (reviewNotes) {
      db.setProjectSiteOnly('demo', true, now);
      const raw = new DatabaseSync(dbPath);
      try {
        raw.prepare('UPDATE tasks SET review_notes = ?, review_rounds = ? WHERE id = ?').run(reviewNotes, 1, taskId);
      } finally {
        raw.close();
      }
    }
    vi.stubEnv('TABANE_WORK_SITE_TOKEN', token);
    const expected = worker === 'codex'
      ? ['--sandbox', 'workspace-write', '--ignore-rules', 'approval_policy="never"']
      : ['--restricted', '--strict-mcp-config', '--permission-mode', 'acceptEdits'];
    const fixture = join(dir, 'fixture-worker');
    writeFileSync(fixture, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      `const expected = ${JSON.stringify(expected)};`,
      "if (process.env.TABANE_WORK_SITE_TOKEN || !expected.every((arg) => process.argv.includes(arg))) process.exit(1);",
      "const prompt = fs.readFileSync(0, 'utf8');",
      `if (!prompt.includes('Details') || !prompt.includes(${JSON.stringify(reviewNotes)})) process.exit(2);`,
      "fs.writeFileSync('tracked', 'fixture worker edit');",
    ].join('\n'), { mode: 0o700 });
    const testScript = [
      "const fs = require('node:fs');",
      "if (process.env.TABANE_WORK_SITE_TOKEN || fs.readFileSync('tracked', 'utf8') !== 'fixture worker edit') process.exit(1);",
    ].join('\n');
    writeConfig({ worker, projects: { demo: { repoPath: 'project', testCommand: [process.execPath, '-e', testScript] } } });
    const resolveExecutable = executables.resolveExecutable;
    const executable = vi.spyOn(executables, 'resolveExecutable')
      .mockImplementation((name) => name === 'codex' || name === 'claude' ? fixture : resolveExecutable(name));

    try {
      expect(await runSite(loadConfig(), { once: true })).toBe(0);
      expect(db.siteAttempts.list()[0]?.result?.status).toBe('succeeded');
      expect(db.getTask(db.siteAttempts.list()[0]!.taskId)?.assignedWorker).toBe(worker);
    } finally {
      executable.mockRestore();
    }
  });

  it('renews the lease by heartbeat while the worker is still running', async () => {
    makeRepository();
    createTask();
    const ticks = heartbeatTicks();
    const senders: unknown[] = [];
    interceptFetch((path, init) => {
      if (path === '/v1/heartbeat') senders.push(JSON.parse(String(init?.body)).worker);
      return undefined;
    });
    const worker = async ({ cwd }: { cwd: string }) => {
      now = new Date(NOW + 4 * 60_000);
      await ticks.advance('waiting');
      expect(db.siteAttempts.list()[0]?.expiresAt).toBe(new Date(NOW + 14 * 60_000).toISOString());
      now = new Date(NOW + 11 * 60_000);
      writeFileSync(join(cwd, 'tracked'), 'edit after initial expiry\n');
    };

    expect(await runSite(loadConfig(), {
      once: true, worker, tests: async () => {}, wait: ticks.wait,
    })).toBe(0);
    expect(db.siteAttempts.list()[0]?.result?.status).toBe('succeeded');
    // One heartbeat comes from the poll before the claim and one from the running attempt.
    expect(senders).toEqual(['codex', 'codex']);
  });

  it('leaves another worker’s lease unchanged when polling the same site', async () => {
    createTask();
    const signal = new AbortController().signal;
    const codex = createSiteClient(loadConfig());
    await codex.heartbeat(signal);
    const claim = await codex.claim(signal);
    now = new Date(NOW + 5 * 60_000);
    writeConfig({ worker: 'claude' });
    const worker = vi.fn();

    expect(await runSite(loadConfig(), { once: true, worker })).toBe(0);

    expect(worker).not.toHaveBeenCalled();
    expect(db.sites.get(SITE_ID)?.lastSeenAt).toBe(now.toISOString());
    expect(db.siteAttempts.list()).toMatchObject([
      { id: claim?.attempt.id, status: 'running', expiresAt: new Date(NOW + 10 * 60_000).toISOString() },
    ]);
  });

  it('interrupts the worker and stops before pushing when a heartbeat is rejected', async () => {
    makeRepository();
    createTask();
    const ticks = heartbeatTicks();
    const worker = async ({ signal }: { signal: AbortSignal }) => {
      db.sites.setStatus(SITE_ID, 'paused', now);
      await ticks.advance(once(signal, 'abort'));
    };
    const tests = vi.fn();

    await expect(runSite(loadConfig(), { once: true, worker, tests, wait: ticks.wait })).rejects.toThrow(/401/);
    expect(tests).not.toHaveBeenCalled();
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/tw/base/demo');
  });

  it.each([503, 429])('completes the attempt after one running heartbeat returns %i', async (status) => {
    makeRepository();
    createTask();
    let heartbeats = 0;
    interceptFetch((path) => {
      if (path === '/v1/heartbeat' && ++heartbeats === 2) return new Response(token, { status });
    });
    const ticks = heartbeatTicks();
    let elapsed = 0;
    const worker = async ({ cwd, signal }: { cwd: string; signal: AbortSignal }) => {
      const next = once(signal, 'abort');
      elapsed = 30_000;
      await Promise.race([ticks.advance('waiting'), next]);
      if (!signal.aborted) await editTracked({ cwd });
    };

    expect(await runSite(loadConfig(), {
      once: true, worker, tests: async () => {}, wait: ticks.wait, nowMs: () => elapsed,
    })).toBe(0);
    expect(heartbeats).toBe(2);
    expect(db.siteAttempts.list()[0]?.result?.status).toBe('succeeded');
  });

  it.each([429, 408])('retries a result after HTTP %i and delivers it', async (status) => {
    makeRepository();
    createTask();
    let reports = 0;
    interceptFetch((path) => {
      if (path.endsWith('/result') && ++reports === 1) return new Response(null, { status });
    });
    const waits: number[] = [];

    expect(await runSite(loadConfig(), {
      once: true, worker: editTracked, tests: async () => {},
      heartbeatIntervalMs: 1, wait: recordRetryWait(waits),
    })).toBe(0);
    expect(reports).toBe(2);
    expect(waits).toEqual([30_000]);
    expect(db.siteAttempts.list()[0]?.result?.status).toBe('succeeded');
  });

  it('retries a result after a fetch exception and a 503 with the same attempt ID and generation', async () => {
    makeRepository();
    createTask();
    const client = createSiteClient(loadConfig());
    const signal = new AbortController().signal;
    await client.heartbeat(signal);
    const previous = await client.claim(signal);
    db.siteAttempts.release(previous!.attempt.id, now);
    const reports: { path: string; body: unknown }[] = [];
    interceptFetch((path, init) => {
      if (!path.endsWith('/result')) return;
      reports.push({ path, body: JSON.parse(String(init?.body)) });
      if (reports.length === 1) throw new Error(token);
      if (reports.length === 2) return new Response(token, { status: 503 });
    });
    const waits: number[] = [];
    const log = vi.fn();

    expect(await runSite(loadConfig(), {
      once: true, worker: editTracked, tests: async () => {},
      heartbeatIntervalMs: 1, wait: recordRetryWait(waits), log,
    })).toBe(0);
    const attempt = db.siteAttempts.list()[1]!;
    expect(attempt).toMatchObject({ generation: 2, result: { status: 'succeeded' } });
    expect(reports).toEqual(Array.from({ length: 3 }, () => ({
      path: `/v1/attempts/${attempt.id}/result`, body: { ...attempt.result, generation: attempt.generation },
    })));
    expect(waits).toEqual([30_000, 60_000]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it('stops work and reports failure when the last heartbeat is older than the grace period', async () => {
    makeRepository();
    createTask();
    let heartbeats = 0;
    interceptFetch((path) => {
      if (path === '/v1/heartbeat' && ++heartbeats > 1) return new Response(null, { status: 503 });
    });
    const ticks = heartbeatTicks();
    let elapsed = 0;
    const tests = vi.fn();
    const worker = async ({ signal }: { signal: AbortSignal }) => {
      const aborted = once(signal, 'abort');
      elapsed = 30_000;
      await Promise.race([ticks.advance('waiting'), aborted]);
      elapsed = 50_001;
      await ticks.advance(aborted);
    };
    const log = vi.fn();

    expect(await runSite(loadConfig(), {
      once: true, worker, tests, wait: ticks.wait, nowMs: () => elapsed, heartbeatGraceMs: 50_000, log,
    })).toBe(1);
    expect(heartbeats).toBe(2);
    expect(tests).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('grace period expired'));
    expect(db.siteAttempts.list()[0]).toMatchObject({ status: 'reported', result: { status: 'failed' } });
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/tw/base/demo');
  });

  it.each([503, 429, 408])('retries the same progress report after HTTP %i before pushing', async (status) => {
    makeRepository();
    createTask();
    const reports: { path: string; body: unknown }[] = [];
    const refs: string[] = [];
    interceptFetch((path, init) => {
      if (!path.endsWith('/progress')) return;
      refs.push(git(remote, 'for-each-ref', '--format=%(refname)'));
      reports.push({ path, body: JSON.parse(String(init?.body)) });
      if (reports.length === 1) return new Response(null, { status });
    });
    const waits: number[] = [];

    expect(await runSite(loadConfig(), {
      once: true, worker: editTracked, tests: async () => {},
      heartbeatIntervalMs: 1, wait: recordRetryWait(waits),
    })).toBe(0);
    const attempt = db.siteAttempts.list()[0]!;
    expect(reports).toEqual(Array.from({ length: 2 }, () => ({
      path: `/v1/attempts/${attempt.id}/progress`,
      body: { generation: attempt.generation, note: 'Tests passed. Preparing to push.' },
    })));
    expect(refs).toEqual(['refs/heads/tw/base/demo', 'refs/heads/tw/base/demo']);
    expect(waits).toEqual([30_000]);
    expect(attempt.result?.status).toBe('succeeded');
  });

  async function stopAfterPush() {
    const base = makeRepository();
    const taskId = createTask();
    const stop = new AbortController();
    const spy = interceptFetch((path) => {
      if (!path.endsWith('/result')) return undefined;
      stop.abort();
      throw new Error('Fixture stopped before the result');
    });
    expect(await runSite(loadConfig(), { signal: stop.signal, worker: editTracked, tests: async () => {} })).toBe(0);
    spy.mockRestore();
    const attempt = db.siteAttempts.list()[0]!;
    const branch = `tw/${SITE_ID}/${taskId}-${attempt.id}`;
    const commit = git(remote, 'rev-parse', `refs/heads/${branch}`);
    expect(attempt).toMatchObject({ generation: 1, status: 'running', result: null });
    expect(git(repo, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/tabane-work')).toBe(
      `${commit} refs/tabane-work/site-tested/${SITE_ID}/${attempt.id}/1`);
    return { base, branch, commit, attemptId: attempt.id };
  }

  it('resends the tested result without rerunning the worker when it stopped right after the push', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    const worker = vi.fn(editTracked);
    const tests = vi.fn(async () => {});

    expect(await runSite(loadConfig(), { once: true, worker, tests })).toBe(0);
    expect(worker).not.toHaveBeenCalled();
    expect(tests).not.toHaveBeenCalled();
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attemptId, generation: 1, status: 'reported', result: { status: 'succeeded', branch, commit } },
    ]);
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(audit().map(({ action }) => action)).toContain('claim_resume');
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('retries an unavailable remote without reporting failure or repeating tested work', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    git(repo, 'remote', 'set-url', '--push', 'origin', join(dir, 'offline'));
    const worker = vi.fn(editTracked);
    const tests = vi.fn(async () => {});
    const waits: number[] = [];
    const wait = async (ms: number, signal: AbortSignal) => {
      if (ms === 1) {
        await once(signal, 'abort');
        return;
      }
      waits.push(ms);
      expect(db.siteAttempts.list()[0]).toMatchObject({ status: 'running', result: null });
      expect(git(repo, 'rev-parse', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/1`)).toBe(commit);
      git(repo, 'remote', 'set-url', '--push', 'origin', remote);
    };

    expect(await runSite(loadConfig(), { once: true, worker, tests, heartbeatIntervalMs: 1, wait })).toBe(0);
    expect(waits).toEqual([30_000]);
    expect(worker).not.toHaveBeenCalled();
    expect(tests).not.toHaveBeenCalled();
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attemptId, generation: 1, status: 'reported', result: { status: 'succeeded', branch, commit } },
    ]);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('keeps the tested commit when heartbeat grace expires during a remote retry', async () => {
    const { commit, attemptId } = await stopAfterPush();
    git(repo, 'remote', 'set-url', '--push', 'origin', join(dir, 'offline'));
    const ticks = heartbeatTicks();
    let elapsed = 0;
    const wait = async (ms: number, signal: AbortSignal) => {
      if (ms === 1000) return ticks.wait(ms, signal);
      elapsed = 1000;
      await ticks.advance(once(signal, 'abort'));
      signal.throwIfAborted();
    };

    expect(await runSite(loadConfig(), {
      once: true, wait, nowMs: () => elapsed, heartbeatGraceMs: 1000,
    })).toBe(1);
    expect(db.siteAttempts.list()[0]).toMatchObject({ id: attemptId, status: 'running', result: null });
    expect(git(repo, 'rev-parse', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/1`)).toBe(commit);
  });

  it('neither overwrites nor reports success when the pushed branch differs from the tested commit', async () => {
    const { base, branch, attemptId } = await stopAfterPush();
    git(remote, 'update-ref', `refs/heads/${branch}`, base);
    const worker = vi.fn(editTracked);

    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(1);
    expect(worker).not.toHaveBeenCalled();
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(base);
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attemptId, status: 'reported', result: { status: 'failed', branch: '', commit: '' } },
    ]);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('pushes the recorded commit without rerunning the worker when it never reached the remote', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    git(remote, 'update-ref', '-d', `refs/heads/${branch}`);
    const worker = vi.fn(async ({ cwd }: { cwd: string }) => writeFileSync(join(cwd, 'tracked'), 'second edit\n'));
    const tests = vi.fn(async () => {});

    expect(await runSite(loadConfig(), { once: true, worker, tests })).toBe(0);
    expect(worker).not.toHaveBeenCalled();
    expect(tests).not.toHaveBeenCalled();
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attemptId, status: 'reported', result: { status: 'succeeded', branch, commit } },
    ]);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  /**
   * Two runners hold the same attempt and generation. The second one tests, records and pushes its commit and
   * stops before the result, while the first is still in its tests and finishes them afterwards.
   */
  async function raceRunners(
    afterPush: (branch: string, base: string) => void, lateTests = async () => {},
    lateOptions: Parameters<typeof runSite>[1] = {},
  ) {
    const base = makeRepository();
    const taskId = createTask();
    const stop = new AbortController();
    const held = new EventEmitter();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let results = 0;
    const spy = interceptFetch((path) => {
      if (!path.endsWith('/result') || ++results > 1) return undefined;
      stop.abort();
      throw new Error('Fixture stopped before the result');
    });
    const lateWorker = vi.fn(async ({ cwd }: { cwd: string }) => writeFileSync(join(cwd, 'tracked'), 'late edit\n'));
    const late = runSite(loadConfig(), {
      ...lateOptions, once: true, worker: lateWorker,
      tests: async () => {
        held.emit('held');
        await gate;
        await lateTests();
      },
    });
    await once(held, 'held');
    expect(await runSite(loadConfig(), { signal: stop.signal, worker: editTracked, tests: async () => {} })).toBe(0);
    const attempt = db.siteAttempts.list()[0]!;
    const branch = `tw/${SITE_ID}/${taskId}-${attempt.id}`;
    const commit = git(remote, 'rev-parse', `refs/heads/${branch}`);
    expect(git(repo, 'rev-parse', `refs/tabane-work/site-tested/${SITE_ID}/${attempt.id}/1`)).toBe(commit);
    afterPush(branch, base);
    release();
    const code = await late;
    spy.mockRestore();
    expect(lateWorker).toHaveBeenCalledOnce();
    expect(db.siteAttempts.list()).toHaveLength(1);
    expect(audit().filter(({ action }) => action === 'claim_resume')).toHaveLength(1);
    return { code, base, branch, commit, attemptId: attempt.id, result: db.siteAttempts.list()[0]!.result };
  }

  function expectLeftForNextClaim(attemptId: string, commit: string): void {
    expect(db.siteAttempts.list()).toMatchObject([{ id: attemptId, status: 'running', result: null }]);
    expect(git(repo, 'rev-parse', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/1`)).toBe(commit);
  }

  const failingTests = async () => {
    throw new Error('Fixture tests failed');
  };

  it('leaves the attempt for the next claim when its tests fail and the pushed branch cannot be read', async () => {
    const { code, branch, commit, attemptId } = await raceRunners(() => {
      git(repo, 'remote', 'set-url', '--push', 'origin', join(dir, 'offline'));
    }, failingTests);

    expect(code).toBe(1);
    expectLeftForNextClaim(attemptId, commit);
    git(repo, 'remote', 'set-url', '--push', 'origin', remote);
    const worker = vi.fn(editTracked);
    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    expect(worker).not.toHaveBeenCalled();
    expect(db.siteAttempts.list()[0]?.result).toMatchObject({ status: 'succeeded', branch, commit });
  });

  it('leaves the attempt for the next claim when heartbeat grace expires after another runner recorded first', async () => {
    const ticks = heartbeatTicks();
    let elapsed = 0;
    const wait = async (ms: number, signal: AbortSignal) => {
      if (ms === 1000) return ticks.wait(ms, signal);
      elapsed = 1000;
      await ticks.advance(once(signal, 'abort'));
      signal.throwIfAborted();
    };
    const { code, commit, attemptId } = await raceRunners(() => {
      git(repo, 'remote', 'set-url', '--push', 'origin', join(dir, 'offline'));
    }, async () => {}, { wait, nowMs: () => elapsed, heartbeatGraceMs: 1000 });

    expect(code).toBe(1);
    expect(elapsed).toBe(1000);
    expectLeftForNextClaim(attemptId, commit);
  });

  it('leaves the attempt for the next claim when the push another runner recorded has not arrived yet', async () => {
    const { code, branch, commit, attemptId } = await raceRunners((pushed) => {
      git(remote, 'update-ref', '-d', `refs/heads/${pushed}`);
    }, failingTests);

    expect(code).toBe(1);
    expectLeftForNextClaim(attemptId, commit);
    git(remote, 'update-ref', `refs/heads/${branch}`, commit);
    const worker = vi.fn(editTracked);
    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    expect(worker).not.toHaveBeenCalled();
    expect(db.siteAttempts.list()[0]?.result).toMatchObject({ status: 'succeeded', branch, commit });
  });

  it('reports failure on the next claim when the deferred commit can never be pushed', async () => {
    const { commit, attemptId, base } = await raceRunners((pushed) => {
      git(remote, 'update-ref', '-d', `refs/heads/${pushed}`);
    }, failingTests);
    expectLeftForNextClaim(attemptId, commit);
    // A ref at the parent path makes the remote reject the work branch while it still lists as missing.
    git(remote, 'update-ref', `refs/heads/tw/${SITE_ID}`, base);

    expect(await runSite(loadConfig(), { once: true, worker: editTracked, tests: async () => {} })).toBe(1);
    expect(db.siteAttempts.list()).toMatchObject([{
      id: attemptId, status: 'reported', result: { status: 'failed', summary: 'Could not push the site work branch.' },
    }]);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('prepares a checkout while another run of the same attempt holds its own scratch ref', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    git(remote, 'update-ref', '-d', `refs/heads/${branch}`);
    const other = `refs/tabane-work/site-attempts/${attemptId}`;
    git(repo, 'update-ref', other, git(repo, 'rev-parse', 'main'));

    expect(await runSite(loadConfig(), { once: true, worker: editTracked, tests: async () => {} })).toBe(0);
    expect(db.siteAttempts.list()[0]?.result).toMatchObject({ status: 'succeeded', branch, commit });
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/tabane-work')).toBe(other);
  });

  it('reports the commit another runner of the same attempt pushed first instead of replacing its record', async () => {
    const { code, branch, commit, result } = await raceRunners(() => {});

    expect(code).toBe(0);
    expect(result).toMatchObject({ status: 'succeeded', branch, commit });
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(git(remote, 'show', `${commit}:tracked`)).toBe('edit');
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('reports the commit another runner pushed first when its own tests fail afterwards', async () => {
    const { code, branch, commit, result } = await raceRunners(() => {}, async () => {
      throw new Error('Fixture tests failed');
    });

    expect(code).toBe(0);
    expect(result).toMatchObject({ status: 'succeeded', branch, commit });
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
  });

  it('pushes the commit another runner recorded first when that runner stopped before its push', async () => {
    const { code, branch, commit, result } = await raceRunners((pushed) => {
      git(remote, 'update-ref', '-d', `refs/heads/${pushed}`);
    });

    expect(code).toBe(0);
    expect(result).toMatchObject({ status: 'succeeded', branch, commit });
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('neither pushes nor reports success when the branch differs from the commit another runner recorded', async () => {
    const { code, base, branch, result } = await raceRunners((pushed, tip) => {
      git(remote, 'update-ref', `refs/heads/${pushed}`, tip);
    });

    expect(code).toBe(1);
    expect(result).toMatchObject({ status: 'failed', branch: '', commit: '' });
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(base);
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('ignores a tested commit recorded for another generation of the attempt', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    git(repo, 'update-ref', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/2`, commit);
    git(repo, 'update-ref', '-d', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/1`);
    const worker = vi.fn(async ({ cwd }: { cwd: string }) => writeFileSync(join(cwd, 'tracked'), 'second edit\n'));

    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(1);
    expect(worker).toHaveBeenCalledOnce();
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(db.siteAttempts.list()[0]?.result).toMatchObject({ status: 'failed', commit: '' });
    expect(git(repo, 'for-each-ref', 'refs/tabane-work')).toBe('');
  });

  it('reports a failed attempt and keeps running when the tested commit cannot be looked up', async () => {
    const { branch, commit, attemptId } = await stopAfterPush();
    git(repo, 'remote', 'set-url', '--add', '--push', 'origin', remote);
    git(repo, 'remote', 'set-url', '--add', '--push', 'origin', join(dir, 'second'));
    expect(git(repo, 'remote', 'get-url', '--push', '--all', 'origin').split('\n')).toHaveLength(2);
    const worker = vi.fn(editTracked);
    const waits: number[] = [];

    expect(await runSite(loadConfig(), {
      once: true, worker, tests: async () => {}, heartbeatIntervalMs: 1, wait: recordRetryWait(waits),
    })).toBe(1);
    expect(waits).toEqual([]);
    expect(worker).not.toHaveBeenCalled();
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(commit);
    expect(db.siteAttempts.list()).toMatchObject([{
      id: attemptId, status: 'reported',
      result: { status: 'failed', commit: '', summary: 'Could not prepare the site checkout.' },
    }]);
  });

  it('reports a failed attempt when the project path is not a Git repository', async () => {
    createTask();
    mkdirSync(repo);
    const worker = vi.fn(editTracked);
    const log = vi.fn();

    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {}, log })).toBe(1);
    expect(worker).not.toHaveBeenCalled();
    expect(db.siteAttempts.list()[0]).toMatchObject({
      status: 'reported', result: { status: 'failed', summary: 'Could not prepare the site checkout.' },
    });
    expect(log).toHaveBeenCalledWith('Could not clean up a site checkout or temporary ref.');
  });

  it('removes tested commits of attempts that are not claimed again and keeps those of other sites', async () => {
    const { commit, attemptId } = await stopAfterPush();
    const other = 'refs/tabane-work/site-tested/other-site/00000000-0000-4000-8000-000000000000/1';
    git(repo, 'update-ref', other, commit);
    git(repo, 'update-ref', `refs/tabane-work/site-tested/${SITE_ID}/${attemptId}/7`, commit);
    db.siteAttempts.release(attemptId, now);
    const seen: string[] = [];
    const worker = async (job: { cwd: string }) => {
      seen.push(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/tabane-work/site-tested'));
      await editTracked(job);
    };

    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    expect(seen).toEqual([other]);
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attemptId, status: 'released' }, { generation: 2, status: 'reported', result: { status: 'succeeded' } },
    ]);
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/tabane-work')).toBe(other);
  });

  it('skips push and result on a progress conflict and polls for the next task', async () => {
    makeRepository();
    createTask();
    const tests = async () => db.siteAttempts.release(db.siteAttempts.list()[0]!.id, now);
    const stop = new AbortController();
    let claims = 0;
    const fetch = interceptFetch((path) => {
      if (path === '/v1/claim' && ++claims === 2) { stop.abort(); return new Response(null, { status: 204 }); }
    });
    const log = vi.fn();

    expect(await runSite(loadConfig(), { signal: stop.signal, worker: editTracked, tests, log })).toBe(0);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/tw/base/demo');
    expect(audit().map((row) => row.action)).toContain('progress_conflict');
    expect(claims).toBe(2);
    expect(fetch.mock.calls.filter(([input]) => String(input).endsWith('/progress'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([input]) => String(input).endsWith('/result'))).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('409'));
  });

  it('measures free disk and creates checkouts under the configured workDir', async () => {
    makeRepository();
    createTask();
    mkdirSync(join(dir, 'work'));
    writeConfig({ workDir: 'work' });
    const workDir = realpathSync(join(dir, 'work'));
    const worker = vi.fn(async ({ cwd }: { cwd: string }) => {
      expect(cwd.startsWith(`${workDir}/tabane-work-site-`)).toBe(true);
      writeFileSync(join(cwd, 'tracked'), 'worker edit\n');
    });

    expect(await runSite(loadConfig(), { once: true, worker, tests: async () => {} })).toBe(0);
    expect(worker).toHaveBeenCalledOnce();
    expect(limits.measureFreeDisk).toHaveBeenCalledWith(join(dir, 'work'));
    expect(limits.measureFreeDisk).not.toHaveBeenCalledWith(tmpdir());
  });

  it('rejects a workDir that is not an existing directory', () => {
    writeConfig({ workDir: 'missing-work' });
    expect(() => loadConfig()).toThrow(/workDir/);
    writeFileSync(join(dir, 'not-a-dir'), '');
    writeConfig({ workDir: 'not-a-dir' });
    expect(() => loadConfig()).toThrow(/workDir/);
  });

  it('rejects a loose token file and reads a mode 0600 token file', () => {
    const tokenPath = join(dir, 'access-token');
    writeFileSync(tokenPath, `${token}\n`, { mode: 0o640 });
    chmodSync(tokenPath, 0o640);
    writeConfig({ tokenFile: 'access-token' });

    expect(() => loadSiteRunConfig(configPath, {})).toThrow(/mode 0600/);
    chmodSync(tokenPath, 0o600);
    expect(loadSiteRunConfig(configPath, {}).token).toBe(token);
  });

  it('rejects malformed claims without including the response content in the exception', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ task: token })));
    try {
      const claim = createSiteClient(loadConfig()).claim(new AbortController().signal);
      await expect(claim).rejects.toThrow(/^Invalid site claim response\.$/);
    } finally {
      fetch.mockRestore();
    }
  });
});
