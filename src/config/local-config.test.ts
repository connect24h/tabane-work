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
    expect(cfg.boardLinks).toEqual([{ label: '← Usage dashboard (tabane)', href: './' }]);
    expect(cfg.boardMode).toBe('actions');
    expect(cfg.quotaSource).toBe('local');
    expect(cfg.weeklyUsageCapPercent).toBeNull();
    expect(cfg.weeklyUsageCapPercentByWorker).toBeNull();
  });

  it('accepts results board mode and rejects unknown values', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ boardMode: 'results' }));
    expect(loadLocalConfig(file).boardMode).toBe('results');
    writeFileSync(file, JSON.stringify({ boardMode: 'unknown' }));
    expect(() => loadLocalConfig(file)).toThrow(/boardMode/);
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
    expect(cfg.boardLinks).toEqual([{ label: '← Usage dashboard (tabane)', href: './' }]);
  });

  it('accepts paths and HTTPS links in their configured order', () => {
    const boardLinks = [
      { label: 'Root', href: '/dash/usage' },
      { label: 'Usage', href: './usage.html' },
      { label: 'Parent', href: '../' },
      { label: 'Docs', href: 'https://example.com/docs?x=1&y=2' },
    ];
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ boardLinks }));

    expect(loadLocalConfig(file, {}).boardLinks).toEqual(boardLinks);
  });

  it('allows an empty link list', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ boardLinks: [] }));
    expect(loadLocalConfig(file, {}).boardLinks).toEqual([]);
  });

  it.each([
    'javascript:void(0)', 'data:text/plain,test', '//evil', '/\\evil', '/with space',
    './with\tcontrol', '../with\u007fcontrol', '/with\u0085control', 'https://', 'http://example.com', '',
    `/${'x'.repeat(256)}`,
  ])('rejects invalid navigation href %j', (href) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ boardLinks: [{ label: 'Link', href }] }));
    expect(() => loadLocalConfig(file, {})).toThrow(/boardLinks/);
  });

  it.each([
    [{ label: '', href: '/' }],
    [{ label: 'x'.repeat(41), href: '/' }],
    Array.from({ length: 7 }, () => ({ label: 'Link', href: '/' })),
  ].map((links) => ({ links })))('rejects invalid link labels and list lengths %#', ({ links }) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ boardLinks: links }));
    expect(() => loadLocalConfig(file, {})).toThrow(/boardLinks/);
  });

  it('leaves board actions off by default and reads them with a default port', () => {
    const file = join(dir, 'config.json');
    expect(loadLocalConfig(join(dir, 'missing.json'), {}).boardActions).toBeNull();
    const boardActions = { url: '/tabane/work-api', origin: 'https://board.example', returnUrl: '/tabane/work.html' };
    writeFileSync(file, JSON.stringify({ boardActions: { ...boardActions, publishCommand: ['/usr/bin/true'] } }));
    expect(loadLocalConfig(file, {}).boardActions).toEqual({ ...boardActions, port: 8787, publishCommand: ['/usr/bin/true'] });
  });

  it.each([
    { url: 'tabane/work-api' }, { url: '/tabane/work-api/' }, { url: '//evil/x' }, { url: '/a b' }, { url: 'https://x.example/api' },
    { origin: 'http://board.example' }, { origin: 'https://board.example/' }, { origin: 'https://board.example/path' },
    { returnUrl: 'javascript:void(0)' }, { port: 0 }, { port: 70000 }, { publishCommand: [] },
  ])('rejects an invalid board action setting %j', (override) => {
    const file = join(dir, 'config.json');
    const base = { url: '/tabane/work-api', origin: 'https://board.example', returnUrl: '/tabane/work.html' };
    writeFileSync(file, JSON.stringify({ boardActions: { ...base, ...override } }));
    expect(() => loadLocalConfig(file, {})).toThrow(/boardActions/);
  });

  it('should reject an unknown time zone with a readable error', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ timeZone: 'Mars/Olympus' }));
    expect(() => loadLocalConfig(file, {})).toThrow(
      `Invalid timeZone "Mars/Olympus" in ${file}: expected an IANA time zone such as "Asia/Tokyo"`,
    );
  });

  it('uses the default work limits when none are configured', () => {
    expect(loadLocalConfig(join(dir, 'missing.json'), {}).limits).toEqual({
      maxProposedPerProject: 5, maxProposedTotal: 20, maxReviewWaitingPerProject: 3, minFreeDiskGB: 15,
      minFreeMemoryMB: 1024,
    });
  });

  it('merges configured limits over the defaults and turns 0 or negative limits off', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ limits: { maxProposedPerProject: 2, maxProposedTotal: 0, minFreeDiskGB: -1 } }));
    expect(loadLocalConfig(file, {}).limits).toEqual({
      maxProposedPerProject: 2, maxProposedTotal: 0, maxReviewWaitingPerProject: 3, minFreeDiskGB: 0,
      minFreeMemoryMB: 1024,
    });
    writeFileSync(file, JSON.stringify({ limits: { minFreeMemoryMB: 2048 } }));
    expect(loadLocalConfig(file, {}).limits.minFreeMemoryMB).toBe(2048);
    writeFileSync(file, JSON.stringify({ limits: { minFreeMemoryMB: -1 } }));
    expect(loadLocalConfig(file, {}).limits.minFreeMemoryMB).toBe(0);
  });

  it.each([
    { maxProposedTotal: 1.5 }, { maxReviewWaitingPerProject: '3' }, { minFreeDiskGB: null }, { minFreeMemoryMB: '1024' },
    { unknownLimit: 1 },
  ])('rejects invalid limits %j', (limits) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ limits }));
    expect(() => loadLocalConfig(file, {})).toThrow(/limits/);
  });

  it('should default to English and accept Japanese for the interface language', () => {
    const file = join(dir, 'config.json');
    const missing = loadLocalConfig(join(dir, 'missing.json'), {});
    expect(missing.lang).toBe('en');
    expect(missing.boardLinks).toEqual([{ label: '← Usage dashboard (tabane)', href: './' }]);

    writeFileSync(file, JSON.stringify({ lang: 'ja' }));
    const ja = loadLocalConfig(file, {});
    expect(ja.lang).toBe('ja');
    expect(ja.boardLinks).toEqual([{ label: '← 使用量ダッシュボード (tabane)', href: './' }]);

    writeFileSync(file, JSON.stringify({ lang: 'fr' }));
    expect(() => loadLocalConfig(file, {})).toThrow();
  });

  it('defaults the pace to normal and reads it from the config file', () => {
    const file = join(dir, 'config.json');
    expect(loadLocalConfig(join(dir, 'missing.json'), {})).toMatchObject({ pace: 'normal', paceSource: 'default' });

    writeFileSync(file, JSON.stringify({ pace: 'turbo' }));
    expect(loadLocalConfig(file, {})).toMatchObject({ pace: 'turbo', paceSource: 'config' });

    writeFileSync(file, JSON.stringify({ pace: 'fast' }));
    expect(() => loadLocalConfig(file, {})).toThrow(/pace/);
  });

  it.each(['local', 'ledger'])('accepts the %s quota source', (quotaSource) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ quotaSource }));
    expect(loadLocalConfig(file, {}).quotaSource).toBe(quotaSource);
  });

  it('rejects an unknown quota source', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ quotaSource: 'remote' }));
    expect(() => loadLocalConfig(file, {})).toThrow(/quotaSource/);
  });

  it.each([10, 50, 95])('accepts a weekly usage cap of %i percent', (weeklyUsageCapPercent) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ weeklyUsageCapPercent }));
    expect(loadLocalConfig(file, {}).weeklyUsageCapPercent).toBe(weeklyUsageCapPercent);
  });

  it.each([9, 96, 50.5, '50', null])('rejects an invalid weekly usage cap of %j', (weeklyUsageCapPercent) => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ weeklyUsageCapPercent }));
    expect(() => loadLocalConfig(file, {})).toThrow(/weeklyUsageCapPercent/);
  });

  it('accepts partial weekly caps alongside a global cap', () => {
    const file = join(dir, 'config.json');
    const config = { weeklyUsageCapPercent: 50, weeklyUsageCapPercentByWorker: { claude: 10, codex: 95 } };
    writeFileSync(file, JSON.stringify(config));
    expect(loadLocalConfig(file, {})).toMatchObject(config);
  });

  it.each([{ agy: 9 }, { codex: 96 }, { claude: 50.5 }, { other: 50 }, { agy: '50' }, null])(
    'rejects invalid worker caps %j', (weeklyUsageCapPercentByWorker) => {
      const file = join(dir, 'config.json');
      writeFileSync(file, JSON.stringify({ weeklyUsageCapPercentByWorker }));
      expect(() => loadLocalConfig(file, {})).toThrow(/weeklyUsageCapPercentByWorker/);
    },
  );

  it('reads the dispatch worker policy with safe defaults', () => {
    const file = join(dir, 'config.json');
    expect(loadLocalConfig(join(dir, 'missing.json'), {})).toMatchObject({
      autoApprove: false, workers: null, preferredWorker: null, interactiveCap: true,
    });

    writeFileSync(file, JSON.stringify({
      autoApprove: true, workers: ['claude', 'codex'], preferredWorker: 'claude', interactiveCap: false,
    }));
    expect(loadLocalConfig(file, {})).toMatchObject({
      autoApprove: true, workers: ['claude', 'codex'], preferredWorker: 'claude', interactiveCap: false,
    });

    for (const bad of [
      { workers: [] },
      { workers: ['claude', 'claude'] },
      { workers: ['gpt'] },
      { workers: ['codex'], preferredWorker: 'claude' },
      { autoApprove: 'yes' },
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      expect(() => loadLocalConfig(file, {}), JSON.stringify(bad)).toThrow();
    }
  });

  it('lets TABANE_WORK_PACE override the config file', () => {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ pace: 'turbo' }));
    expect(loadLocalConfig(file, { TABANE_WORK_PACE: 'conserve' })).toMatchObject({ pace: 'conserve', paceSource: 'env' });
    expect(loadLocalConfig(file, { TABANE_WORK_PACE: 'normal' })).toMatchObject({ pace: 'normal', paceSource: 'env' });
    // An empty value means unset, like the other TABANE_WORK_* variables.
    expect(loadLocalConfig(file, { TABANE_WORK_PACE: '' })).toMatchObject({ pace: 'turbo', paceSource: 'config' });
  });

  it.each(['fast', 'Turbo', ' conserve'])('rejects TABANE_WORK_PACE=%j and lists the allowed values', (value) => {
    expect(() => loadLocalConfig(join(dir, 'missing.json'), { TABANE_WORK_PACE: value })).toThrow(
      `Invalid TABANE_WORK_PACE "${value}": expected one of normal, turbo, conserve`,
    );
  });
});
