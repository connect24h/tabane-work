import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensurePrivateDatabase, writePrivateState } from './private-state.ts';

// Pass-through spies so tests can observe the filesystem calls made by the implementation.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: vi.fn(actual.mkdirSync),
    openSync: vi.fn(actual.openSync),
    renameSync: vi.fn(actual.renameSync),
    statSync: vi.fn(actual.statSync),
  };
});

const unixOnly = process.getuid === undefined;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-private-state-'));
  vi.resetAllMocks();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

describe('ensurePrivateDatabase', () => {
  it('does nothing for an in-memory database', () => {
    const rejectFilesystemAccess = (): never => {
      throw new Error('An in-memory database must not access the filesystem.');
    };
    vi.mocked(openSync).mockImplementation(rejectFilesystemAccess);
    vi.mocked(mkdirSync).mockImplementation(rejectFilesystemAccess);
    vi.mocked(statSync).mockImplementation(rejectFilesystemAccess);

    expect(() => ensurePrivateDatabase(':memory:')).not.toThrow();
    expect(vi.mocked(openSync)).not.toHaveBeenCalled();
    expect(vi.mocked(mkdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(statSync)).not.toHaveBeenCalled();
  });

  it.skipIf(unixOnly)('creates a missing database file with mode 0600', () => {
    const path = join(dir, 'nested', 'work.db');
    ensurePrivateDatabase(path);
    expect(statSync(path).isFile()).toBe(true);
    expect(modeOf(path)).toBe(0o600);
  });

  it.skipIf(unixOnly)('refuses a symlinked database file without touching its target', () => {
    const target = join(dir, 'target.db');
    writeFileSync(target, 'target');
    chmodSync(target, 0o644);
    const path = join(dir, 'work.db');
    symlinkSync(target, path);
    expect(() => ensurePrivateDatabase(path)).toThrow(/ELOOP|symbolic link/i);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('target');
    expect(modeOf(target)).toBe(0o644);
  });

  it.skipIf(unixOnly)('refuses a hard-linked database file', () => {
    const path = join(dir, 'work.db');
    writeFileSync(path, '');
    chmodSync(path, 0o644);
    linkSync(path, join(dir, 'other.db'));
    expect(() => ensurePrivateDatabase(path)).toThrow('Expected an owned regular database file.');
    expect(modeOf(path)).toBe(0o644);
  });

  it.skipIf(unixOnly)('tightens an existing 0644 database file to 0600', () => {
    const path = join(dir, 'work.db');
    writeFileSync(path, 'existing');
    chmodSync(path, 0o644);
    ensurePrivateDatabase(path);
    expect(modeOf(path)).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe('existing');
  });
});

describe('writePrivateState', () => {
  it.skipIf(unixOnly)('keeps the old file until a fully written 0600 file is renamed over it', () => {
    const path = join(dir, 'state.json');
    writeFileSync(path, '{"old":true}');
    chmodSync(path, 0o644);
    const before = statSync(path).ino;
    const rename = vi.mocked(renameSync);
    const actualRename = rename.getMockImplementation();
    if (actualRename === undefined) throw new Error('renameSync spy has no implementation.');
    const seen: { old: string; next: string; mode: number; staging: string }[] = [];
    rename.mockImplementationOnce((from, to) => {
      seen.push({ old: readFileSync(to, 'utf8'), next: readFileSync(from, 'utf8'), mode: modeOf(String(from)), staging: dirname(String(from)) });
      actualRename(from, to);
    });

    writePrivateState(path, '{"new":true}');

    expect(rename).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ old: '{"old":true}', next: '{"new":true}', mode: 0o600 });
    expect(dirname(seen[0]?.staging ?? '')).toBe(dir);
    expect(readFileSync(path, 'utf8')).toBe('{"new":true}');
    expect(modeOf(path)).toBe(0o600);
    expect(statSync(path).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(['state.json']);
  });

  it.skipIf(unixOnly)('replaces a symlink at the destination instead of writing through it', () => {
    const target = join(dir, 'target.json');
    writeFileSync(target, 'target');
    const path = join(dir, 'state.json');
    symlinkSync(target, path);
    writePrivateState(path, 'private');
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('private');
    expect(readFileSync(target, 'utf8')).toBe('target');
    expect(readdirSync(dir).sort()).toEqual(['state.json', 'target.json']);
  });
});
