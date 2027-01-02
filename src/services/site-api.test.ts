import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_AUTONOMY, type QuietHours } from '../domain/autonomy.ts';
import { evaluateBudget, type BudgetSummary, type TabaneStatusOutput, type TabaneWindow } from '../domain/budget.ts';
import { SITE_AUDIT_RETENTION_MS } from '../store/site-attempts.ts';
import { WorkDb, type CreateTaskInput } from '../store/work-db.ts';
import { expireStaleLaunches, planDispatch, syncRunningTasks } from './dispatcher.ts';
import { createSiteApiServer } from './site-api.ts';

const NOW = new Date('2026-12-11T04:00:00.000Z');
const leaseEnd = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const claimSchema = z.object({
  task: z.strictObject({
    id: z.number(), projectId: z.string(), title: z.string(), description: z.string(),
    kind: z.string(), category: z.string(), risk: z.string(), assignedWorker: z.string(),
    reviewNotes: z.string().optional(),
    reviewedWork: z.strictObject({ siteId: z.string(), attemptId: z.string(), commit: z.string() }).optional(),
  }),
  attempt: z.strictObject({ id: z.string(), generation: z.number(), expiresAt: z.string() }),
});
const result = { status: 'succeeded', branch: 'topic/demo', commit: 'a'.repeat(40), summary: 'Finished' };
function window(overrides: Partial<TabaneWindow> = {}): TabaneWindow {
  return {
    source: 'codex', window: '7d', usedPercent: 10, unusedPercent: 90, projectedPercent: 20,
    elapsed: 0.5, level: 'ok', stale: false, observedAt: NOW.toISOString(), resetsAt: leaseEnd(60).toISOString(),
    accountLabel: 'primary', ...overrides,
  };
}

const budget: BudgetSummary = evaluateBudget({ windows: [window()], failures: [], warning: false }, NOW);

type Identity = { id: string; token: string };

function meetAtClaim(barrier: Int32Array): void {
  // Both server threads stop just before the state-changing operation, with independent DB connections open.
  if (Atomics.add(barrier, 0, 1) === 0) {
    if (Atomics.wait(barrier, 0, 1, 4_000) === 'timed-out') throw new Error('Claim barrier timed out');
  } else {
    Atomics.notify(barrier, 0);
  }
}

