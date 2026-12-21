import { describe, expect, it } from 'vitest';
import { assertSitePushRefspec, objectIdSchema, siteBranch } from './site-git.ts';

const ATTEMPT = '3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f';
const IDENTITY = { siteId: 'site-a1', taskId: 42, attemptId: ATTEMPT } as const;
const REFSPEC = `HEAD:refs/heads/tw/site-a1/42-${ATTEMPT}`;

describe('siteBranch', () => {
  it('builds the branch from a valid identity', () => {
    expect(siteBranch(IDENTITY)).toBe(`tw/site-a1/42-${ATTEMPT}`);
  });

  it('accepts the minimum and maximum site ID lengths and task IDs', () => {
    expect(siteBranch({ ...IDENTITY, siteId: 'a', taskId: 1 })).toBe(`tw/a/1-${ATTEMPT}`);
    const siteId = 'a'.repeat(32);
    expect(siteBranch({ ...IDENTITY, siteId, taskId: Number.MAX_SAFE_INTEGER }))
      .toBe(`tw/${siteId}/9007199254740991-${ATTEMPT}`);
  });

  it.each([
    '', 'Site', 'site_a', 'site/a', '../x', 'site a', 'a'.repeat(33), 'site-ä',
  ])('rejects invalid siteId %j', (siteId) => {
    expect(() => siteBranch({ ...IDENTITY, siteId })).toThrow('Invalid site push refspec identity.');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid taskId %s', (taskId) => {
      expect(() => siteBranch({ ...IDENTITY, taskId })).toThrow('Invalid site push refspec identity.');
    },
  );

  it.each([
    '',
    'not-a-uuid',
    '3f2b8c1e-4d5a-1b6c-9e7f-0a1b2c3d4e5f',
    `${ATTEMPT}x`,
    `${ATTEMPT}/../x`,
    ` ${ATTEMPT}`,
  ])('rejects invalid attemptId %j', (attemptId) => {
    expect(() => siteBranch({ ...IDENTITY, attemptId })).toThrow('Invalid site push refspec identity.');
  });
});

describe('assertSitePushRefspec', () => {
  it('accepts the single exact refspec', () => {
    expect(() => assertSitePushRefspec(IDENTITY, [REFSPEC])).not.toThrow();
  });

  it.each([
    ['no args', []],
    ['an extra refspec', [REFSPEC, 'HEAD:refs/heads/main']],
    ['a duplicated refspec', [REFSPEC, REFSPEC]],
    ['a leading --force option', ['--force', REFSPEC]],
    ['a leading -f option', ['-f', REFSPEC]],
    ['a leading --force-with-lease option', ['--force-with-lease', REFSPEC]],
    ['a leading --force-if-includes option', ['--force-if-includes', REFSPEC]],
    ['a trailing option', [REFSPEC, '--force']],
    ['the --all option alone', ['--all']],
    ['the --tags option alone', ['--tags']],
    ['a forced refspec', [`+${REFSPEC}`]],
    ['a different source', [REFSPEC.replace(/^HEAD:/, 'main:')]],
    ['an unqualified destination', [`HEAD:tw/site-a1/42-${ATTEMPT}`]],
    ['a destination outside the attempt namespace', ['HEAD:refs/heads/main']],
    ['another site', [REFSPEC.replace('site-a1', 'site-b2')]],
    ['another task', [REFSPEC.replace('/42-', '/43-')]],
    ['another attempt', [REFSPEC.replace(ATTEMPT, '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d')]],
    ['a deletion refspec', [`:refs/heads/tw/site-a1/42-${ATTEMPT}`]],
    ['a matching-branches refspec', [':']],
    ['trailing whitespace', [`${REFSPEC} `]],
  ] as const)('rejects %s', (_label, args) => {
    expect(() => assertSitePushRefspec(IDENTITY, args)).toThrow('Invalid site push refspec.');
  });

  it.each([
    ['siteId', { ...IDENTITY, siteId: '../site-a1' }, `HEAD:refs/heads/tw/../site-a1/42-${ATTEMPT}`],
    ['taskId', { ...IDENTITY, taskId: 0 }, `HEAD:refs/heads/tw/site-a1/0-${ATTEMPT}`],
    ['attemptId', { ...IDENTITY, attemptId: 'invalid' }, 'HEAD:refs/heads/tw/site-a1/42-invalid'],
  ] as const)('rejects an invalid %s even when the refspec matches its text', (_field, identity, refspec) => {
    expect(() => assertSitePushRefspec(identity, [refspec]))
      .toThrow('Invalid site push refspec identity.');
  });
});

describe('objectIdSchema', () => {
  it.each(['a'.repeat(40), '0123456789abcdef'.repeat(4).slice(0, 40), 'f'.repeat(64), '0'.repeat(64)])(
    'accepts %s', (id) => {
      expect(objectIdSchema.safeParse(id).success).toBe(true);
    },
  );

  it.each([
    null, '', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(40),
    `${'a'.repeat(39)}g`, ` ${'a'.repeat(40)}`, `${'a'.repeat(40)}\n`, 'HEAD',
  ])('rejects %j', (id) => {
    expect(objectIdSchema.safeParse(id).success).toBe(false);
  });
});
