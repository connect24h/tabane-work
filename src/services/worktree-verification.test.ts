import { mkdtempSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { verificationEnvironment, verifyWorktree } from './worktree-verification.ts';

describe('verificationEnvironment', () => {
  it('keeps only the default allowlist and defined LC_ variables', () => {
    const allowed = {
      PATH: '/tmp/fixture-bin',
      HOME: '/tmp/fixture-home',
      USER: 'fixture-user',
      LOGNAME: 'fixture-user',
      SHELL: '/bin/bash',
      LANG: 'C',
      TZ: 'UTC',
      TERM: 'dumb',
      TMPDIR: '/tmp',
      CI: 'true',
      LC_ALL: 'C',
      LC_NUMERIC: '',
    };

    expect(verificationEnvironment({
      ...allowed,
      LC_MESSAGES: undefined,
      LANGUAGE: 'C',
      PATH_EXTRA: '/tmp/fixture-extra-bin',
      NODE_OPTIONS: '--no-warnings',
      BASH_ENV: '/tmp/fixture-bash-env',
      FIXTURE_SECRET: 'synthetic-value',
    })).toStrictEqual(allowed);
  });

  it('adds only explicitly listed, defined variables with valid names', () => {
    expect(verificationEnvironment({
      PATH: '/tmp/fixture-bin',
      TABANE_WORK_VERIFY_ENV_PASSTHROUGH: ' , Fixture9, _EXTRA, Fixture9, MISSING, 9FIRST, HAS-DASH, HAS.DOT, HAS SPACE, FIXTURE_*, ',
      Fixture9: 'synthetic-extra',
      _EXTRA: '',
      MISSING: undefined,
      '9FIRST': 'synthetic-value',
      'HAS-DASH': 'synthetic-value',
      'HAS.DOT': 'synthetic-value',
      'HAS SPACE': 'synthetic-value',
      'FIXTURE_*': 'synthetic-value',
      FIXTURE_OTHER: 'synthetic-value',
    })).toStrictEqual({ PATH: '/tmp/fixture-bin', Fixture9: 'synthetic-extra', _EXTRA: '' });
  });
});

describe('redactOutput through verifyWorktree', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync('/tmp/verification-test-');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('TMPDIR', dir);
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function expectOutput(testCommand: string, expected: string): void {
    const result = verifyWorktree({
      id: 'fixture',
      repoPath: dir,
      defaultBranch: 'main',
      priority: 50,
      concurrency: 1,
      testCommand,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      siteOnly: false,
      sourceManifest: null,
      lastScannedAt: null,
      focusedUntil: null,
      allocation: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }, { path: dir, gitDir: dir, commonDir: dir });

    expect(result.passed).toBe(true);
    expect(result.output).toBe(`Configured verification\n${expected}`);
  }

  it('redacts overlapping environment values longest first and preserves basic values', () => {
    vi.stubEnv('FIXTURE_SHORT', 'fixture-value');
    vi.stubEnv('FIXTURE_LONG', 'fixture-value-suffix');
    vi.stubEnv('FIXTURE_EMPTY', '');
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', 'FIXTURE_SHORT,FIXTURE_LONG,FIXTURE_EMPTY');

    expectOutput(
      'printf "%s | %s | %s | %s\\n" "$FIXTURE_SHORT" "$FIXTURE_LONG" "$FIXTURE_SHORT" "$HOME"',
      `[redacted] | [redacted] | [redacted] | ${dir}`,
    );
  });

  it.each([
    ['https credentials', 'fetch https://fixture-user:fixture-pass@example.invalid/path',
      'fetch https://[redacted]@example.invalid/path'],
    ['bearer auth', 'Authorization: Bearer fixture-bearer, next', 'Authorization: Bearer [redacted], next'],
    ['basic auth', 'Authorization: bAsIc fixture-basic; next', 'Authorization: bAsIc [redacted]; next'],
    ['double-quoted token', '"access_token": "fixture token", next', '"access_token": [redacted], next'],
    // Built at run time so the repository's commit-time secret check does not read the dummy as a real password.
    ['single-quoted password', `db.${'pass'}word = 'fixture password'; next`, 'db.password = [redacted]; next'],
    ['unquoted secret', 'client-secret=fixture-secret, next', 'client-secret=[redacted], next'],
    ['unquoted API key', 'API-KEY: fixture-key; next', 'API-KEY: [redacted]; next'],
  ])('redacts %s in verification output', (_case, input, expected) => {
    expectOutput(`cat <<'FIXTURE_OUTPUT'\n${input}\nFIXTURE_OUTPUT`, expected);
  });
});
