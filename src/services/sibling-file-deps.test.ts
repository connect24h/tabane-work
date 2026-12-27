import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { prepareSiblingFileDeps, removeSiblingFileDeps } from './sibling-file-deps.ts';

let dir: string;
let repo: string;
let checkout: string;
let lib: string;
let copy: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tw-sibling-')));
  repo = join(dir, 'projects', 'repo');
  lib = join(dir, 'projects', 'shared', 'lib');
  checkout = join(dir, 'runs', 'task', 'checkout');
  copy = join(checkout, '..', 'shared', 'lib');
  for (const path of [repo, checkout, join(lib, 'nested'), join(lib, 'node_modules'), join(lib, '.git')]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(lib, 'nested', 'index.js'), 'original');
  writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: 'lib' }));
  manifest({ dependencies: { lib: 'file:../shared/lib' } });
});

afterEach(() => {
  for (const path of [copy, join(copy, 'nested')]) {
    if (existsSync(dirname(path)) && realpathSync(dirname(path)) !== dirname(path)) continue;
    if (existsSync(path)) chmodSync(path, 0o700);
  }
  rmSync(dir, { recursive: true, force: true });
});

function manifest(value: object): void {
  writeFileSync(join(repo, 'package.json'), JSON.stringify(value));
}

it('copies read-only files from all dependency sections and refreshes them from source', () => {
  manifest({
    dependencies: { lib: 'file:../shared/lib' },
    devDependencies: { dev: 'link:../dev' },
    optionalDependencies: { optional: 'file:../optional' },
  });
  for (const name of ['dev', 'optional']) {
    mkdirSync(join(repo, '..', name));
    writeFileSync(join(repo, '..', name, 'package.json'), JSON.stringify({ name }));
  }

  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([]);
  const file = join(copy, 'nested', 'index.js');
  for (const [path, mode] of [[copy, 0o555], [join(copy, 'nested'), 0o555], [file, 0o444]] as const) {
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
  expect(readFileSync(file, 'utf-8')).toBe('original');
  expect(realpathSync(file)).toBe(file);
  expect(statSync(file).ino).not.toBe(statSync(join(lib, 'nested', 'index.js')).ino);
  expect(existsSync(join(copy, 'node_modules'))).toBe(true);
  expect(existsSync(join(copy, '.git'))).toBe(false);
  if (process.getuid?.() !== 0) expect(() => writeFileSync(file, 'worker edit')).toThrow();
  for (const name of ['dev', 'optional']) expect(existsSync(join(checkout, '..', name))).toBe(true);

  // Even an owner that changes the mode can only modify the copy.
  chmodSync(file, 0o644);
  writeFileSync(file, 'worker edit');
  expect(readFileSync(join(lib, 'nested', 'index.js'), 'utf-8')).toBe('original');
  writeFileSync(join(lib, 'nested', 'index.js'), 'new source');
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([]);
  expect(readFileSync(file, 'utf-8')).toBe('new source');

  const sourceMode = statSync(lib).mode;
  chmodSync(copy, 0o700);
  symlinkSync(lib, join(copy, 'source-link'));
  rmSync(join(repo, 'package.json'));
  removeSiblingFileDeps(repo, checkout);
  expect(existsSync(copy)).toBe(false);
  expect(statSync(lib).mode).toBe(sourceMode);
  for (const name of ['dev', 'optional']) expect(existsSync(join(checkout, '..', name))).toBe(false);
});

it('refuses traversal, absolute specs, the project repo and sources linked outside the parent', () => {
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(repo, '..', 'escape'));
  manifest({ dependencies: { a: 'file:../../outside', b: `file:${outside}`, c: 'file:../escape', d: 'file:../repo' } });

  expect(prepareSiblingFileDeps(repo, checkout)).toHaveLength(4);
  for (const name of ['escape', 'outside', 'repo']) expect(existsSync(join(checkout, '..', name))).toBe(false);
});

it('refuses linked children and copies over the size or depth limit', () => {
  symlinkSync(repo, join(lib, 'link'));
  expect(prepareSiblingFileDeps(repo, checkout)).toHaveLength(1);
  expect(existsSync(copy)).toBe(false);
  rmSync(join(lib, 'link'));

  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([]);
  const large = join(lib, 'large');
  writeFileSync(large, '');
  truncateSync(large, 201 * 1024 * 1024);
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([expect.stringContaining('200 MiB')]);
  expect(existsSync(copy)).toBe(false);
  rmSync(large);

  mkdirSync(join(lib, ...Array<string>(40).fill('sub')), { recursive: true });
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([expect.stringContaining('depth')]);
  expect(existsSync(copy)).toBe(false);
});

it('leaves out the launcher links npm keeps in node_modules/.bin and still refuses links elsewhere', () => {
  const modules = join(lib, 'node_modules');
  mkdirSync(join(modules, '.bin'));
  mkdirSync(join(modules, 'tool'));
  writeFileSync(join(modules, 'tool', 'cli.js'), 'tool');
  symlinkSync('../tool/cli.js', join(modules, '.bin', 'tool'));
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([]);
  expect(readFileSync(join(copy, 'node_modules', 'tool', 'cli.js'), 'utf-8')).toBe('tool');
  expect(existsSync(join(copy, 'node_modules', '.bin'))).toBe(false);

  // Only the directory directly under node_modules is left out.
  mkdirSync(join(lib, 'nested', '.bin'));
  symlinkSync('../index.js', join(lib, 'nested', '.bin', 'index'));
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([expect.stringContaining('symlink')]);
  expect(existsSync(copy)).toBe(false);
});

it('uses the registered project manifest instead of following requests from the checkout', () => {
  mkdirSync(join(repo, '..', 'private-fixture'));
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({ dependencies: { extra: 'file:../private-fixture' } }));
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([]);
  expect(existsSync(copy)).toBe(true);
  expect(existsSync(join(checkout, '..', 'private-fixture'))).toBe(false);
});

it('keeps an unmarked destination and refuses a symlink in the destination path', () => {
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, 'keep'), 'existing');
  expect(prepareSiblingFileDeps(repo, checkout)).toEqual([expect.stringContaining('already exists')]);
  removeSiblingFileDeps(repo, checkout);
  expect(readFileSync(join(copy, 'keep'), 'utf-8')).toBe('existing');
  rmSync(join(checkout, '..', 'shared'), { recursive: true });
  symlinkSync(join(lib, '..'), join(checkout, '..', 'shared'));
  expect(prepareSiblingFileDeps(repo, checkout)).toHaveLength(1);
  expect(statSync(lib).mode & 0o200).toBe(0o200);
});

it('copies only the npm package named by the dependency and never hidden directories', () => {
  manifest({ dependencies: { other: 'file:../shared/lib' } });
  expect(prepareSiblingFileDeps(repo, checkout).join('\n')).toMatch(/not the npm package named by the dependency/);
  expect(existsSync(copy)).toBe(false);

  const hidden = join(dir, 'projects', '.secrets');
  mkdirSync(hidden);
  writeFileSync(join(hidden, 'package.json'), JSON.stringify({ name: 'keys' }));
  manifest({ dependencies: { keys: 'file:../.secrets' } });
  expect(prepareSiblingFileDeps(repo, checkout).join('\n')).toMatch(/without hidden parts/);

  symlinkSync(hidden, join(dir, 'projects', 'plain'));
  manifest({ dependencies: { keys: 'file:../plain' } });
  expect(prepareSiblingFileDeps(repo, checkout).join('\n')).toMatch(/resolves into a hidden directory/);
  expect(existsSync(join(checkout, '..', 'plain'))).toBe(false);
});
