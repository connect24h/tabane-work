import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, rmdirSync, unlinkSync, type BigIntStats,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { temporaryDirectory } from './temporary-dirs.ts';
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

/** The cache folder for launched processes, or undefined when `TABANE_WORK_CACHE=0`. */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  if (env.TABANE_WORK_CACHE === '0') return undefined;
  const configured = env.TABANE_WORK_CACHE_DIR;
  if (!configured) return join(home, '.cache', 'tabane-work');
  if (!isAbsolute(configured)) throw new Error('TABANE_WORK_CACHE_DIR must be an absolute path.');
  return resolve(configured);
}

/**
 * Variables that move caches off the system temporary directory, which is often a small memory-backed filesystem.
 * Prisma and other tools follow XDG_CACHE_HOME; a sandboxed worker cannot write to the user's own cache home.
 */
export function cachePaths(
  scope: CacheScope, root: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir(),
): NodeJS.ProcessEnv {
  const dir = join(root, scope);
  if (scope !== 'worker') return { NODE_COMPILE_CACHE: join(dir, 'node-compile-cache') };
  // A sandboxed command can write to the worker folder, and the worker's own launcher runs outside the sandbox.
  // It must not load compiled code from there, so workers run without a compile cache (this overrides an
  // inherited NODE_COMPILE_CACHE).
  const paths: NodeJS.ProcessEnv = { NODE_DISABLE_COMPILE_CACHE: '1' };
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
  for (const name of ['NODE_COMPILE_CACHE', 'XDG_CACHE_HOME']) {
    const path = paths[name];
    if (path !== undefined) ensurePrivateDirectory(path);
  }
  return paths;
}

/** Adds the cache variables to `env`. A worker also loses an inherited compile cache, which a sandboxed command might be able to write. */
export function withCacheEnvironment(
  scope: CacheScope, env: NodeJS.ProcessEnv = process.env, home: string = homedir(),
): NodeJS.ProcessEnv {
  const added = cacheEnvironment(scope, env, home);
  const merged = { ...env, ...added };
  // Only the launcher can assign the private per-run folder. Never expose a shared writable root.
  if (scope === 'worker') delete merged.TMPDIR;
  if (scope === 'worker' && added.NODE_DISABLE_COMPILE_CACHE !== undefined) delete merged.NODE_COMPILE_CACHE;
  return merged;
}

