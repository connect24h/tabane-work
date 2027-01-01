import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { taskEnvironment, verifyEnvironment } from './task-environment.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'task-env-'));
  vi.stubEnv('TABANE_CONFIG_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
it('uses a stable tabane ID without exposing the rest of the config', () => {
  expect(taskEnvironment()).toBeUndefined();
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ env: 'east', displayName: 'Studio', extra: 'private' }));
  expect(taskEnvironment()).toEqual({ local: 'east', displayName: 'Studio', snapshots: [] });
  expect(() => verifyEnvironment({local: 'west', snapshots: []})).toThrow(/environment/i);
  const saved = {local: 'east', displayName: 'Old', snapshots: []};
  expect(verifyEnvironment(saved)).toEqual(taskEnvironment());
  writeFileSync(file, JSON.stringify({ env: 'east' }));
  expect(verifyEnvironment(saved)).toEqual({local: 'east', snapshots: []});
  writeFileSync(file, JSON.stringify({ env: 'bad id' }));
  expect(() => taskEnvironment()).toThrow(/environment/i);
});
