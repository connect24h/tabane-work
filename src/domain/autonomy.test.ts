import { describe, expect, it } from 'vitest';
import {
  assertSafeRepoPath,
  isInQuietHours,
  parseProjectManifestYaml,
} from './autonomy.ts';

describe('autonomy and safety guardrails', () => {
  it('should reject system and user-configured protected paths unconditionally', () => {
    const extra = ['/tmp/protected-vault', '/tmp/retired-archive'];
    expect(() => assertSafeRepoPath('/etc', extra)).toThrow(/protected/i);
    expect(() => assertSafeRepoPath('/tmp/protected-vault', extra)).toThrow(/protected/i);
    expect(() => assertSafeRepoPath('/tmp/protected-vault/sub', extra)).toThrow(/protected/i);
    expect(() => assertSafeRepoPath('/tmp/retired-archive', extra)).toThrow(/protected/i);
    expect(() => assertSafeRepoPath('/tmp/demo-app', extra)).not.toThrow();
  });

  it('should parse project YAML manifests with defaults preserved', () => {
    const yaml = `
id: demo-app
repo_path: /tmp/demo-app
slack_channel: "C0000000000"
default_branch: main
concurrency: 2
quiet_hours: { start: "24:00", end: "07:00" }
autonomy:
  edit_worktree: auto
  run_tests: auto
  local_commit: auto
  push_branch: approval
  open_pr: approval
  merge_pr: deny
  deploy: deny
  run_migration: deny
`;
    const manifest = parseProjectManifestYaml(yaml);

    expect(manifest.id).toBe('demo-app');
    expect(manifest.repoPath).toBe('/tmp/demo-app');
    expect(manifest.defaultBranch).toBe('main');
    expect(manifest.concurrency).toBe(2);
    expect(manifest.autonomy.merge_pr).toBe('deny');
  });

  it.each(['25:00', '99:99', '12:60', '12:75', '24:01', '24:59'])(
    'should reject %s at either quiet hours boundary on import',
    (time) => {
      for (const field of ['start', 'end']) {
        const quiet = { start: '00:00', end: '24:00', [field]: time };
        const yaml = `id: demo\nrepo_path: /tmp/demo\nquiet_hours: ${JSON.stringify(quiet)}`;
        expect(() => parseProjectManifestYaml(yaml)).toThrow(/00:00.*23:59.*24:00/);
      }
    },
  );

  it('should keep every minute quiet for 00:00-24:00', () => {
    const yaml = `
id: demo
repo_path: /tmp/demo
quiet_hours: { start: "00:00", end: "24:00" }
`;
    const { quietHours } = parseProjectManifestYaml(yaml);
    for (let minute = 0; minute < 1440; minute++) {
      expect(isInQuietHours(new Date(Date.UTC(2026, 11, 4, 0, minute)), quietHours)).toBe(true);
    }
  });

  it('should treat a 24:00 start as midnight and exclude the end minute', () => {
    const quiet = { start: '24:00', end: '07:00' };
    expect(isInQuietHours(new Date('2026-12-04T00:00:00Z'), quiet)).toBe(true);
    expect(isInQuietHours(new Date('2026-12-04T07:00:00Z'), quiet)).toBe(false);
  });

  it.each([
    ['00:00', '00:00'],
    ['12:00', '12:00'],
    ['24:00', '24:00'],
    ['24:00', '00:00'],
  ])('should disable quiet hours for %s-%s', (start, end) => {
    const quiet = { start, end };
    expect(isInQuietHours(new Date('2026-12-04T00:00:00Z'), quiet)).toBe(false);
    expect(isInQuietHours(new Date('2026-12-04T12:00:00Z'), quiet)).toBe(false);
  });

  it('should preserve the midnight wrap for a stored 24:30 end', () => {
    const quiet = { start: '22:00', end: '24:30' };
    expect(isInQuietHours(new Date('2026-12-04T00:15:00Z'), quiet)).toBe(true);
    expect(isInQuietHours(new Date('2026-12-04T00:30:00Z'), quiet)).toBe(false);
  });

  it('should evaluate quiet hours correctly across midnight', () => {
    const quiet = { start: '23:00', end: '07:00' };
    expect(isInQuietHours(new Date('2026-12-04T17:30:00.000Z'), quiet, 'Asia/Tokyo')).toBe(true);
    expect(isInQuietHours(new Date('2026-12-05T02:30:00.000Z'), quiet, 'Asia/Tokyo')).toBe(false);
  });
});
