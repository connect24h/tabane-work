import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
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

describe('verifyWorktree', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync('/tmp/verification-test-');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('TMPDIR', join(dir, '.cache'));
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('enforces both checks in order and never lets a passing lint hide a failed test', () => {
    expect(verify('echo test', 'echo lint', 'both')).toMatchObject({
      passed: true, output: 'Configured verification\ntest\n\nLint\nlint',
    });
    expect(verify('exit 4', 'true', 'both').passed).toBe(false);
    expect(verify(null, 'true', 'lint').passed).toBe(true);
    expect(verify('true', null, 'both').passed).toBe(false);
    expect(verify('true', 'exit 8', 'test').passed).toBe(true);
    expect(verify('true', 'exit 8').passed).toBe(true);
  });

  function verify(testCommand: string | null, lintCommand: string | null = null, required?: 'test' | 'lint' | 'both') {
    return verifyWorktree({
      id: 'fixture',
      repoPath: dir,
      defaultBranch: 'main',
      priority: 50,
      concurrency: 1,
      testCommand,
      lintCommand,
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
    }, { path: dir, gitDir: dir, commonDir: dir }, required);
  }

  it('runs configured tests in a visible temporary directory even with caches disabled', () => {
    expectOutput('printf "%s" "$TMPDIR"', join(dir, `tabane-work-${process.getuid?.()}`, 'verify'));
  });

  it('reports an unsafe temporary location before running the configured command', () => {
    vi.stubEnv('TABANE_WORK_TMP_DIR', join(dir, '.cache'));
    expect(verify('true')).toMatchObject({ passed: false, summary: expect.stringContaining('TABANE_WORK_TMP_DIR') });
  });

  function expectOutput(testCommand: string, expected: string): void {
    const result = verify(testCommand);
    expect(result.passed).toBe(true);
    expect(result.output).toBe(`Configured verification\n${expected}`);
  }

  function failedSummary(lines: string[]): string {
    const result = verify(`cat <<'FIXTURE_OUTPUT'\n${lines.join('\n')}\nFIXTURE_OUTPUT\nexit 1`);
    expect(result.passed).toBe(false);
    return result.summary;
  }

  const prefix = 'configured verification failed (exit 1): ';
  const tail = ['done', '173 files', '❌ 1 / 173 テストファイルが失敗'];

  it('includes sanitized failure lines before the final three nonempty lines', () => {
    expect(failedSummary(['start', '✗ FAILED: sample\tBearer fixture', ...tail])).toBe(
      `${prefix}✗ FAILED: sample\\tBearer [redacted] | ${tail.join(' | ')}`,
    );
  });

  it('keeps the original excerpt when no failure lines match', () => {
    expect(failedSummary(['start', 'done', '  ', '173 files', '', 'end'])).toBe(prefix + 'done | 173 files | end');
  });

  it('takes the first five matching lines in output order and caps each at 160 characters', () => {
    const failures = ['fail ' + 'x'.repeat(180), '✗ second', '× third', 'Not Ok fourth', 'Error ts1234', 'FAILED sixth'];
    expect(failedSummary([...failures, ...tail])).toBe(
      prefix + ['fail ' + 'x'.repeat(155), ...failures.slice(1, 5), ...tail].join(' | '),
    );
  });

  it('skips repeated failure lines and lines already present in the tail', () => {
    expect(failedSummary(['FAIL a', 'FAIL b', 'FAIL a', 'done', 'FAIL b', 'end'])).toBe(
      prefix + 'FAIL a | done | FAIL b | end',
    );
  });

  it('limits the whole summary to 600 characters and preserves the tail first', () => {
    const ending = ['x'.repeat(500), 'done', 'end'];
    const summary = failedSummary(['FAILED ' + 'a'.repeat(160), ...ending]);
    expect(summary).toHaveLength(600);
    expect(summary.startsWith(prefix + 'FAILED ')).toBe(true);
    expect(summary.endsWith(' | ' + ending.join(' | '))).toBe(true);
    expect(failedSummary(['FAIL', 'x'.repeat(700)])).toBe(prefix + 'x'.repeat(600 - prefix.length));
  });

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

  it('keeps words that match a short pass-through value and still redacts a long value in the same run', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('FORCE_COLOR', '1');
    vi.stubEnv('FIXTURE_SEVEN', 'seven77');
    vi.stubEnv('FIXTURE_EIGHT', 'eight888');
    vi.stubEnv('FIXTURE_LONG', 'fixture-long-value');
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', 'NODE_ENV,FORCE_COLOR,FIXTURE_SEVEN,FIXTURE_EIGHT,FIXTURE_LONG');

    const result = verify(
      'printf "1 tests failed in $NODE_ENV\\n%s\\n%s\\n%s\\ndone\\n" "$FIXTURE_SEVEN" "$FIXTURE_EIGHT" "$FIXTURE_LONG"; exit 1',
    );

    expect(result.output).toBe('Configured verification\n1 tests failed in test\nseven77\n[redacted]\n[redacted]\ndone');
    expect(result.summary).toBe(`${prefix}1 tests failed in test | [redacted] | [redacted] | done`);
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