export interface CachedFile {
  /** Path below the scope folder, with `/` between the names. */
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

// A worker can replace a folder in its tree with a link at any moment, so a path that was listed earlier may lead
// outside the tree by the time it is used. Each folder is therefore opened without following links, and its entries
// are reached through the open descriptor, which stays on that folder whatever happens to its name.
const FD_ROOT = '/proc/self/fd';

/** Whether folders can be pinned by descriptor. Without it, only the folder that workers cannot write to is pruned. */
export function canPinDirectories(): boolean {
  return existsSync(FD_ROOT);
}

interface PinnedDirectory {
  readonly base: string;
  readonly names: readonly string[];
  close(): void;
}

/** Opens one folder for listing, or returns undefined if it is a link, unreadable or gone; the rest of the tree is still handled. */
function pinDirectory(path: string): PinnedDirectory | undefined {
  if (!canPinDirectories()) {
    try {
      return lstatSync(path).isDirectory() ? { base: path, names: readdirSync(path), close: () => undefined } : undefined;
    } catch {
      return undefined;
    }
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const base = `${FD_ROOT}/${fd}`;
    const pinned = fd;
    return { base, names: readdirSync(base), close: () => closeSync(pinned) };
  } catch {
    if (fd !== undefined) closeSync(fd);
    return undefined;
  }
}

/** Lists everything below `dir` that is not a directory, without following links. */
export function listCacheFiles(dir: string, prefix = '', found: CachedFile[] = []): CachedFile[] {
  const pinned = pinDirectory(dir);
  if (!pinned) return found;
  try {
    for (const name of pinned.names) {
      const child = `${pinned.base}/${name}`;
      try {
        const stat = lstatSync(child, { throwIfNoEntry: false });
        if (stat?.isDirectory()) listCacheFiles(child, `${prefix}${name}/`, found);
        else if (stat) found.push({ path: prefix + name, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // One unreadable entry must not stop the limits from applying to the rest.
      }
    }
  } finally {
    pinned.close();
  }
  return found;
}

/**
 * Removes the listed files and only directories emptied by these removals. `dir` itself stays: running processes
 * may still use it. The tree is walked again, so a folder that became a link since the listing is not entered.
 */
export function removeCacheFiles(dir: string, doomed: ReadonlyMap<string, number>, prefix = ''): PruneResult {
  if (doomed.size === 0) return { files: 0, bytes: 0 };
  return removeEntries(dir, prefix, { doomed, removeEmpty: false });
}

function removeEntries(
  dir: string, prefix: string, options: { doomed: ReadonlyMap<string, number>; removeEmpty: boolean },
): PruneResult {
  const { doomed, removeEmpty } = options;
  const pinned = pinDirectory(dir);
  let files = 0;
  let bytes = 0;
  if (!pinned) return { files, bytes };
  try {
    for (const name of pinned.names) {
      const child = `${pinned.base}/${name}`;
      const path = prefix + name;
      try {
        if (lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) {
          const below = removeEntries(child, `${path}/`, options);
          files += below.files;
          bytes += below.bytes;
          // Fails on a folder that is not empty, and on a link that took its place.
          if (removeEmpty || below.files > 0) rmdirSync(child);
        } else if (doomed.has(path)) {
          // Removes a link itself, never what it points to.
          unlinkSync(child);
          files += 1;
          bytes += doomed.get(path) ?? 0;
        }
      } catch {
        // Not empty, already gone or not permitted.
      }
    }
  } finally {
    pinned.close();
  }
  return { files, bytes };
}

/**
 * Removes `dir` and everything below it, reaching every entry through open descriptors. Returns false, leaving the
 * rest for a later attempt, if folders cannot be pinned, `accept` rejects the opened folder or something is left.
 */
export function removeCacheTree(dir: string, accept: (stat: BigIntStats) => boolean): boolean {
  if (!canPinDirectories()) return false;
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (!accept(fstatSync(fd, { bigint: true }))) return false;
    // The trailing dot reopens the pinned folder itself; the descriptor's own entry is a link and would be refused.
    const pinned = `${FD_ROOT}/${fd}/.`;
    const doomed = new Map(listCacheFiles(pinned).map((file) => [file.path, file.size]));
    removeEntries(pinned, '', { doomed, removeEmpty: true });
    // Fails if anything is left, and on a link that took the folder's place.
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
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

  // Sandboxed workers write to their folder, so it is pruned only where its folders can be pinned.
  const dirs = SCOPES.filter((scope) => scope === 'verify' || canPinDirectories())
    .map((scope) => join(root, scope)).filter(scopeDirectory);
  // Verification tools such as tsx still cache under TMPDIR. Worker runs have their own lifecycle.
  const verify = temporaryDirectory('verify', false, env);
  if (verify && !dirs.includes(verify)) dirs.push(verify);
  const files = dirs.flatMap((dir) => listCacheFiles(dir).map((file) => ({ ...file, dir })));
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let total = files.reduce((sum, file) => sum + file.size, 0);
  const doomed = new Map(dirs.map((dir) => [dir, new Map<string, number>()]));
  for (const file of files) {
    const age = now - file.mtimeMs;
    const tooOld = maxAgeMs > 0 && age > maxAgeMs;
    const tooMuch = maxBytes > 0 && total > maxBytes && age > HOUR_MS;
    if (!tooOld && !tooMuch) continue;
    doomed.get(file.dir)?.set(file.path, file.size);
    total -= file.size;
  }
  const removed = dirs.map((dir) => removeCacheFiles(dir, doomed.get(dir) ?? new Map()));
  return { files: removed.reduce((sum, r) => sum + r.files, 0), bytes: removed.reduce((sum, r) => sum + r.bytes, 0) };
}
