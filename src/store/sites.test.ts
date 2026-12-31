import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from './work-db.ts';

const CREATED = new Date('2026-12-01T00:00:00.000Z');
const UPDATED = new Date('2026-12-02T00:00:00.000Z');
const SITE = { id: 'demo-site', os: 'linux', workers: ['codex'] } as const;
const UNUSABLE_PROJECT_IDS = [
  'demo..app', 'demo.lock', 'demo.', '.demo', 'demo app', 'demo/app', '', 'x'.repeat(64),
] as const;

describe('SiteStore through WorkDb', () => {
  let dir: string;
  let path: string;
  let db: WorkDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-sites-'));
    path = join(dir, 'work.db');
    db = new WorkDb(path);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists site details and only the SHA-256 hash of its token', () => {
    db.upsertProject({
      id: 'demo', repoPath: join(dir, 'repo'), defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    }, CREATED);
    const token = db.sites.add({ ...SITE, projects: ['demo'], accounts: { codex: 'primary' } }, CREATED);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);

    using raw = new DatabaseSync(path, { readOnly: true });
    const row = raw.prepare('SELECT * FROM sites WHERE id = ?').get(SITE.id);
    const hash = createHash('sha256').update(token).digest('hex');
    expect(row?.token_hash).toBe(hash);
    expect(JSON.stringify(row)).not.toContain(token);

    db.close();
    db = new WorkDb(path);
    expect(db.sites.list()).toEqual([{
      ...SITE, accounts: { codex: 'primary' }, projects: ['demo'], freeDiskGb: null, lastSeenAt: null,
      status: 'active', createdAt: CREATED.toISOString(), updatedAt: CREATED.toISOString(),
    }]);
    expect(db.sites.verifySiteToken(SITE.id, token)).toBe(true);
  });

  it('rejects invalid fields and unknown projects without adding a site', () => {
    for (const input of [
      { ...SITE, id: '' }, { ...SITE, id: 'UPPER' }, { ...SITE, id: 'x'.repeat(33) },
      { ...SITE, id: 'demo\n' }, { ...SITE, os: 'windows' }, { ...SITE, workers: [] },
      { ...SITE, workers: ['other'] }, { ...SITE, accounts: { other: 'primary' } },
      { ...SITE, accounts: { codex: '' } },
    ]) expect(() => db.sites.add(input, CREATED)).toThrow();
    expect(() => db.sites.add({ ...SITE, projects: ['missing-project'] }, CREATED)).toThrow(/unknown project/i);
    expect(db.sites.list()).toEqual([]);
  });

  it('rejects project IDs that cannot be served by a site and names them', () => {
    const addProject = (id: string): void => {
      db.upsertProject({
        id, repoPath: join(dir, 'repo'), defaultBranch: 'main', priority: 50, concurrency: 1,
        testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
        autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
      }, CREATED);
    };
    addProject('demo');
    for (const id of UNUSABLE_PROJECT_IDS) {
      // Registered projects are rejected as well: the ID itself is unusable, not merely unknown.
      try { addProject(id); } catch { /* the project registry may refuse the ID on its own */ }
      const add = (): string => db.sites.add({ ...SITE, projects: ['demo', id] }, CREATED);
      expect(add).toThrow(/cannot be used on a site/i);
      expect(add).toThrow(JSON.stringify(id));
      expect(add).not.toThrow(/"demo"[,.]/);
      expect(db.sites.list()).toEqual([]);
    }
    expect(() => db.sites.add({ ...SITE, projects: ['demo..app', 'demo.lock'] }, CREATED))
      .toThrow('"demo..app", "demo.lock"');
    expect(db.sites.list()).toEqual([]);
  });

  it('accepts project IDs at the length limit and with single dots', () => {
    const ids = ['x'.repeat(63), 'demo.app', 'Demo_app-1', 'demo.locked'];
    for (const id of ids) {
      db.upsertProject({
        id, repoPath: join(dir, id), defaultBranch: 'main', priority: 50, concurrency: 1,
        testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
        autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
      }, CREATED);
    }
    db.sites.add({ ...SITE, projects: ids }, CREATED);
    expect(db.sites.get(SITE.id)?.projects).toEqual(ids);
  });

  it('keeps an existing token when a duplicate site is rejected', () => {
    const token = db.sites.add(SITE, CREATED);
    expect(() => db.sites.add({ ...SITE, os: 'wsl' }, UPDATED)).toThrow(/already exists/i);
    expect(db.sites.get(SITE.id)).toMatchObject({ os: 'linux', updatedAt: CREATED.toISOString() });
    expect(db.sites.verifySiteToken(SITE.id, token)).toBe(true);
  });

  it('checks site identity, status and the current token', () => {
    const token = db.sites.add(SITE, CREATED);
    const wrongToken = `${token.startsWith('A') ? 'B' : 'A'}${token.slice(1)}`;
    expect(db.sites.verifySiteToken(SITE.id, wrongToken)).toBe(false);
    expect(db.sites.verifySiteToken(SITE.id, '')).toBe(false);
    expect(db.sites.verifySiteToken('missing-site', token)).toBe(false);
    expect(db.sites.verifySiteToken('invalid site', token)).toBe(false);

    db.sites.setStatus(SITE.id, 'paused', UPDATED);
    expect(db.sites.get(SITE.id)).toMatchObject({ status: 'paused', updatedAt: UPDATED.toISOString() });
    expect(db.sites.verifySiteToken(SITE.id, token)).toBe(false);
    const rotated = db.sites.rotateToken(SITE.id, UPDATED);
    expect(rotated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(db.sites.verifySiteToken(SITE.id, rotated)).toBe(false);

    db.sites.setStatus(SITE.id, 'active', UPDATED);
    expect(db.sites.verifySiteToken(SITE.id, token)).toBe(false);
    expect(db.sites.verifySiteToken(SITE.id, rotated)).toBe(true);
    db.sites.remove(SITE.id);
    expect(db.sites.get(SITE.id)).toBeNull();
    expect(db.sites.verifySiteToken(SITE.id, rotated)).toBe(false);
    expect(() => db.sites.rotateToken(SITE.id, UPDATED)).toThrow(/not found/i);
  });
});
