import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync,
  readSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { defaultStateDir } from '../config/local-config.ts';
import { COMMAND_TIMEOUT_MS, verificationEnvironment, verificationProcessEnvironment } from './verification-environment.ts';

const DAY_MS = 86_400_000;
const dependencies = z.record(z.string(), z.string()).optional();
const manifestSchema = z.object({
  workspaces: z.unknown().optional(),
  dependencies,
  devDependencies: dependencies,
  optionalDependencies: dependencies,
});

function inspect(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function directory(path: string): boolean {
  const stat = inspect(path);
  if (stat?.isSymbolicLink()) throw new Error('refusing symlink');
  if (stat && !stat.isDirectory()) throw new Error('expected a directory');
  return !!stat;
}

function prune(root: string) {
  const now = Date.now();
  for (const item of readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const entry = join(root, item.name);
    if (/^tmp-[a-zA-Z0-9]{6}$/.test(item.name)) {
      const temp = inspect(entry);
      if (temp?.isDirectory() && now - temp.mtimeMs > DAY_MS) rmSync(entry, { recursive: true, force: true });
    } else if (/^[a-f0-9]{64}$/.test(item.name) && directory(entry)) {
      const used = inspect(join(entry, 'used'));
      if (used?.isFile() && now - used.mtimeMs > 14 * DAY_MS) rmSync(entry, { recursive: true, force: true });
    }
  }
}

function skipReason(json: Buffer): string | undefined {
  const manifest = manifestSchema.parse(JSON.parse(json.toString('utf8')));
  if ('workspaces' in manifest) return 'workspaces';
  const groups = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies];
  if (groups.some((group) => Object.values(group ?? {}).some((spec) => /^(file|link|workspace):/.test(spec)))) {
    return 'local dependencies';
  }
  return undefined;
}

function fileDigest(path: string, buffer: Buffer) {
  const hash = createHash('sha256');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for (;;) {
      const count = readSync(fd, buffer);
      if (!count) return hash.digest('hex');
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

function treeDigest(root: string) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const entries = new Map<string, string>();
  function visit(relative: string) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      entries.set(relative, JSON.stringify([relative, 'dir', mode]));
      for (const name of readdirSync(path)) visit(join(relative, name));
    } else if (stat.isFile()) {
      entries.set(relative, JSON.stringify([relative, 'file', mode, fileDigest(path, buffer)]));
    } else if (stat.isSymbolicLink()) {
      const target = readlinkSync(path, { encoding: 'buffer' });
      entries.set(relative, JSON.stringify([relative, 'symlink', mode, target.toString('hex')]));
    } else {
      throw new Error('unsupported cache file type');
    }
  }
  visit('');
  const hash = createHash('sha256');
  for (const relative of [...entries.keys()].sort()) hash.update(entries.get(relative)!);
  return hash.digest('hex');
}

interface InstallInputs {
  json: Buffer;
  lock: Buffer;
  npmrc: Buffer | undefined;
}

function fill(entry: string, { json, lock, npmrc }: InstallInputs) {
  const root = join(entry, '..');
  const temp = mkdtempSync(join(root, 'tmp-'));
  try {
    writeFileSync(join(temp, 'package.json'), json);
    writeFileSync(join(temp, 'package-lock.json'), lock);
    if (npmrc) writeFileSync(join(temp, '.npmrc'), npmrc, { mode: 0o600 });
    const result = spawnSync('npm', ['ci'], {
      cwd: temp, env: verificationProcessEnvironment(), timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL', stdio: 'ignore',
    });
    // Lifecycle scripts ran in this directory. Recheck its boundaries before publishing.
    if (!directory(root) || !directory(temp) || result.error || result.status !== 0 || !directory(join(temp, 'node_modules'))) {
      throw new Error('npm ci failed');
    }
    if (npmrc) rmSync(join(temp, '.npmrc'), { force: true });
    writeFileSync(join(temp, 'digest'), treeDigest(join(temp, 'node_modules')), { flag: 'wx' });
    writeFileSync(join(temp, 'used'), '', { flag: 'wx' });
    try {
      renameSync(temp, entry);
    } catch (error) {
      if (!directory(entry)) throw error;
    }
  } finally {
    if (directory(root)) rmSync(temp, { recursive: true, force: true });
  }
}

