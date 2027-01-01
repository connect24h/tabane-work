import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareSharedDependencies } from './shared-deps.ts';

let dir: string;
let cache: string;
let checkout: string;

function project(path: string, manifest = {}) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(path, 'package-lock.json'), '{}');
  return path;
}

function inode(path: string) {
  return statSync(join(path, 'node_modules/pkg/index.js')).ino;
}

beforeEach(() => {
  dir = mkdtempSync('/tmp/shared-deps-');
  cache = join(dir, 'cache');
  checkout = project(join(dir, 'first checkout'));
  vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
  vi.stubEnv('TABANE_WORK_SHARED_DEPS', undefined);
  vi.stubEnv('TABANE_WORK_SHARED_DEPS_DIR', cache);
  vi.stubEnv('PATH', `${dir}:/usr/bin:/bin`);
  writeFileSync(join(dir, 'npm'), `#!/bin/sh
set -eu
test "$*" = ci
test -f package.json
test -f package-lock.json
if test -f .npmrc; then cp .npmrc ../../observed; fi
echo ci >> "${dir}/calls"
mkdir -p node_modules/pkg
echo fixture > node_modules/pkg/index.js
`, { mode: 0o700 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('fills once and hardlinks the cache into both checkouts, refreshing used', () => {
  expect(prepareSharedDependencies(checkout)).toEqual([]);
  const [key] = readdirSync(cache);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  const entry = join(cache, key!);
  expect(inode(checkout)).toBe(inode(entry));
  const used = join(entry, 'used');
  const yesterday = new Date(Date.now() - 86_400_000);
  utimesSync(used, yesterday, yesterday);
  const second = project(join(dir, 'second'));
  expect(prepareSharedDependencies(second)).toEqual([]);
  expect(statSync(used).mtimeMs).toBeGreaterThan(yesterday.getTime());
  expect(inode(second)).toBe(inode(checkout));
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\n');
});

// Sandboxed workers can write only inside the checkout, and tools such as Vite create files in node_modules/.vite-temp.
it('gives each checkout its own node_modules directory instead of a symlink to the cache', () => {
  prepareSharedDependencies(checkout);
  const modules = join(checkout, 'node_modules');
  expect(lstatSync(modules).isDirectory()).toBe(true);
  mkdirSync(join(modules, '.vite-temp'));
  const [key] = readdirSync(cache);
  expect(existsSync(join(cache, key!, 'node_modules/.vite-temp'))).toBe(false);
  expect(prepareSharedDependencies(project(join(dir, 'second')))).toEqual([]);
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\n');
});

it('rebuilds after an in-place edit through a checkout hardlink', () => {
  prepareSharedDependencies(checkout);
  const file = 'node_modules/pkg/index.js';
  writeFileSync(join(checkout, file), 'changed\n');
  const second = project(join(dir, 'second'));
  expect(prepareSharedDependencies(second)).toEqual([]);
  expect(readFileSync(join(second, file), 'utf8')).toBe('fixture\n');
  expect(readFileSync(join(checkout, file), 'utf8')).toBe('changed\n');
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\nci\n');
});

it.each(['missing', 'garbage'])('rebuilds an entry with a %s digest', (state) => {
  prepareSharedDependencies(checkout);
  const digest = join(cache, readdirSync(cache)[0]!, 'digest');
  expect(readFileSync(digest, 'utf8')).toMatch(/^[a-f0-9]{64}$/);
  if (state === 'missing') rmSync(digest);
  else writeFileSync(digest, 'garbage');
  expect(prepareSharedDependencies(project(join(dir, 'second')))).toEqual([]);
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\nci\n');
});

it('checks the winning entry again after a rebuild and stops on a second mismatch', () => {
  prepareSharedDependencies(checkout);
  const entry = join(cache, readdirSync(cache)[0]!);
  writeFileSync(join(checkout, 'node_modules/pkg/index.js'), 'changed');
  // Simulate a concurrent publisher winning the rename with a mismatched digest.
  vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', 'FIXTURE_ENTRY');
  vi.stubEnv('FIXTURE_ENTRY', entry);
  writeFileSync(join(dir, 'npm'), `#!/bin/sh
set -eu
echo ci >> ../../calls
mkdir node_modules
mkdir -p "$FIXTURE_ENTRY/node_modules"
touch "$FIXTURE_ENTRY/used"
printf '%064d' 0 > "$FIXTURE_ENTRY/digest"
`);
  const second = project(join(dir, 'second'));
  expect(prepareSharedDependencies(second).join()).toMatch(/warning.*integrity/i);
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\nci\n');
  expect(existsSync(join(second, 'node_modules'))).toBe(false);
});

it('refuses special files before publishing a fill', () => {
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\nmkdir node_modules\nmkfifo node_modules/pipe\n');
  expect(prepareSharedDependencies(checkout).join()).toMatch(/Warning:.*unsupported/);
  expect(readdirSync(cache)).toEqual([]);
  expect(existsSync(join(checkout, 'node_modules'))).toBe(false);
});

it('checks permissions and symlink targets without following links', () => {
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\nmkdir node_modules\nln -s missing node_modules/link\necho ci >> ../../calls\n');
  expect(prepareSharedDependencies(checkout)).toEqual([]);
  const modules = join(cache, readdirSync(cache)[0]!, 'node_modules');
  chmodSync(modules, statSync(modules).mode ^ 0o010);
  expect(prepareSharedDependencies(project(join(dir, 'second')))).toEqual([]);
  rmSync(join(modules, 'link'));
  symlinkSync('other', join(modules, 'link'));
  expect(prepareSharedDependencies(project(join(dir, 'third')))).toEqual([]);
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\nci\nci\n');
});

it('copies the exact .npmrc bytes into npm ci and keys the cache by them', () => {
  expect(prepareSharedDependencies(checkout)).toEqual([]);
  for (const config of ['', 'fund=false', 'fund=false\n']) {
    const path = project(join(dir, `other-${config.length}`));
    writeFileSync(join(path, '.npmrc'), config);
    expect(prepareSharedDependencies(path)).toEqual([]);
    expect(readFileSync(join(dir, 'observed'), 'utf8')).toBe(config);
  }
  expect(readdirSync(cache)).toHaveLength(4);
  for (const key of readdirSync(cache)) expect(existsSync(join(cache, key, '.npmrc'))).toBe(false);
});

it('skips a symlinked .npmrc with an info line', () => {
  symlinkSync('package.json', join(checkout, '.npmrc'));
  expect(prepareSharedDependencies(checkout).join()).toMatch(/^Shared dependencies skipped .*\.npmrc/);
  expect(existsSync(join(dir, 'calls'))).toBe(false);
});

it.each(['package-lock.json', 'package.json'])('keys entries by the exact bytes of %s', (file) => {
  prepareSharedDependencies(checkout);
  const second = project(join(dir, 'second'));
  writeFileSync(join(second, file), '{}\n');
  prepareSharedDependencies(second);
  expect(readdirSync(cache)).toHaveLength(2);
  expect(inode(second)).not.toBe(inode(checkout));
});

it.each(['node_modules', 'pnpm-lock.yaml', 'yarn.lock'])('skips projects with %s', (name) => {
  if (name === 'node_modules') mkdirSync(join(checkout, name));
  else writeFileSync(join(checkout, name), '');
  prepareSharedDependencies(checkout);
  expect(existsSync(join(dir, 'calls'))).toBe(false);
});

it.each([
  { workspaces: ['packages/*'] }, { dependencies: { lib: 'file:../lib' } },
  { devDependencies: { lib: 'link:../lib' } }, { optionalDependencies: { lib: 'workspace:*' } },
])('skips checkout-relative manifests %j', (manifest) => {
  project(checkout, manifest);
  expect(prepareSharedDependencies(checkout)).toHaveLength(1);
  expect(existsSync(join(dir, 'calls'))).toBe(false);
});

it('only prepares the root and immediate non-hidden project directories', () => {
  const child = project(join(checkout, 'app'));
  for (const name of ['.hidden', 'app/deeper', 'node_modules']) project(join(checkout, name));
  prepareSharedDependencies(checkout);
  expect(inode(child)).toBeTruthy();
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\n');
});

it('cleans up a failed install and warns', () => {
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\nmkdir node_modules\nexit 1\n');
  expect(prepareSharedDependencies(checkout).join()).toMatch(/npm ci.*fail/i);
  expect(readdirSync(cache)).toEqual([]);
  expect(existsSync(join(checkout, 'node_modules'))).toBe(false);
});

it('cleans up partial copies on cp failure', () => {
  writeFileSync(join(dir, 'cp'), '#!/bin/sh\nmkdir "$3"\nexit 1\n', { mode: 0o700 });
  expect(prepareSharedDependencies(checkout).join()).toMatch(/fail/i);
  expect(existsSync(join(checkout, 'node_modules'))).toBe(false);
});

it('does nothing when disabled', () => {
  vi.stubEnv('TABANE_WORK_SHARED_DEPS', '0');
  expect(prepareSharedDependencies(checkout)).toEqual([]);
  expect(existsSync(cache)).toBe(false);
});

it('prunes old entries and abandoned installs without following symlinks', () => {
  prepareSharedDependencies(checkout);
  const entry = join(cache, readdirSync(cache)[0]!);
  const temp = join(cache, 'tmp-abcdef');
  mkdirSync(temp);
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  const link = join(cache, 'a'.repeat(64));
  symlinkSync(outside, link);
  writeFileSync(join(outside, 'used'), '');
  utimesSync(join(outside, 'used'), 0, 0);
  utimesSync(join(entry, 'used'), 0, 0);
  utimesSync(temp, 0, 0);
  prepareSharedDependencies(checkout);
  expect(existsSync(entry)).toBe(false);
  expect(existsSync(temp)).toBe(false);
  expect(existsSync(join(link, 'used'))).toBe(true);
});

it('refuses a symlinked cache root', () => {
  symlinkSync(dir, cache);
  expect(prepareSharedDependencies(checkout).join()).toMatch(/symlink/i);
  expect(existsSync(join(dir, 'calls'))).toBe(false);
});

it('rejects relative or missing checkouts before creating the cache', () => {
  expect(prepareSharedDependencies('.')).toHaveLength(1);
  expect(prepareSharedDependencies(join(dir, 'missing'))).toHaveLength(1);
  expect(existsSync(cache)).toBe(false);
});

it('refuses symlinks in place of a cache entry, its modules or its marker', () => {
  prepareSharedDependencies(checkout);
  const entry = join(cache, readdirSync(cache)[0]!);
  const second = project(join(dir, 'second'));
  for (const path of [join(entry, 'used'), join(entry, 'node_modules'), entry]) {
    rmSync(path, { recursive: true });
    symlinkSync(checkout, path);
    expect(prepareSharedDependencies(second)).toHaveLength(1);
    expect(existsSync(join(second, 'node_modules'))).toBe(false);
  }
  expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('ci\n');
});

it('keeps going after an invalid manifest and ignores symlinked projects', () => {
  writeFileSync(join(checkout, 'package.json'), '{');
  const child = project(join(checkout, 'client'));
  const outside = project(join(dir, 'outside'));
  symlinkSync(outside, join(checkout, 'linked'));
  expect(prepareSharedDependencies(checkout)).toHaveLength(1);
  expect(inode(child)).toBeTruthy();
  expect(existsSync(join(outside, 'node_modules'))).toBe(false);
});

it('refuses a temporary directory replaced by an install script', () => {
  mkdirSync(join(checkout, 'node_modules'));
  const other = project(join(dir, 'other'));
  writeFileSync(join(dir, 'npm'), `#!/bin/sh
set -eu
temp="$PWD"
cd ..
mv "$temp" moved
ln -s "${checkout}" "$temp"
`);
  expect(prepareSharedDependencies(other).join()).toMatch(/symlink/);
  expect(existsSync(join(checkout, 'used'))).toBe(false);
  expect(existsSync(join(other, 'node_modules'))).toBe(false);
});
