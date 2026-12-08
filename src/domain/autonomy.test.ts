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

  it('should evaluate quiet hours correctly across midnight', () => {
    const quiet = { start: '23:00', end: '07:00' };
    expect(isInQuietHours(new Date('2026-12-04T17:30:00.000Z'), quiet, 'Asia/Tokyo')).toBe(true);
    expect(isInQuietHours(new Date('2026-12-05T02:30:00.000Z'), quiet, 'Asia/Tokyo')).toBe(false);
  });
});
