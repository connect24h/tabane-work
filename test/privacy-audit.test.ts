import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('detects Linux and macOS home paths without printing their contents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-privacy-'));
  try {
    const scripts = join(dir, 'scripts');
    mkdirSync(scripts);
    const audit = join(scripts, 'privacy-audit.mjs');
    copyFileSync(new URL('../scripts/privacy-audit.mjs', import.meta.url), audit);
    execFileSync('git', ['init', '-q', dir]);

    const paths = ['home', 'Users'].map((base) => join('/', base, 'fixture', 'workspace'));
    writeFileSync(join(dir, 'fixture.txt'), paths.join('\n'));
    const result = spawnSync(process.execPath, [audit], { encoding: 'utf-8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture.txt:1: matched');
    expect(result.stderr).toContain('fixture.txt:2: matched');
    expect(result.stderr).not.toContain('workspace');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
