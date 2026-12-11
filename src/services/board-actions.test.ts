import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import {
  boardActionToken,
  createBoardActionsServer,
  loadBoardActionsSecret,
  type BoardAction,
} from './board-actions.ts';

const ORIGIN = 'https://board.example';

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(server: Server, path: string, init: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
} = {}): Promise<Reply> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: init.method ?? 'POST', headers: init.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

describe('board actions server', () => {
  let dir: string;
  let dbPath: string;
  let secret: Buffer;
  let server: Server;
  let refreshes: number;
  let refreshError: Error | null;
  let logs: string[];

  function openDb(): WorkDb {
    return new WorkDb(dbPath);
  }

  function seed(status: 'proposed' | 'ready' = 'proposed', risk: 'low' | 'medium' | 'high' = 'low'): number {
    const db = openDb();
    try {
      db.upsertProject({
        id: 'demo', repoPath: join(dir, 'repo'), defaultBranch: 'main', priority: 50, concurrency: 1,
        testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
        autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
      });
      const task = db.createTask({
        projectId: 'demo', title: 'Fix it', description: 'details', kind: 'implement', category: 'bugfix',
        risk, priority: 50, proposed: status === 'proposed', preferredWorker: null, createdBy: 'agent',
      });
      return task.id;
    } finally {
      db.close();
    }
  }

  function statusOf(id: number): { status: string; resultSummary: string | null } {
    const db = openDb();
    try {
      const task = db.getTask(id)!;
      return { status: task.status, resultSummary: task.resultSummary };
    } finally {
      db.close();
    }
  }

  function form(id: number, action: BoardAction, extra: Record<string, string> = {}, token = boardActionToken(secret, id, action)) {
    return {
      headers: {
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token, ...extra }).toString(),
    };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-actions-'));
    dbPath = join(dir, 'work.db');
    secret = loadBoardActionsSecret(join(dir, 'state'));
    refreshes = 0;
    refreshError = null;
    logs = [];
    server = createBoardActionsServer({
      openDb,
      secret,
      allowedOrigin: ORIGIN,
      returnUrl: '/tabane/work.html',
      lang: 'en',
      refresh: () => {
        refreshes += 1;
        if (refreshError) throw refreshError;
      },
      log: (line) => logs.push(line),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('approves a proposed task, rebuilds the board and redirects back to it', async () => {
    const id = seed();
    const reply = await send(server, `/tasks/${id}/approve`, form(id, 'approve'));

    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe('/tabane/work.html');
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(statusOf(id).status).toBe('ready');
    expect(refreshes).toBe(1);
  });

  it('refuses to approve a medium- or high-risk proposal but still rejects it', async () => {
    for (const risk of ['medium', 'high'] as const) {
      const id = seed('proposed', risk);
      const reply = await send(server, `/tasks/${id}/approve`, form(id, 'approve'));
      expect(reply.status).toBe(403);
      expect(reply.body).toContain('tabane-work task approve');
      expect(statusOf(id).status).toBe('proposed');

      const rejected = await send(server, `/tasks/${id}/reject`, form(id, 'reject'));
      expect(rejected.status).toBe(303);
      expect(statusOf(id).status).toBe('rejected');
    }
    expect(refreshes).toBe(2);
  });

  it('rejects a proposed task with a cleaned, length-limited reason', async () => {
    const id = seed();
    const reason = `dup\u0007 of #12\n${'x'.repeat(600)}`;
    const reply = await send(server, `/tasks/${id}/reject`, form(id, 'reject', { reason }));

    expect(reply.status).toBe(303);
    const after = statusOf(id);
    expect(after.status).toBe('rejected');
    expect(after.resultSummary).toMatch(/^dup of #12 x+$/);
    expect(after.resultSummary!.length).toBeLessThanOrEqual(500);
  });

  it('uses a default reason when none is given', async () => {
    const id = seed();
    await send(server, `/tasks/${id}/reject`, form(id, 'reject', { reason: '   ' }));
    expect(statusOf(id).resultSummary).toBe('rejected on the board');
  });

  it('refuses a cross-site or missing origin without changing the task', async () => {
    const id = seed();
    const base = form(id, 'approve');

    const other = await send(server, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, origin: 'https://evil.example' } });
    const crossSite = await send(server, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, 'sec-fetch-site': 'cross-site' } });
    const noOrigin: Record<string, string> = { ...base.headers };
    delete noOrigin.origin;
    const missing = await send(server, `/tasks/${id}/approve`, { ...base, headers: noOrigin });

    expect([other.status, crossSite.status, missing.status]).toEqual([403, 403, 403]);
    expect(statusOf(id).status).toBe('proposed');
    expect(refreshes).toBe(0);
  });

  it('refuses a script request even from the same origin', async () => {
    const id = seed();
    const base = form(id, 'approve');
    const reply = await send(server, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, 'sec-fetch-mode': 'cors' } });
    expect(reply.status).toBe(403);
    expect(statusOf(id).status).toBe('proposed');
  });

  it('requires the proxy key when one is configured', async () => {
    const guarded = createBoardActionsServer({
      openDb, secret, allowedOrigin: ORIGIN, returnUrl: '/w', lang: 'en', refresh: () => {}, log: () => {},
      proxyKey: 'k'.repeat(40),
    });
    await new Promise<void>((resolve) => guarded.listen(0, '127.0.0.1', resolve));
    try {
      const id = seed();
      const base = form(id, 'approve');
      const missing = await send(guarded, `/tasks/${id}/approve`, base);
      const wrong = await send(guarded, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, 'x-tabane-work-proxy-key': 'k'.repeat(39) } });
      expect([missing.status, wrong.status]).toEqual([403, 403]);
      expect(statusOf(id).status).toBe('proposed');
      const ok = await send(guarded, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, 'x-tabane-work-proxy-key': 'k'.repeat(40) } });
      expect(ok.status).toBe(303);
    } finally {
      await new Promise<void>((resolve) => guarded.close(() => resolve()));
    }
  });

  it('refuses a token made for another task, another action or another secret', async () => {
    const id = seed();
    const otherId = seed();
    const wrongTask = await send(server, `/tasks/${id}/approve`, form(id, 'approve', {}, boardActionToken(secret, otherId, 'approve')));
    const wrongAction = await send(server, `/tasks/${id}/approve`, form(id, 'approve', {}, boardActionToken(secret, id, 'reject')));
    const wrongSecret = await send(server, `/tasks/${id}/approve`, form(id, 'approve', {}, boardActionToken(Buffer.alloc(32, 1), id, 'approve')));
    const missing = await send(server, `/tasks/${id}/approve`, { ...form(id, 'approve'), body: '' });

    expect([wrongTask.status, wrongAction.status, wrongSecret.status, missing.status]).toEqual([403, 403, 403, 403]);
    expect(statusOf(id).status).toBe('proposed');
  });

  it('answers 409 when the task no longer awaits approval and 404 for an unknown task', async () => {
    const ready = seed('ready');
    const conflict = await send(server, `/tasks/${ready}/reject`, form(ready, 'reject'));
    const unknown = await send(server, '/tasks/9999/approve', form(9999, 'approve'));

    expect(conflict.status).toBe(409);
    expect(conflict.body).toContain('href="/tabane/work.html"');
    expect(statusOf(ready).status).toBe('ready');
    expect(unknown.status).toBe(404);
  });

  it('accepts only POST to the two action paths with a form body of bounded size', async () => {
    const id = seed();
    const get = await send(server, `/tasks/${id}/approve`, { method: 'GET' });
    const path = await send(server, `/tasks/${id}/done`, form(id, 'approve'));
    const query = await send(server, `/tasks/${id}/approve?x=1`, form(id, 'approve'));
    const base = form(id, 'approve');
    const json = await send(server, `/tasks/${id}/approve`, { ...base, headers: { ...base.headers, 'content-type': 'application/json' } });
    const large = await send(server, `/tasks/${id}/approve`, { ...base, body: `${base.body}&pad=${'a'.repeat(9000)}` });

    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');
    expect([path.status, query.status, json.status, large.status]).toEqual([404, 404, 415, 413]);
    expect(statusOf(id).status).toBe('proposed');
  });

  it('still redirects after a failed board rebuild and logs the failure', async () => {
    const id = seed();
    refreshError = new Error('disk full');
    const reply = await send(server, `/tasks/${id}/approve`, form(id, 'approve'));

    expect(reply.status).toBe(303);
    expect(statusOf(id).status).toBe('ready');
    expect(logs.join('\n')).toContain('disk full');
  });

  it('escapes the error page and keeps it free of scripts', async () => {
    const reply = await send(server, '/tasks/1/approve', { method: 'GET' });
    expect(reply.headers['content-security-policy']).toContain("default-src 'none'");
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(reply.body).not.toContain('<script');
  });
});

describe('loadBoardActionsSecret', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-secret-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a private 32-byte key once and reuses it', () => {
    const first = loadBoardActionsSecret(dir);
    const second = loadBoardActionsSecret(dir);
    expect(first).toHaveLength(32);
    expect(second.equals(first)).toBe(true);
    expect(statSync(join(dir, 'board-actions.key')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'board-actions.key'), 'utf-8')).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it.skipIf(process.getuid === undefined)('refuses a key file that others can read, or a malformed one', () => {
    const path = join(dir, 'board-actions.key');
    writeFileSync(path, `${'a'.repeat(64)}\n`, { mode: 0o644 });
    expect(() => loadBoardActionsSecret(dir)).toThrow(/permissions/);
    rmSync(path);
    writeFileSync(path, 'short\n', { mode: 0o600 });
    expect(() => loadBoardActionsSecret(dir)).toThrow(/malformed/);
  });
});
