import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb, type UpsertProjectInput } from './work-db.ts';

const NOW = new Date('2026-12-11T00:00:00.000Z');
const PROJECT: UpsertProjectInput = {
  id: 'demo', repoPath: '/tmp/tabane-work-allocation/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
  testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
  autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
};

describe('project allocation', () => {
  let dir: string;
  let db: WorkDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-allocation-'));
    db = new WorkDb(join(dir, 'work.db'));
    db.upsertProject(PROJECT, NOW);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores an allocation, keeps it when the project is imported again and clears it', () => {
    expect(db.getProject('demo')?.allocation).toBeNull();
    db.setProjectAllocation('demo', { feature: 50, maintenance: 30, cost: 20 }, NOW);
    db.upsertProject({ ...PROJECT, priority: 70 }, NOW);
    expect(db.getProject('demo')).toMatchObject({ priority: 70, allocation: { feature: 50, maintenance: 30, cost: 20 } });
    expect(db.setProjectAllocation('demo', null, NOW).allocation).toBeNull();
  });

  it('reads a damaged stored allocation as none so it can be replaced', () => {
    for (const damaged of ['{not json', '{"feature":90,"maintenance":0,"cost":0}']) {
      const raw = new DatabaseSync(join(dir, 'work.db'));
      raw.prepare('UPDATE projects SET allocation_json = ? WHERE id = ?').run(damaged, 'demo');
      raw.close();
      expect(db.listProjects()[0]?.allocation).toBeNull();
      expect(db.setProjectAllocation('demo', { feature: 100, maintenance: 0, cost: 0 }, NOW).allocation?.feature).toBe(100);
    }
  });

  it('refuses an invalid allocation or a missing project', () => {
    expect(() => db.setProjectAllocation('demo', { feature: 50, maintenance: 30, cost: 30 }, NOW)).toThrow(/add up to 100/);
    expect(() => db.setProjectAllocation('missing', { feature: 100, maintenance: 0, cost: 0 }, NOW)).toThrow(/Project not found: missing/);
  });

  it('adds the allocation column to a database created before allocations existed', () => {
    db.close();
    const path = join(dir, 'old.db');
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, autonomy_json TEXT NOT NULL,
      test_command TEXT, source_manifest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    raw.close();
    db = new WorkDb(path);
    const columns = new DatabaseSync(path).prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
    expect(columns).toContain('allocation_json');
  });
});