function verified(entry: string) {
  const source = join(entry, 'node_modules');
  const used = join(entry, 'used');
  if (!directory(entry) || !directory(source)) throw new Error('missing cache directory');
  const marker = inspect(used);
  if (!marker?.isFile() || marker.nlink !== 1) {
    throw new Error('invalid cache entry');
  }
  const digest = join(entry, 'digest');
  const stat = inspect(digest);
  return stat?.isFile() && stat.nlink === 1 && stat.size === 64
    && readFileSync(digest, 'utf8') === treeDigest(source);
}

function linkModules(entry: string, target: string) {
  const source = join(entry, 'node_modules');
  const now = new Date();
  utimesSync(join(entry, 'used'), now, now);
  if (inspect(target)) return;
  const result = spawnSync('cp', ['-al', source, target], {
    env: verificationEnvironment(), stdio: 'ignore', timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) {
    rmSync(target, { recursive: true, force: true });
    throw new Error('hardlink copy failed');
  }
}

function prepare(dir: string, root: string): string[] {
  const target = join(dir, 'node_modules');
  if (inspect(target) || inspect(join(dir, 'pnpm-lock.yaml')) || inspect(join(dir, 'yarn.lock'))) return [];
  const manifest = join(dir, 'package.json');
  const lockfile = join(dir, 'package-lock.json');
  if (!inspect(manifest)?.isFile() || !inspect(lockfile)?.isFile()) return [];
  const json = readFileSync(manifest);
  const reason = skipReason(json);
  if (reason) return [`Shared dependencies skipped (${reason})`];
  const config = join(dir, '.npmrc');
  const stat = inspect(config);
  if (stat && !stat.isFile()) return ['Shared dependencies skipped (non-regular .npmrc)'];
  const npmrc = stat ? readFileSync(config) : undefined;
  const lock = readFileSync(lockfile);
  const hash = createHash('sha256');
  if (npmrc) hash.update('.npmrc\0').update(createHash('sha256').update(npmrc).digest());
  const key = hash.update(lock).update(json)
    .update(process.versions.node.split('.')[0]!).update(process.platform).update(process.arch).digest('hex');
  const entry = join(root, key);
  const inputs = { json, lock, npmrc };
  if (!directory(entry)) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    fill(entry, inputs);
  }
  if (!verified(entry)) {
    rmSync(entry, { recursive: true, force: true });
    fill(entry, inputs);
    if (!verified(entry)) throw new Error('cache integrity check failed');
  }
  linkModules(entry, target);
  return [];
}

function warning(error: unknown): string {
  const reason = error instanceof Error && !(error instanceof SyntaxError) && !('code' in error) && !(error instanceof z.ZodError)
    ? error.message : 'filesystem or manifest error';
  return `Warning: shared dependencies unavailable (${reason})`;
}

export function prepareSharedDependencies(checkout: string, options: { cacheRoot?: string } = {}): string[] {
  if (process.env.TABANE_WORK_SHARED_DEPS === '0') return [];
  const lines: string[] = [];
  try {
    if (!isAbsolute(checkout) || !directory(checkout)) throw new Error('expected an absolute checkout directory');
    const root = resolve(options.cacheRoot ?? process.env.TABANE_WORK_SHARED_DEPS_DIR ?? join(defaultStateDir(), 'shared-deps'));
    if (directory(root)) prune(root);
    const children = readdirSync(checkout, { withFileTypes: true })
      .filter((item) => item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules')
      .map((item) => join(checkout, item.name));
    for (const dir of [checkout, ...children]) {
      try {
        lines.push(...prepare(dir, root));
      } catch (error) {
        lines.push(warning(error));
      }
    }
  } catch (error) {
    lines.push(warning(error));
  }
  return lines;
}
