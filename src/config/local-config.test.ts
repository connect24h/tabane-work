import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadLocalConfig } from './local-config.ts';

describe('loadLocalConfig', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-cfg-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('should return safe defaults when config file does not exist', () => {
    const cfg = loadLocalConfig(join(dir, 'missing.json'), {
      TABANE_WORK_PROTECTED_PATHS: '/tmp/a:/tmp/b',
    });

    expect(cfg.protectedPaths).toEqual(['/tmp/a', '/tmp/b']);
    expect(cfg.defaultDisabledProjects).toEqual([]);
    expect(cfg.manifestsDir).toBeNull();
  });

  it('should merge file config and environment protected paths without duplicates', () => {
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        protectedPaths: ['/tmp/vault', '/tmp/a'],
        defaultDisabledProjects: ['legacy'],
        manifestsDir: '/tmp/manifests',
        timeZone: 'UTC',
      }),
    );

    const cfg = loadLocalConfig(file, { TABANE_WORK_PROTECTED_PATHS: '/tmp/a:/tmp/extra' });
    expect(cfg.protectedPaths).toEqual(['/tmp/vault', '/tmp/a', '/tmp/extra']);
    expect(cfg.defaultDisabledProjects).toEqual(['legacy']);
    expect(cfg.manifestsDir).toBe('/tmp/manifests');
    expect(cfg.timeZone).toBe('UTC');
  });
});
