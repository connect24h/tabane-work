import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { importPlatformManifests } from './importer.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), readFileSync: vi.fn(actual.readFileSync) };
});

describe('importPlatformManifests', () => {
  let root: string;
  let manifestsDir: string;
  let db: WorkDb;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-importer-')));
    manifestsDir = join(root, 'manifests');
    mkdirSync(manifestsDir);
    db = new WorkDb(':memory:');
  });

  afterEach(() => {
    db.close();
    vi.mocked(readdirSync).mockReset();
    vi.mocked(readFileSync).mockClear();
    rmSync(root, { recursive: true, force: true });
  });

  function repo(name: string): string {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  }

  function manifest(file: string, id: string, extra: Record<string, unknown> = {}): string {
    const fields = { id, repo_path: repo(`repos/${id}`), ...extra };
    const yaml = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    writeFileSync(join(manifestsDir, file), `${yaml}\n`);
    return join(manifestsDir, file);
  }

  function seedProject(id: string, overrides: { enabled: boolean; priority: number }): void {
    db.upsertProject({
      id,
      repoPath: repo(`repos/${id}`),
      defaultBranch: 'main',
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      sourceManifest: null,
      ...overrides,
    });
  }

  const importWith = (repoName: string, extra = '') => {
    writeFileSync(join(manifestsDir, 'demo.yml'), `id: demo\nrepo_path: ${JSON.stringify(repo(repoName))}\n${extra}`);
    return importPlatformManifests(db, manifestsDir)[0]!;
  };

  const storeCommands = (testCommand: string, lintCommand: string) => {
    db.upsertProject({ ...db.getProject('demo')!, testCommand, lintCommand });
  };

  it('keeps stored test and lint commands while the repository path is unchanged', () => {
    importWith('repo-a');
    storeCommands('stored test', 'stored lint');
    expect(importWith('repo-a', 'test_command: manifest test\nlint_command: manifest lint\n'))
      .toMatchObject({ testCommand: 'stored test', lintCommand: 'stored lint' });
  });

  it('uses the manifest lint command after the repository path changes', () => {
    importWith('repo-a');
    storeCommands('stored test', 'stored lint');
    expect(importWith('repo-b', 'lint_command: manifest lint\n'))
      .toMatchObject({ repoPath: join(root, 'repo-b'), testCommand: null, lintCommand: 'manifest lint' });
  });

  it('clears the stored lint command when the moved manifest has none', () => {
    importWith('repo-a');
    storeCommands('stored test', 'stored lint');
    expect(importWith('repo-b')).toMatchObject({ testCommand: null, lintCommand: null });
  });

  it('throws when the manifests directory is missing', () => {
    const missing = join(root, 'missing');
    expect(() => importPlatformManifests(db, missing)).toThrow(`Manifests directory not found: ${missing}`);
    expect(db.listProjects()).toEqual([]);
  });

  it('reads only .yaml/.yml files in file-name order regardless of directory order or project id', () => {
    const first = manifest('a.yaml', 'zulu');
    const second = manifest('b.yml', 'alpha');
    const third = manifest('c.yml', 'mike');
    writeFileSync(join(manifestsDir, 'notes.txt'), 'id: [not yaml manifest\n');
    writeFileSync(join(manifestsDir, 'old.yaml.bak'), 'id: [broken\n');
    // Fix a directory order that differs from both file-name order and project-id order.
    const unordered = ['old.yaml.bak', 'c.yml', 'notes.txt', 'a.yaml', 'b.yml'];
    vi.mocked(readdirSync).mockImplementationOnce((() => unordered) as unknown as typeof readdirSync);
    vi.mocked(readFileSync).mockClear();

    const imported = importPlatformManifests(db, manifestsDir);

    expect(vi.mocked(readFileSync).mock.calls).toEqual([
      [first, 'utf-8'],
      [second, 'utf-8'],
      [third, 'utf-8'],
    ]);
    expect(imported.map((p) => p.id)).toEqual(['zulu', 'alpha', 'mike']);
  });

  it('pauses only new projects listed in disabledIds and keeps the enabled state of existing projects', () => {
    seedProject('kept-on', { enabled: true, priority: 50 });
    seedProject('kept-off', { enabled: false, priority: 50 });
    manifest('1.yaml', 'kept-on');
    manifest('2.yaml', 'kept-off');
    manifest('3.yaml', 'new-off');
    manifest('4.yaml', 'new-on');

    const imported = importPlatformManifests(db, manifestsDir, { disabledIds: new Set(['kept-on', 'new-off']) });

    expect(Object.fromEntries(imported.map((p) => [p.id, p.enabled]))).toEqual({
      'kept-on': true,
      'kept-off': false,
      'new-off': false,
      'new-on': true,
    });
    expect(db.getProject('kept-on')?.enabled).toBe(true);
    expect(db.getProject('new-off')?.enabled).toBe(false);
  });

  it('keeps the priority of an existing project and uses the manifest priority for new ones', () => {
    seedProject('existing', { enabled: true, priority: 5 });
    manifest('existing.yaml', 'existing', { priority: 70 });
    manifest('fresh.yaml', 'fresh', { priority: 30 });

    importPlatformManifests(db, manifestsDir);

    expect(db.getProject('existing')?.priority).toBe(5);
    expect(db.getProject('fresh')?.priority).toBe(30);
  });

  it('records the full manifest file path as sourceManifest', () => {
    const path = manifest('demo.yml', 'demo');

    const [record] = importPlatformManifests(db, manifestsDir);

    expect(record?.sourceManifest).toBe(path);
    expect(db.getProject('demo')?.sourceManifest).toBe(path);
  });

  it('passes protectedPaths to the manifest parser and rejects a protected repo_path', () => {
    const guarded = repo('guarded');
    const repoPath = repo('guarded/project');
    writeFileSync(join(manifestsDir, 'guarded.yaml'), `id: guarded\nrepo_path: ${JSON.stringify(repoPath)}\n`);

    expect(() => importPlatformManifests(db, manifestsDir, { protectedPaths: [guarded] })).toThrow(
      /Refusing protected path/,
    );
    expect(db.getProject('guarded')).toBeNull();

    expect(importPlatformManifests(db, manifestsDir).map((p) => p.id)).toEqual(['guarded']);
  });
});
