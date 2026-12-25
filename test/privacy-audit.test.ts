import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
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
    expect(result.stderr).toContain('THIRD_PARTY_NOTICES.md:2: matched personal email address');
    expect(result.stderr).toContain('other.md:1: matched personal email address');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function setupAuditFixture(): { dir: string; audit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-privacy-'));
  const scripts = join(dir, 'scripts');
  mkdirSync(scripts);
  const audit = join(scripts, 'privacy-audit.mjs');
  copyFileSync(new URL('../scripts/privacy-audit.mjs', import.meta.url), audit);
  execFileSync('git', ['init', '-q', dir]);
  return { dir, audit };
}

function runAudit(audit: string, denyDomains = ''): SpawnSyncReturns<string> {
  const env = { ...process.env, PRIVACY_AUDIT_DENY_DOMAINS: denyDomains };
  return spawnSync(process.execPath, [audit], { encoding: 'utf-8', env });
}

it('flags personal addresses at non-gmail consumer providers without printing them', () => {
  const { dir, audit } = setupAuditFixture();
  try {
    const addresses = ['outlook.com', 'yahoo.com', 'yahoo.co.jp', 'mail.yahoo.co.jp', 'icloud.com', 'Proton.Me', 'i.softbank.jp']
      .map((domain) => ['someone', domain].join('@'));
    writeFileSync(join(dir, 'fixture.md'), addresses.join('\n'));
    const result = runAudit(audit);

    expect(result.status).toBe(1);
    addresses.forEach((_, idx) => {
      expect(result.stderr).toContain(`fixture.md:${idx + 1}: matched personal email address`);
    });
    expect(result.stderr).not.toContain('someone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('flags domains from the configurable deny-list, including subdomains', () => {
  const { dir, audit } = setupAuditFixture();
  try {
    const address = ['dev', 'team.corp.example'].join('@');
    writeFileSync(join(dir, 'fixture.md'), `Contact ${address}\n`);

    expect(runAudit(audit).status).toBe(0);
    const result = runAudit(audit, ' @corp.example , other.example');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture.md:1: matched personal email address');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('accepts reserved example addresses and lookalike domains', () => {
  const { dir, audit } = setupAuditFixture();
  try {
    const lines = [
      ['fixture', 'example.invalid'].join('@'),
      ['test', 'example.com'].join('@'),
      ['user', 'notgmail.com'].join('@'),
      ['user', 'yahoo.example'].join('@'),
      ['user', 'yahoo.com.example'].join('@'),
      'vitest@5.1.2',
    ];
    writeFileSync(join(dir, 'fixture.md'), lines.join('\n'));
    const result = runAudit(audit);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
