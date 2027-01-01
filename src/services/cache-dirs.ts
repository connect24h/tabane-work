import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ensurePrivateDirectory } from '../store/private-state.ts';

/**
 * Sandboxed agents (`worker`) and unsandboxed verification (`verify`) keep separate folders, so that a worker
 * cannot leave compiled code for a verification run to load.
 */
export type CacheScope = 'worker' | 'verify';
const SCOPES: readonly CacheScope[] = ['worker', 'verify'];

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_MAX_AGE_DAYS = 7;
const DEFAULT_MAX_GB = 2;

/** The folder for temporary files and caches of launched processes, or undefined when `TABANE_WORK_CACHE=0`. */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  if (env.TABANE_WORK_CACHE === '0') return undefined;
  const configured = env.TABANE_WORK_CACHE_DIR;
  if (!configured) return join(home, '.cache', 'tabane-work');
  if (!isAbsolute(configured)) throw new Error('TABANE_WORK_CACHE_DIR must be an absolute path.');
  return resolve(configured);
}

/**
 * Variables that move caches off the system temporary directory, which is often a small memory-backed filesystem.
 * Node's compile cache and tsx default to the temporary directory, and tsx has no setting of its own, so TMPDIR moves too.
 * Prisma and other tools follow XDG_CACHE_HOME; a sandboxed worker cannot write to the user's own cache home.
 */
export function cachePaths(
  scope: CacheScope, root: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir(),
): NodeJS.ProcessEnv {
  const dir = join(root, scope);
  const paths: NodeJS.ProcessEnv = { TMPDIR: dir, NODE_COMPILE_CACHE: join(dir, 'node-compile-cache') };
  if (scope !== 'worker') return paths;
  paths.XDG_CACHE_HOME = join(dir, 'xdg-cache');
  // Playwright looks for installed browsers in the cache home, so keep it on the user's own.
  if (!env.PLAYWRIGHT_BROWSERS_PATH) paths.PLAYWRIGHT_BROWSERS_PATH = join(home, '.cache', 'ms-playwright');
  return paths;
}

function scopeDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('The cache folder must be a directory, not a link or a file.');
  return stat !== undefined;
}

/** Creates the folders and returns the variables to add to a launched process. Empty when turned off. */
export function cacheEnvironment(
  scope: CacheScope, env: NodeJS.ProcessEnv = process.env, home: string = homedir(),
): NodeJS.ProcessEnv {
  const root = cacheRoot(env, home);
  if (root === undefined) return {};
  const paths = cachePaths(scope, root, env, home);
  scopeDirectory(join(root, scope));
  for (const name of ['TMPDIR', 'NODE_COMPILE_CACHE', 'XDG_CACHE_HOME']) {
    const path = paths[name];
    if (path !== undefined) ensurePrivateDirectory(path);
  }
  return paths;
}

interface CachedFile {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

/** Lists everything that is not a directory, without following links. */
function listFiles(dir: string, found: CachedFile[]): void {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      listFiles(path, found);
      continue;
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) found.push({ path, mtimeMs: stat.mtimeMs, size: stat.size });
  }
}

/** Removes directories left empty, deepest first. `dir` itself stays: running processes use it as TMPDIR. */
function removeEmptyDirectories(dir: string): void {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const path = join(dir, item.name);
    removeEmptyDirectories(path);
    try {
      rmdirSync(path);
    } catch {
      // Not empty, or already gone.
    }
  }
}

function limit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Expected a number, got "${raw}".`);
  return Math.max(0, value);
}

export interface PruneResult {
  readonly files: number;
  readonly bytes: number;
}

/**
 * Removes files older than `TABANE_WORK_CACHE_MAX_AGE_DAYS` (default 7), then the oldest ones until the rest fits
 * `TABANE_WORK_CACHE_MAX_GB` (default 2). 0 turns a limit off. Files of the last hour are never removed for size,
 * because a running process may still need them.
 */
export function pruneCache(
  options: { readonly env?: NodeJS.ProcessEnv; readonly home?: string; readonly now?: number } = {},
): PruneResult {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const root = cacheRoot(env, options.home);
  if (root === undefined) return { files: 0, bytes: 0 };
  const maxAgeMs = limit(env.TABANE_WORK_CACHE_MAX_AGE_DAYS, DEFAULT_MAX_AGE_DAYS) * 24 * HOUR_MS;
  const maxBytes = limit(env.TABANE_WORK_CACHE_MAX_GB, DEFAULT_MAX_GB) * 1024 ** 3;

  const dirs = SCOPES.map((scope) => join(root, scope)).filter(scopeDirectory);
  const files: CachedFile[] = [];
  for (const dir of dirs) listFiles(dir, files);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let total = files.reduce((sum, file) => sum + file.size, 0);
  let removedFiles = 0;
  let removedBytes = 0;
  for (const file of files) {
    const age = now - file.mtimeMs;
    const tooOld = maxAgeMs > 0 && age > maxAgeMs;
    const tooMuch = maxBytes > 0 && total > maxBytes && age > HOUR_MS;
    if (!tooOld && !tooMuch) continue;
    try {
      unlinkSync(file.path);
    } catch {
      continue;
    }
    total -= file.size;
    removedFiles += 1;
    removedBytes += file.size;
  }
  for (const dir of dirs) removeEmptyDirectories(dir);
  return { files: removedFiles, bytes: removedBytes };
}
