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

it('accepts a third-party copyright address only in the generated notices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-privacy-'));
  try {
    const scripts = join(dir, 'scripts');
    mkdirSync(scripts);
    const audit = join(scripts, 'privacy-audit.mjs');
    copyFileSync(new URL('../scripts/privacy-audit.mjs', import.meta.url), audit);
    execFileSync('git', ['init', '-q', dir]);
    const address = ['author', 'gmail.com'].join('@');
    writeFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), `Copyright Author <${address}>\nContact ${address}\n`);
    writeFileSync(join(dir, 'other.md'), `Copyright Author <${address}>\n`);
    const result = spawnSync(process.execPath, [audit], { encoding: 'utf-8' });

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('THIRD_PARTY_NOTICES.md:1:');
    expect(result.stderr).toContain('THIRD_PARTY_NOTICES.md:2: matched personal gmail address');
    expect(result.stderr).toContain('other.md:1: matched personal gmail address');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
