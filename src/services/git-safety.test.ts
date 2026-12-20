import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveLfsFilterArgs } from './git-safety.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-lfs-bin-')));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('builds only LFS filter args using the resolved, shell-quoted absolute executable', () => {
  const binary = join(dir, "git lfs's %f binary");
  const alias = join(dir, 'git-lfs');
  writeFileSync(binary, '', { mode: 0o700 });
  symlinkSync(binary, alias);
  const command = `'${dir}/git lfs'\\''s %''f binary'`;
  expect(resolveLfsFilterArgs([alias])).toEqual([
    '-c', `filter.lfs.clean=${command} clean -- %f`,
    '-c', `filter.lfs.smudge=${command} smudge -- %f`,
    '-c', `filter.lfs.process=${command} filter-process`,
    '-c', 'filter.lfs.required=true',
  ]);
});

it.each([0o600, 0o720, 0o702])('omits the filter if the executable has unsafe mode %i', (mode) => {
  const binary = join(dir, 'git-lfs');
  writeFileSync(binary, '');
  chmodSync(binary, mode);
  expect(resolveLfsFilterArgs([binary])).toEqual([]);
});

it('omits the filter if candidates are missing, directories or relative paths', () => {
  const directory = join(dir, 'directory');
  mkdirSync(directory);
  expect(resolveLfsFilterArgs([join(dir, 'missing'), directory, 'git-lfs'])).toEqual([]);
});