describe('site API over HTTP', () => {
  let dir: string;
  let path: string;
  let db: WorkDb;
  let server: Server;
  let now: Date;
  let a: Identity;
  let b: Identity;
  let clock: () => Date;
  let windows: TabaneWindow[];
  let minimum: number;
  let reviewLimit: number | undefined;

  function project(id: string, options: { enabled?: boolean; concurrency?: number; quietHours?: QuietHours } = {}): void {
    db.upsertProject({
      id, repoPath: join(dir, id), defaultBranch: 'main', priority: 50, concurrency: options.concurrency ?? 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: options.quietHours ?? null,
      autonomy: DEFAULT_AUTONOMY, enabled: options.enabled ?? true, sourceManifest: null,
    }, NOW);
  }

  function setTask(id: number, column: 'status' | 'review_rounds', value: string | number): void {
    const raw = new DatabaseSync(path);
    try {
      raw.prepare(`UPDATE tasks SET ${column} = ? WHERE id = ?`).run(value, id);
    } finally {
      raw.close();
    }
  }

  /** Titles are unique by default because a site never claims a duplicate of an active implementation. */
  function task(priority = 50, projectId = 'demo', overrides: Partial<CreateTaskInput> = {}) {
    return db.createTask({
      projectId, title: `Fixture ${db.listTasks().length + 1}`, description: 'Details', kind: 'implement', category: 'bugfix',
      risk: 'low', priority, proposed: false, createdBy: 'user', ...overrides,
    }, NOW);
  }

  function site(id: string, projects = ['demo'], overrides: object = {}): Identity {
    return { id, token: db.sites.add({ id, os: 'linux', workers: ['codex', 'claude'], projects, ...overrides }, NOW) };
  }

  function request(route: string, auth = a, args: RequestInit = {}): Promise<Response> {
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`, {
      method: 'POST', body: JSON.stringify({}), ...args,
      headers: { authorization: `Bearer ${auth.token}`, 'x-tabane-site': auth.id,
        'content-type': 'application/json', ...args.headers },
    });
  }

  function post(route: string, body: object, auth = a): Promise<Response> {
    return request(route, auth, { body: JSON.stringify(body) });
  }

  async function heartbeat(auth = a, body: { freeDiskGb?: number | null } = { freeDiskGb: 30 }): Promise<void> {
    expect((await post('/v1/heartbeat', body, auth)).status).toBe(204);
  }

  async function claim(auth = a, body = {}): Promise<z.infer<typeof claimSchema>> {
    const response = await post('/v1/claim', body, auth);
    expect(response.status).toBe(200);
    return claimSchema.parse(await response.json());
  }

  function audit(): readonly Record<string, unknown>[] {
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      return raw.prepare('SELECT ts, site_id, action, detail FROM site_audit ORDER BY rowid').all();
    } finally {
      raw.close();
    }
  }

  async function concurrentClaims(barrier: Int32Array): Promise<number[]> {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const meetAtClaim = ${meetAtClaim.toString()};
      Promise.all([import(workerData.api), import(workerData.store)]).then(([api, store]) => {
        let reads = 0;
        const server = api.createSiteApiServer({
          openDb: () => new store.WorkDb(workerData.path),
          readStatus: () => ({ windows: [], failures: [], warning: false }),
          now: () => {
            if (++reads === 2) meetAtClaim(workerData.barrier);
            return new Date(workerData.now);
          }
        });
        server.listen(0, '127.0.0.1', () => {
          parentPort.once('message', async (auth) => {
            try {
              const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/claim', {
                method: 'POST', body: '{}', headers: {
                  'x-tabane-site': auth.id, authorization: 'Bearer ' + auth.token, 'content-type': 'application/json',
                },
              });
              await response.arrayBuffer();
              parentPort.postMessage(response.status);
            } catch (error) {
              process.nextTick(() => { throw error; });
            }
          });
          parentPort.postMessage('ready');
        });
      }).catch((error) => { throw error; });
    `, {
      eval: true, execArgv: ['--experimental-strip-types'],
      workerData: {
        path, barrier, now: NOW.toISOString(), api: new URL('./site-api.ts', import.meta.url).href,
        store: new URL('../store/work-db.ts', import.meta.url).href,
      },
    });
    try {
      await once(worker, 'message');
      const second = once(worker, 'message');
      worker.postMessage(b);
      const [reply, statuses] = await Promise.all([post('/v1/claim', {}), second]);
      await reply.arrayBuffer();
      return [reply.status, z.number().parse(statuses[0])];
    } finally {
      await worker.terminate();
    }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-site-api-'));
    path = join(dir, 'work.db');
    db = new WorkDb(path);
    now = NOW;
    clock = () => now;
    project('demo');
    a = site('site-a');
    b = site('site-b');
    windows = [window()];
    minimum = 15;
    reviewLimit = undefined;
    server = createSiteApiServer({
      openDb: () => new WorkDb(path), now: () => clock(),
      readStatus: (): TabaneStatusOutput => ({ windows, failures: [], warning: false }),
      get minFreeDiskGB() { return minimum; },
      get maxReviewWaitingPerProject() { return reviewLimit; },
      timeZone: 'Asia/Tokyo',
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await heartbeat(a);
    await heartbeat(b);
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a task with mandatory local checks off remote sites', async () => {
    db.updateProject('demo', { testCommand: 'true' });
    const guarded = task(50, 'demo', { requiredCheck: 'test' });
    const other = task();
    expect((await claim()).task.id).toBe(other.id);
    expect(db.getTask(guarded.id)?.status).toBe('ready');
  });

  it('(1) gives one task to only one of two sites claiming concurrently on separate SQLite connections', async () => {
    const candidate = task();
    const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    let reads = 0;
    clock = () => {
      if (++reads === 2) meetAtClaim(barrier);
      return NOW;
    };

    const statuses = await concurrentClaims(barrier);

    expect(statuses.sort()).toEqual([200, 204]);
    expect(Atomics.load(barrier, 0)).toBe(2);
    expect(db.siteAttempts.list()).toMatchObject([{ taskId: candidate.id, generation: 1, status: 'running' }]);
    expect(db.getTask(candidate.id)).toMatchObject({ status: 'running', assignedWorker: 'codex', orchestrator: /^site:site-[ab]$/ });
  });

  it('(2) keeps an expired task out of both site claims and VPS dispatch', async () => {
    const candidate = task();
    expect((await claim()).task.id).toBe(candidate.id);
    const other = task(50, 'demo', { title: 'Independent fixture' });
    expect(planDispatch(db, budget).assignments).toHaveLength(0);
    now = leaseEnd(11);

    expireStaleLaunches(db, { now, pardevHome: dir });
    const next = planDispatch(db, budget, { now });
    expect(next.assignments.map(({ task: planned }) => planned.id)).toEqual([other.id]);
    expect(db.siteAttempts.list()).toMatchObject([{ taskId: candidate.id, status: 'expired' }]);
    await heartbeat(b);
    const nextClaim = await claim(b);
    expect(nextClaim.task.id).toBe(other.id);
    expect(await claim(b)).toEqual(nextClaim);
    expect(db.getTask(candidate.id)?.status).toBe('running');
  });

  it('(3) audits stale generations and expired reports, returns 409, and preserves attempts and tasks', async () => {
    const candidate = task();
    const first = (await claim()).attempt;
    now = leaseEnd(11);
    await post('/v1/heartbeat', {});
    const expired = db.siteAttempts.list();
    const running = db.getTask(candidate.id);
    expect((await post(`/v1/attempts/${first.id}/result`, { ...result, generation: 1 })).status).toBe(409);
    expect(db.siteAttempts.list()).toEqual(expired);
    expect(db.getTask(candidate.id)).toEqual(running);
    db.siteAttempts.release(first.id, now);
    const second = (await claim()).attempt;
    expect(second.generation).toBe(2);
    const attempts = db.siteAttempts.list();
    const current = db.getTask(candidate.id);

    for (const [id, generation] of [[first.id, 1], [second.id, 1]] as const) {
      expect((await post(`/v1/attempts/${id}/progress`, { generation, note: 'old' })).status).toBe(409);
    }

    expect(db.siteAttempts.list()).toEqual(attempts);
    expect(db.getTask(candidate.id)).toEqual(current);
    const conflicts = audit().filter((row) => String(row.action).endsWith('_conflict'));
    expect(conflicts.map((row) => JSON.parse(String(row.detail)))).toEqual([
      { attemptId: first.id, generation: 1 }, { attemptId: first.id, generation: 1 },
      { attemptId: second.id, generation: 1 },
    ]);
  });

  it.each(['done', 'rejected'] as const)('releases the site slot when a running task is manually marked %s', async (status) => {
    const candidate = task();
    const { id, generation, expiresAt } = (await claim()).attempt;
    const next = task();

    if (status === 'done') db.markTaskDone(candidate.id, 'Closed', now);
    else db.rejectTask(candidate.id, 'Closed', now);

    now = leaseEnd(1);
    await heartbeat();
    expect(db.siteAttempts.list()).toMatchObject([{ id, status: 'released', expiresAt }]);
    expect((await post(`/v1/attempts/${id}/progress`, { generation, note: 'late' })).status).toBe(409);
    expect((await post(`/v1/attempts/${id}/result`, { ...result, generation })).status).toBe(409);
    expect((await claim()).task.id).toBe(next.id);
    expect(db.getTask(candidate.id)).toMatchObject({ status, resultSummary: 'Closed' });
  });

  it('(4) returns identical 401 responses for invalid, mismatched, paused or missing credentials', async () => {
    db.sites.setStatus(b.id, 'paused', NOW);
    const replies = await Promise.all([
      post('/v1/claim', {}, { ...a, token: b.token }), post('/v1/claim', {}, { ...a, id: 'unknown-site' }),
      post('/v1/claim', {}, b), request('/v1/claim', a, { headers: { authorization: '' } }),
      request('/v1/claim', a, { headers: { 'x-tabane-site': '' } }),
    ]);
    const messages = await Promise.all(replies.map((reply) => reply.text()));

    expect(replies.map((reply) => reply.status)).toEqual([401, 401, 401, 401, 401]);
    expect(new Set(messages).size).toBe(1);
    expect(audit().map(({ action }) => action)).toEqual(Array(5).fill('auth_failed'));
    expect(JSON.stringify(audit())).not.toContain(a.token);
    expect(JSON.stringify(audit())).not.toContain(b.token);
  });

  it('(5) leaves a site task running through syncRunningTasks and expireStaleLaunches despite stale pardev metadata', () => {
    const candidate = task();
    db.claimTask(candidate.id, {
      worker: 'codex', orchestrator: 'site:fixture', pardevRun: 'run', pardevTask: 'task',
    }, NOW);
    const options = { now: leaseEnd(20), pardevHome: dir };

    expect(syncRunningTasks(db, options)).toEqual([]);
    expect(expireStaleLaunches(db, options)).toEqual([]);
    expect(db.getTask(candidate.id)?.status).toBe('running');
  });

  it('(6) returns 404 for another site’s attempt, even if the generation is wrong', async () => {
    task();
    const { attempt } = await claim();
    const before = db.siteAttempts.list();

    expect((await post(`/v1/attempts/${attempt.id}/progress`, { generation: 99, note: 'test' }, b)).status).toBe(404);
    expect((await post(`/v1/attempts/${attempt.id}/result`, { ...result, generation: 1 }, b)).status).toBe(404);
    expect(db.siteAttempts.list()).toEqual(before);
  });

  it('reports a missing site even when another site has a running attempt', async () => {
    task();
    await claim();
    expect(() => db.sites.remove('missing')).toThrow('Site not found: missing');
  });

  it('requires release before removal so a reused site ID cannot resume another project’s task', async () => {
    project('other');
    const original = task();
    const { attempt } = await claim();

    expect(() => db.sites.remove(a.id)).toThrow(/site attempt release/);
    expect(db.sites.get(a.id)?.projects).toEqual(['demo']);
    expect((await claim()).attempt.id).toBe(attempt.id);

    db.siteAttempts.release(attempt.id, NOW);
    db.sites.remove(a.id);
    const replacement = site(a.id, ['other']);
    await heartbeat(replacement);
    expect((await post('/v1/claim', {}, replacement)).status).toBe(204);
    expect((await claim(b)).task.id).toBe(original.id);
  });

  it('enforces configured projects, concurrency, priority and id order', async () => {
    project('paused', { enabled: false });
    project('unlisted');
    project('demo', { concurrency: 2 });
    task(100, 'paused');
    task(100, 'unlisted');
    const vps = task(0);
    const first = task(90);
    const second = task(90);
    task(60);
    db.claimTask(vps.id, { worker: 'claude', orchestrator: 'cli', pardevRun: 'run', pardevTask: 'task' }, NOW);
    const c = site('site-c', ['demo', 'paused']);

    await heartbeat(c);
    const reply = await claim(c, { baseRef: 'tw/custom' });
    expect(reply.task).toEqual({
      id: first.id, projectId: 'demo', title: first.title, description: 'Details',
      kind: 'implement', category: 'bugfix', risk: 'low', assignedWorker: 'codex',
    });
    expect(reply.attempt.expiresAt).toBe(leaseEnd(10).toISOString());
    expect(db.siteAttempts.list()[0]?.baseRef).toBe('tw/custom');
    expect(await claim(c)).toEqual(reply);
    expect(db.claimTask(second.id, {
      worker: 'agy', orchestrator: 'cli', pardevRun: 'run', pardevTask: 'other',
    }, NOW)).toBe(false);
    db.siteAttempts.release(reply.attempt.id, NOW);
    db.markTaskDone(first.id, undefined, NOW);
    expect((await claim(c)).task.id).toBe(second.id);
    expect(db.siteAttempts.list()).toContainEqual(expect.objectContaining({ taskId: second.id, baseRef: 'tw/base/demo' }));
  });

  it('extends only its own running leases and records progress and result without changing the task', async () => {
    project('demo', { concurrency: 2 });
    task();
    task();
    const { attempt, task: claimed } = await claim();
    const other = (await claim(b)).attempt;
    now = leaseEnd(5);
    expect((await post('/v1/heartbeat', { freeDiskGb: 1.5 })).status).toBe(204);
    now = leaseEnd(6);
    expect((await post('/v1/heartbeat', {})).status).toBe(204);
    expect(db.sites.get(a.id)).toMatchObject({ freeDiskGb: 1.5, lastSeenAt: now.toISOString() });
    expect(db.siteAttempts.list().find(({ id }) => id === other.id)?.expiresAt).toBe(leaseEnd(10).toISOString());
    expect(audit().filter(({ action }) => action !== 'quota_unknown').map(({ action }) => action)).toEqual(['claim', 'claim']);
    const snapshot = db.getTask(claimed.id);
    now = leaseEnd(11);
    const route = `/v1/attempts/${attempt.id}`;
    expect((await post(`${route}/progress`, { generation: 1, note: `Working ${a.token}` })).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ action: 'progress', detail: expect.stringContaining('Working [redacted]') });
    expect(JSON.stringify(audit())).not.toContain(a.token);
    expect(db.siteAttempts.list().find(({ id }) => id === attempt.id)).toMatchObject({
      expiresAt: leaseEnd(16).toISOString(), lastReportAt: now.toISOString(), status: 'running',
    });
    now = leaseEnd(12);
    expect((await post(`${route}/result`, { ...result, generation: 1 })).status).toBe(204);
    expect(db.siteAttempts.list().find(({ id }) => id === attempt.id)).toMatchObject({
      status: 'reported', result, lastReportAt: now.toISOString(),
    });
    expect(db.getTask(claimed.id)).toEqual(snapshot);
    expect((await post(`${route}/result`, { ...result, generation: 1 })).status).toBe(409);
  });

  it('expires a stopped worker’s attempt after 10 minutes while another worker at the site keeps polling', async () => {
    const candidate = task();
    const { attempt } = await claim(a, { worker: 'codex' });
    for (const [minutes, freeDiskGb] of [[5, 21], [9, 22]] as const) {
      now = leaseEnd(minutes);
      expect((await post('/v1/heartbeat', { freeDiskGb, worker: 'claude' })).status).toBe(204);
      expect((await post('/v1/claim', { worker: 'claude' })).status).toBe(204);
      expect(db.sites.get(a.id)).toMatchObject({ freeDiskGb, lastSeenAt: now.toISOString() });
    }
    now = new Date(leaseEnd(10).getTime() - 1);
    await post('/v1/heartbeat', { worker: 'claude' });
    expect(db.siteAttempts.list()).toMatchObject([
      { id: attempt.id, status: 'running', expiresAt: leaseEnd(10).toISOString() },
    ]);

    now = leaseEnd(10);
    await post('/v1/heartbeat', { worker: 'claude' });

    expect(db.siteAttempts.list()).toMatchObject([
      { id: attempt.id, status: 'expired', expiresAt: leaseEnd(10).toISOString() },
    ]);
    expect(db.getTask(candidate.id)).toMatchObject({ status: 'running', assignedWorker: 'codex' });
  });

  it.each([
    { sender: 'the assigned worker', body: { worker: 'codex' } },
    { sender: 'a client that sends no worker', body: {} },
  ])('extends only the site’s own attempt on a heartbeat from $sender', async ({ body }) => {
    project('demo', { concurrency: 2 });
    task();
    task();
    const { attempt } = await claim(a, { worker: 'codex' });
    const other = (await claim(b, { worker: 'codex' })).attempt;
    now = leaseEnd(9);
    expect((await post('/v1/heartbeat', { ...body, freeDiskGb: 21 })).status).toBe(204);
    expect(db.sites.get(a.id)).toMatchObject({ freeDiskGb: 21, lastSeenAt: now.toISOString() });

    now = leaseEnd(10);
    await post('/v1/heartbeat', { worker: 'claude' });

    const attempts = db.siteAttempts.list();
    expect(attempts.find(({ id }) => id === attempt.id)).toMatchObject({
      status: 'running', expiresAt: leaseEnd(19).toISOString(),
    });
    expect(attempts.find(({ id }) => id === other.id)).toMatchObject({
      status: 'expired', expiresAt: leaseEnd(10).toISOString(),
    });
  });

  it.each(['expired', 'reported', 'running'] as const)('respects project review concurrency when the site lease is %s', async (status) => {
    const candidate = task();
    const implementation = db.markTaskRunning(candidate.id, {
      worker: 'codex', orchestrator: 'cli', pardevRun: 'run', pardevTask: 'task',
      branch: 'topic/review', worktreePath: dir,
    }, NOW);
    expect(db.markTaskFinished(implementation, {
      status: 'review', resultSummary: 'Finished', verificationSummary: 'Passed', exitCode: 0, diffStat: '',
    }, NOW)).toMatchObject({ reviewStatus: 'pending' });
    const siteTask = task();
    const { attempt } = await claim();
    if (status === 'expired') {
      now = leaseEnd(10);
      db.siteAttempts.expire(now);
    } else if (status === 'reported') {
      expect((await post(`/v1/attempts/${attempt.id}/result`, { ...result, generation: attempt.generation })).status).toBe(204);
    }
    expect(db.siteAttempts.list()).toMatchObject([{ id: attempt.id, taskId: siteTask.id, status }]);
    expect(db.getTask(siteTask.id)).toMatchObject({ status: 'running', orchestrator: `site:${a.id}` });

    const review = { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' } as const;
    if (status === 'running') {
      expect(() => db.markReviewRunning(candidate.id, review, now)).toThrow('could not reserve a review slot');
      expect(db.getTask(candidate.id)?.reviewStatus).toBe('pending');
    } else {
      expect(db.markReviewRunning(candidate.id, review, now)).toMatchObject({
        reviewStatus: 'running', reviewWorker: review.worker, reviewPardevRun: review.pardevRun, reviewPardevTask: review.pardevTask,
      });
    }
  });

  it('validates routes, media type, body size and JSON schemas and expires leases on every request', async () => {
    task();
    const { attempt } = await claim();
    now = leaseEnd(11);
    expect((await request('/unknown')).status).toBe(404);
    expect(db.siteAttempts.list()[0]?.status).toBe('expired');
    const get = await request('/v1/claim', a, { method: 'GET', body: null });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    expect((await request('/v1/claim', a, { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await request('/v1/claim', a, { body: ' '.repeat(65_537) })).status).toBe(413);
    expect((await request('/v1/claim', a, { body: '{' })).status).toBe(400);
    expect((await post('/v1/heartbeat', { freeDiskGb: -1 })).status).toBe(400);
    expect((await post('/v1/heartbeat', { worker: 'unknown' })).status).toBe(400);
    expect((await post(`/v1/attempts/${attempt.id}/result`, { ...result, generation: 1, summary: '字'.repeat(2001) })).status).toBe(400);
    expect((await post(`/v1/attempts/${attempt.id}/result`, { ...result, generation: 1, status: 'done' })).status).toBe(400);
  });

  it('removes audit rows older than the retention period during a site operation and keeps newer rows', async () => {
    const cutoff = now.getTime() - SITE_AUDIT_RETENTION_MS;
    const stamps = [cutoff - 86_400_000, cutoff - 1, cutoff, cutoff + 1].map((ms) => new Date(ms).toISOString());
    const raw = new DatabaseSync(path);
    try {
      const insert = raw.prepare("INSERT INTO site_audit (ts, site_id, action, detail) VALUES (?, ?, 'claim_empty', '{}')");
      for (const ts of stamps) insert.run(ts, a.id);
    } finally {
      raw.close();
    }
    const before = audit().filter((row) => !stamps.includes(String(row.ts)));

    expect((await post('/v1/claim', {})).status).toBe(204);

    const rows = audit();
    expect(rows.filter((row) => stamps.includes(String(row.ts))).map((row) => row.ts)).toEqual(stamps.slice(2));
    expect(rows.filter((row) => !stamps.includes(String(row.ts)))).toEqual([
      ...before, { ts: now.toISOString(), site_id: a.id, action: 'claim_empty', detail: '{}' },
    ]);
  });

  it('returns the original running claim even when new work cannot be allocated', async () => {
    project('demo', { concurrency: 2 });
    const remote = site('site-retry', ['demo'], { accounts: { codex: 'primary' } });
    await heartbeat(remote);
    const first = task();
    task(100, 'demo', { preferredWorker: 'claude' });
    const original = await claim(remote, { worker: 'codex', baseRef: 'tw/original' });
    expect((await post('/v1/claim', { worker: 'claude' }, remote)).status).toBe(204);
    windows = [];
    minimum = 100;
    now = leaseEnd(3);

    expect(original.task.id).toBe(first.id);
    expect(await claim(remote, { worker: 'codex', baseRef: 'tw/retry' })).toEqual(original);
    expect(db.siteAttempts.list()).toMatchObject([{ id: original.attempt.id, baseRef: 'tw/original' }]);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_resume' });
  });

  // 22:00-07:00 in Asia/Tokyo is 13:00-22:00 UTC, so these instants only match in the configured zone.
  it.each([
    ['one minute before the start', '2026-12-11T12:59:00.000Z', false],
    ['the start', '2026-12-11T13:00:00.000Z', true],
    ['one minute before the end', '2026-12-11T21:59:00.000Z', true],
    ['the end', '2026-12-11T22:00:00.000Z', false],
  ] as const)('applies overnight quiet hours in the configured time zone at %s', async (_label, at, quiet) => {
    project('night', { quietHours: { start: '22:00', end: '07:00' } });
    const remote = site('site-night', ['night', 'demo']);
    const resting = task(100, 'night');
    const other = task(50);
    now = new Date(at);
    await heartbeat(remote);

    expect((await claim(remote)).task.id).toBe(quiet ? other.id : resting.id);
    expect(db.getTask(resting.id)?.status).toBe(quiet ? 'ready' : 'running');
  });

  it('returns nothing when every project is quiet and still resumes an attempt claimed before the start', async () => {
    project('demo', { concurrency: 2, quietHours: { start: '22:00', end: '07:00' } });
    const first = task();
    const waiting = task();
    now = new Date('2026-12-11T12:59:00.000Z');
    await heartbeat(a);
    await heartbeat(b);
    const original = await claim();
    now = new Date('2026-12-11T13:00:00.000Z');
    await heartbeat(b);

    expect(original.task.id).toBe(first.id);
    expect(await claim()).toEqual(original);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_resume' });
    expect((await post('/v1/claim', {}, b)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ site_id: b.id, action: 'claim_empty' });
    expect(db.getTask(waiting.id)?.status).toBe('ready');
  });

  it.each([
    ['one millisecond before the focus ends', -1, true],
    ['the instant the focus ends', 0, false],
  ] as const)('gates new claims on project focus at %s', async (_label, offset, focused) => {
    project('focused');
    const remote = site('site-focus', ['focused', 'demo']);
    const paused = task(100, 'focused');
    const other = task(50);
    const until = leaseEnd(60);
    db.setProjectFocus('focused', until.toISOString(), NOW);
    now = new Date(until.getTime() + offset);
    await heartbeat(remote);

    expect((await claim(remote)).task.id).toBe(focused ? other.id : paused.id);
    expect(db.getTask(paused.id)?.status).toBe(focused ? 'ready' : 'running');
  });

  it('returns nothing while every project is focused and assigns work again after unfocus', async () => {
    project('second');
    const remote = site('site-focus', ['demo', 'second']);
    const first = task(100);
    const second = task(50, 'second');
    for (const id of ['demo', 'second']) db.setProjectFocus(id, leaseEnd(60).toISOString(), NOW);
    await heartbeat(remote);

    expect((await post('/v1/claim', {}, remote)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ site_id: remote.id, action: 'claim_empty' });
    expect([first, second].map(({ id }) => db.getTask(id)?.status)).toEqual(['ready', 'ready']);

    db.setProjectFocus('demo', null, NOW);
    expect((await claim(remote)).task.id).toBe(first.id);
  });

  it('resumes an attempt claimed before the focus while refusing new claims', async () => {
    project('demo', { concurrency: 2 });
    const first = task();
    const waiting = task();
    const original = await claim();
    db.setProjectFocus('demo', leaseEnd(60).toISOString(), NOW);

    expect(original.task.id).toBe(first.id);
    expect(await claim()).toEqual(original);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_resume' });
    expect((await post('/v1/claim', {}, b)).status).toBe(204);
    expect(db.getTask(waiting.id)?.status).toBe('ready');
  });

  function waitForReview(count: number, projectId = 'demo'): number[] {
    return Array.from({ length: count }, () => {
      const { id } = task(50, projectId);
      setTask(id, 'status', 'review');
      return id;
    });
  }

  it.each([
    ['below the limit', 2, 1, false],
    ['at the limit', 2, 2, true],
    ['above the limit', 2, 3, true],
    ['with the limit off', 0, 5, false],
    ['below the default limit', undefined, 2, false],
    ['at the default limit', undefined, 3, true],
  ] as const)('gates new claims on tasks waiting for review %s', async (_label, limit, waiting, held) => {
    reviewLimit = limit;
    project('second');
    const remote = site('site-backlog', ['demo', 'second']);
    waitForReview(waiting);
    const first = task(100);
    const other = task(10, 'second');
    await heartbeat(remote);

    expect((await claim(remote)).task.id).toBe(held ? other.id : first.id);
    expect(db.getTask(first.id)?.status).toBe(held ? 'ready' : 'running');
  });

  it('returns nothing at the review limit and assigns work again once a review finishes', async () => {
    reviewLimit = 2;
    const [reviewed] = waitForReview(2);
    const ready = task();

    expect((await post('/v1/claim', {})).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ site_id: a.id, action: 'claim_empty' });
    expect(db.getTask(ready.id)?.status).toBe('ready');

    setTask(reviewed!, 'status', 'done');
    expect((await claim()).task.id).toBe(ready.id);
  });

  it('resumes an attempt claimed before the review limit was reached while refusing new claims', async () => {
    reviewLimit = 1;
    project('demo', { concurrency: 2 });
    const first = task();
    const waiting = task();
    const original = await claim();
    waitForReview(1);

    expect(original.task.id).toBe(first.id);
    expect(await claim()).toEqual(original);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_resume' });
    expect((await post('/v1/claim', {}, b)).status).toBe(204);
    expect(db.getTask(waiting.id)?.status).toBe('ready');
  });

  it('skips non-implementation, rework and tasks incompatible with the site or requesting worker', async () => {
    const research = task(100, 'demo', { kind: 'research' });
    const verify = task(100, 'demo', { kind: 'verify' });
    const design = task(100, 'demo', { kind: 'design' });
    const rework = task(99);
    const wrongSite = task(98, 'demo', { preferredWorker: 'agy' });
    const wrongRunner = task(97, 'demo', { preferredWorker: 'codex' });
    const eligible = task(10, 'demo', { preferredWorker: 'claude' });
    const raw = new DatabaseSync(path);
    try {
      raw.prepare('UPDATE tasks SET review_rounds = ? WHERE id = ?').run(1, rework.id);
    } finally {
      raw.close();
    }

    expect((await claim(a, { worker: 'claude' })).task.id).toBe(eligible.id);
    expect(db.getTask(eligible.id)?.assignedWorker).toBe('claude');
    expect([research, verify, design, rework, wrongSite, wrongRunner].map(({ id }) => db.getTask(id)?.status))
      .toEqual(Array(6).fill('ready'));
    expect(audit().map(({ action }) => action)).toContain('quota_unknown');
  });

  async function approveSiteRework(auth = a) {
    db.setProjectSiteOnly('demo', true, NOW);
    const candidate = task();
    const { attempt: first, task: initial } = await claim(auth);
    expect(initial.id).toBe(candidate.id);
    const response = await post(`/v1/attempts/${first.id}/result`, { ...result, generation: first.generation }, auth);
    expect(response.status).toBe(204);
    db.siteResults.apply(db.siteResults.pending()[0]!, {
      outcome: 'review', resultSummary: 'Finished on site', verificationSummary: 'not run', worktreePath: null, baseCommit: null,
    }, NOW);
    const expectedRun = { pardevRun: 'review', pardevTask: 'r1' };
    const reviewNotes = 'Fix the boundary';
    const worker = initial.assignedWorker === 'claude' ? 'codex' : 'claude';
    db.markReviewRunning(candidate.id, { worker, ...expectedRun }, NOW);
    db.proposeTaskRework(candidate.id, { reviewNotes, expectedRun }, NOW);

    expect((await post('/v1/claim', {}, auth)).status).toBe(204);
    db.approveTask(candidate.id, NOW);
    return { candidate, first, reviewNotes };
  }

  it('honors the initial worker and lets a Claude-only site claim approved rework', async () => {
    const remote = site('claude-only', ['demo'], { workers: ['claude'] });
    await heartbeat(remote);
    const codexOnly = task(100, 'demo', { preferredWorker: 'codex' });
    const { candidate, first, reviewNotes } = await approveSiteRework(remote);

    const rework = await claim(remote, { worker: 'claude' });
    expect(rework.task).toMatchObject({
      id: candidate.id, assignedWorker: 'claude', reviewNotes,
      reviewedWork: { siteId: remote.id, attemptId: first.id, commit: result.commit },
    });
    expect(db.getTask(codexOnly.id)?.status).toBe('ready');
  });

  it('claims and resumes approved site-only rework with its review notes', async () => {
    const { candidate, first, reviewNotes } = await approveSiteRework();
    const rework = await claim();
    expect(rework.task).toMatchObject({
      id: candidate.id, reviewNotes, reviewedWork: { siteId: a.id, attemptId: first.id, commit: result.commit },
    });
    expect(rework.attempt.generation).toBe(2);
    expect(await claim()).toEqual(rework);
    const later = { ...result, generation: rework.attempt.generation, commit: 'b'.repeat(40) };
    expect((await post(`/v1/attempts/${rework.attempt.id}/result`, later)).status).toBe(204);
    db.siteAttempts.release(rework.attempt.id, NOW);
    expect((await claim()).task.reviewedWork).toEqual(rework.task.reviewedWork);
  });

  it('claims and resumes rework at another site from the published base without reviewed work', async () => {
    const { candidate, reviewNotes } = await approveSiteRework();
    const rework = await claim(b);
    expect(rework.task).toMatchObject({ id: candidate.id, reviewNotes });
    expect(rework.task.reviewedWork).toBeUndefined();
    expect(await claim(b)).toEqual(rework);
  });

  it.each(['verify', 'design'] as const)('claims site-only %s and leaves read-only work ready', async (kind) => {
    db.setProjectSiteOnly('demo', true, NOW);
    const research = task(100, 'demo', { kind: 'research' });
    const candidate = task(50, 'demo', { kind });

    expect((await claim()).task).toMatchObject({ id: candidate.id, kind });
    expect(db.getTask(research.id)?.status).toBe('ready');
  });

  it('requires recent heartbeats and disk readings at or above the configured minimum', async () => {
    const candidate = task();
    const remote = site('site-disk');
    await heartbeat(remote, {});
    expect((await post('/v1/claim', {}, remote)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_low_disk' });
    await heartbeat(remote, { freeDiskGb: 15 });
    minimum = 16;
    expect((await post('/v1/claim', {}, remote)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_low_disk' });
    await heartbeat(remote, { freeDiskGb: 30 });
    await heartbeat(remote, { freeDiskGb: null });
    expect((await post('/v1/claim', {}, remote)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_low_disk' });
    await heartbeat(remote, { freeDiskGb: 16 });
    now = leaseEnd(3);
    expect((await post('/v1/claim', {}, remote)).status).toBe(204);
    expect(audit().at(-1)).toMatchObject({ action: 'claim_stale' });
    await heartbeat(remote, { freeDiskGb: 16 });
    now = leaseEnd(5);
    expect((await claim(remote)).task.id).toBe(candidate.id);
  });

  it.each([
    ['weekly hard stop', [{ usedPercent: 95 }]],
    ['5h hard stop', [{}, { window: '5h', usedPercent: 90 }]],
    ['stale quota', [{ stale: true }]],
    ['unknown label', [{ accountLabel: 'different' }]],
  ] satisfies [string, Partial<TabaneWindow>[]][])('blocks both sites sharing an account at %s', async (_reason, readings) => {
    const shared = { workers: ['codex'], accounts: { codex: 'primary' } };
    const first = site('site-first', ['demo'], shared);
    const second = site('site-second', ['demo'], shared);
    const candidate = task();
    await heartbeat(first);
    await heartbeat(second);
    windows = readings.map(window).concat(window({ accountLabel: 'spare' }));

    expect((await post('/v1/claim', {}, first)).status).toBe(204);
    expect((await post('/v1/claim', {}, second)).status).toBe(204);
    expect(audit().map(({ action }) => action)).toEqual(['claim_no_quota', 'claim_no_quota']);
    expect(db.getTask(candidate.id)?.status).toBe('ready');
    windows = [window({ usedPercent: 94 }), window({ window: '5h', usedPercent: 89 })];
    expect((await claim(second)).task.id).toBe(candidate.id);
  });

  it('skips a higher-ranked task whose required worker lacks quota', async () => {
    const remote = site('site-fallback', ['demo'], { accounts: { codex: 'primary', claude: 'secondary' } });
    await heartbeat(remote);
    windows = [window({ usedPercent: 95 }), window({ source: 'claude', accountLabel: 'secondary' })];
    const blocked = task(90, 'demo', { preferredWorker: 'codex' });
    const available = task(60);

    expect((await claim(remote)).task).toMatchObject({ id: available.id, assignedWorker: 'claude' });
    expect(db.getTask(blocked.id)?.status).toBe('ready');
    expect(audit().map(({ action }) => action)).toEqual(['claim_no_quota', 'claim']);
  });

  it.each(['running', 'review'] as const)('skips a duplicate of an implementation in %s and claims the next candidate', async (status) => {
    project('demo', { concurrency: 3 });
    const original = task(50, 'demo', { title: 'Existing change' });
    const run = { pardevRun: 'run', pardevTask: 'task' };
    db.claimTask(original.id, { worker: 'claude', orchestrator: 'cli', ...run }, NOW);
    if (status === 'review') setTask(original.id, 'status', 'review');
    const duplicate = task(100, 'demo', { title: '  EXISTING\t change  ' });
    const next = task(10, 'demo', { title: 'Existing change for mobile' });

    expect((await claim()).task.id).toBe(next.id);
    expect((await post('/v1/claim', {}, b)).status).toBe(204);
    expect(db.getTask(duplicate.id)?.status).toBe('ready');

    db.markTaskDone(original.id, undefined, NOW);
    expect((await claim(b)).task.id).toBe(duplicate.id);
  });

  it('claims rework and other kinds despite a running implementation with the same title', async () => {
    project('demo', { concurrency: 3 });
    db.setProjectSiteOnly('demo', true, NOW);
    const original = task(50, 'demo', { title: 'Existing change' });
    setTask(original.id, 'status', 'running');
    const rework = task(100, 'demo', { title: 'Existing change' });
    setTask(rework.id, 'review_rounds', 1);
    const verify = task(90, 'demo', { title: 'Existing change', kind: 'verify' });

    expect((await claim()).task.id).toBe(rework.id);
    expect((await claim(b)).task.id).toBe(verify.id);
  });

  it('claims a task whose title matches a running implementation in another project', async () => {
    project('other');
    const original = task(50, 'other', { title: 'Existing change' });
    setTask(original.id, 'status', 'running');
    const candidate = task(50, 'demo', { title: 'Existing change' });

    expect((await claim()).task.id).toBe(candidate.id);
  });

  it('follows VPS allocation shortfalls, active goals and priority in that order', async () => {
    db.setProjectAllocation('demo', { feature: 60, maintenance: 40, cost: 0 }, NOW);
    const goal = db.goals.add('demo', { title: 'Fixture goal', metric: 'Fixture metric' }, NOW);
    const recent = task(0, 'demo', { category: 'feature' });
    db.markTaskRunning(recent.id, {
      worker: 'codex', orchestrator: 'cli', pardevRun: 'run', pardevTask: 'task', branch: 'demo', worktreePath: '',
    }, NOW);
    db.markTaskDone(recent.id, undefined, NOW);
    task(100, 'demo', { category: 'feature', goalId: goal.id });
    task(90);
    task(60, 'demo', { goalId: goal.id });
    const expected = task(70, 'demo', { goalId: goal.id });

    expect(planDispatch(db, budget, { now }).assignments[0]?.task.id).toBe(expected.id);
    expect((await claim()).task.id).toBe(expected.id);
  });
});
