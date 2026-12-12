import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkDb } from '../store/work-db.ts';
import { importPlatformManifests } from './importer.ts';

describe('importPlatformManifests', () => {
  let dir: string;
  let manifests: string;
  let db: WorkDb;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-importer-')));
    manifests = join(dir, 'manifests');
    mkdirSync(manifests);
    mkdirSync(join(dir, 'repo-a'));
    mkdirSync(join(dir, 'repo-b'));
    db = new WorkDb(join(dir, 'work.db'));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const importWith = (repo: string, extra = '') => {
    writeFileSync(join(manifests, 'demo.yml'), `id: demo\nrepo_path: ${join(dir, repo)}\n${extra}`);
    return importPlatformManifests(db, manifests)[0]!;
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
      .toMatchObject({ repoPath: join(dir, 'repo-b'), testCommand: null, lintCommand: 'manifest lint' });
  });

  it('clears the stored lint command when the moved manifest has none', () => {
    importWith('repo-a');
    storeCommands('stored test', 'stored lint');
    expect(importWith('repo-b')).toMatchObject({ testCommand: null, lintCommand: null });
  });
});
