import {
  chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, opendirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { terminalSafe } from '../render/terminal-text.ts';
import { writePrivateState } from '../store/private-state.ts';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 32;
const MAX_METADATA_BYTES = 1024 * 1024;
const MARKER = '.tabane-work-sibling-copy';
const excluded = new Set(['.git', 'node_modules']);
const localRunnerFiles = new Set(['base', 'branch', 'exit', 'job.json', 'pid', 'result.md', 'state', 'worktree']);
const dependencies = z.record(z.string(), z.string()).optional();
const packageJson = z.object({ dependencies, devDependencies: dependencies, optionalDependencies: dependencies });
const relativePath = z.string().max(4096).refine((path) => {
  const parts = path.split('/');
  return parts.length <= MAX_DEPTH && !/[\\\0]/u.test(path)
    && parts.every((part) => part !== '' && !part.startsWith('.') && !excluded.has(part));
});
const copyRegistry = z.strictObject({ version: z.literal(1), paths: z.array(relativePath) });

function inside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function overlaps(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}

function readText(path: string): string | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_METADATA_BYTES) throw new Error('expected a small regular file');
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

function reason(error: unknown): string {
  if (error instanceof Error && 'code' in error) return String(error.code);
  if (error instanceof SyntaxError || error instanceof z.ZodError) return 'invalid dependency metadata';
  return error instanceof Error ? error.message : 'unexpected error';
}

function registryPath(checkout: string): string {
  return join(dirname(checkout), `.${basename(checkout)}-sibling-deps.json`);
}

function registeredCopies(checkout: string): string[] {
  const data = readText(registryPath(checkout));
  return data === undefined ? [] : copyRegistry.parse(JSON.parse(data)).paths;
}

function dependencyPaths(repo: string, warnings: string[]): string[] {
  return [...dependencySpecs(repo, warnings).keys()].sort();
}

/** Maps each sibling path to the package name that must be declared in its package.json. */
function dependencySpecs(repo: string, warnings: string[]): Map<string, string> {
  const manifest = readText(join(repo, 'package.json'));
  if (manifest === undefined) return new Map();
  const { dependencies, devDependencies, optionalDependencies } = packageJson.parse(JSON.parse(manifest));
  const paths = new Map<string, string>();
  for (const [name, spec] of [dependencies, devDependencies, optionalDependencies].flatMap((deps) => Object.entries(deps ?? {}))) {
    const match = /^(?:file|link):(.*)$/su.exec(spec)?.[1];
    if (match === undefined || (!match.startsWith('..') && !isAbsolute(match))) continue;
    const parsed = relativePath.safeParse(match.slice(3));
    if (match.startsWith('../') && parsed.success) paths.set(parsed.data, name);
    else warnings.push(`Skipped sibling dependency ${terminalSafe(spec)}: expected file:../ or link:../ followed by a relative path without hidden parts`);
  }
  return paths;
}

const packageName = z.object({ name: z.string() });

/** Only a real npm package whose name matches the dependency key may be copied. */
function requirePackage(source: string, name: string): void {
  const manifest = readText(join(source, 'package.json'));
  if (manifest === undefined || packageName.safeParse(JSON.parse(manifest)).data?.name !== name) {
    throw new Error('source is not the npm package named by the dependency');
  }
}

export function declaresSiblingFileDeps(repo: string): boolean {
  const warnings: string[] = [];
  return dependencyPaths(repo, warnings).length > 0 || warnings.length > 0;
}

function sourceDirectory(repo: string, checkout: string, path: string): string {
  const parent = dirname(repo);
  if (dirname(parent) === parent) throw new Error('project parent is the filesystem root');
  let source = parent;
  for (const part of path.split('/')) {
    source = realpathSync(join(source, part));
    if (source === parent || !inside(parent, source)) throw new Error('source escapes the project parent');
  }
  // A plain name may still resolve into a hidden directory (credentials, state, pardev checkouts) through a symlink.
  if (relative(parent, source).split(sep).some((part) => part.startsWith('.'))) {
    throw new Error('source resolves into a hidden directory');
  }
  if (overlaps(repo, source) || overlaps(dirname(checkout), source)) {
    throw new Error('source must stay outside the project and run directories');
  }
  if (!lstatSync(source).isDirectory()) throw new Error('source must be a directory');
  return source;
}

function destination(checkout: string, path: string, createParents = false): string {
  const target = join(dirname(checkout), path);
  const parts = path.split('/');
  if (overlaps(checkout, target) || overlaps(registryPath(checkout), target)
    || (basename(checkout) === 'worktree-checkout' && localRunnerFiles.has(parts[0]!))) {
    throw new Error('destination conflicts with the checkout or its metadata');
  }
  let parent = dirname(checkout);
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info) {
      if (!info.isDirectory()) throw new Error('destination parent must be a real directory');
    } else if (createParents) mkdirSync(parent, { mode: 0o700 });
  }
  return target;
}

function safeCheckoutParent(repo: string, checkout: string): boolean {
  const parent = dirname(checkout);
  return !inside(repo, parent) && parent !== dirname(repo);
}

function marker(checkout: string, path: string): string {
  return JSON.stringify([basename(checkout), path]);
}

function isManaged(target: string, checkout: string, path: string): boolean {
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
  const file = join(target, MARKER);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  return readText(file) === marker(checkout, path);
}

function removeCopy(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    rmSync(path, { force: true });
    return;
  }
  // Deleting entries only requires directory write permission. Leave files and link targets alone.
  // Change the mode through a descriptor of the directory itself, and stop if the path was swapped meanwhile.
  const before = lstatSync(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('copy changed while it was being removed');
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  const names = readdirSync(path);
  for (const name of names) {
    if (name !== MARKER) removeCopy(join(path, name));
  }
  if (names.includes(MARKER)) removeCopy(join(path, MARKER));
  const after = lstatSync(path);
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
    throw new Error('copy changed while it was being removed');
  }
  rmdirSync(path);
}

function copyDirectory(
  source: string, target: string, budget: { bytes: number; entries: number; depth: number },
): void {
  if (budget.depth >= MAX_DEPTH) throw new Error(`source exceeds the maximum depth of ${MAX_DEPTH}`);
  const entries = opendirSync(source);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      // The library's own node_modules resolves its imports from the copy; .git is history only.
      if (entry.name === '.git') continue;
      // npm keeps links to package executables there. Imports never resolve through them, and a link is not copied.
      if (entry.name === '.bin' && basename(source) === 'node_modules') continue;
      if (++budget.entries > MAX_ENTRIES) throw new Error(`source exceeds ${MAX_ENTRIES} entries`);
      const path = join(source, entry.name);
      const dest = join(target, entry.name);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        mkdirSync(dest, { mode: 0o700 });
        budget.depth += 1;
        copyDirectory(path, dest, budget);
        budget.depth -= 1;
        chmodSync(dest, 0o555);
      } else if (info.isFile()) {
        budget.bytes += info.size;
        if (budget.bytes > MAX_BYTES) throw new Error('source exceeds 200 MiB');
        copyFileSync(path, dest, constants.COPYFILE_EXCL);
        chmodSync(dest, 0o444);
      } else {
        throw new Error('source contains a symlink or special file');
      }
    }
  } finally {
    entries.closeSync();
  }
}

function publishCopy(source: string, checkout: string, path: string): void {
  const target = destination(checkout, path, true);
  if (lstatSync(target, { throwIfNoEntry: false }) && !isManaged(target, checkout, path)) {
    throw new Error('destination already exists and has no copy marker for this checkout');
  }
  // A read-only directory can be renamed within its parent without updating its '..' entry.
  const stage = mkdtempSync(join(dirname(target), '.sibling-copy-'));
  try {
    copyDirectory(source, stage, { bytes: 0, entries: 0, depth: 0 });
    writeFileSync(join(stage, MARKER), marker(checkout, path), { flag: 'wx', mode: 0o444 });
    chmodSync(join(stage, MARKER), 0o444);
    if (isManaged(target, checkout, path)) removeCopy(target);
    // Reserve the destination exclusively before renaming so an existing directory stays in place.
    mkdirSync(target, { mode: 0o700 });
    try {
      chmodSync(stage, 0o555);
      renameSync(stage, target);
    } catch (error) {
      rmdirSync(target);
      throw error;
    }
  } finally {
    if (lstatSync(stage, { throwIfNoEntry: false })) removeCopy(stage);
  }
}

function removeManagedCopy(repo: string, checkout: string, path: string): void {
  const target = destination(checkout, path);
  if (!overlaps(repo, target) && isManaged(target, checkout, path)) removeCopy(target);
}

function refreshCopy(repo: string, checkout: string, path: string, name: string): void {
  const target = destination(checkout, path);
  if (overlaps(repo, target)) throw new Error('destination conflicts with the project repo');
  try {
    const source = sourceDirectory(repo, checkout, path);
    requirePackage(source, name);
    publishCopy(source, checkout, path);
  } catch (error) {
    removeManagedCopy(repo, checkout, path);
    throw error;
  }
}

/** The registered project's manifest controls which host files enter a worker's checkout. */
export function prepareSiblingFileDeps(repo: string, checkout: string): string[] {
  const warnings: string[] = [];
  try {
    repo = realpathSync(repo);
    checkout = realpathSync(checkout);
    const specs = dependencySpecs(repo, warnings);
    const paths = [...specs.keys()].sort();
    if (!safeCheckoutParent(repo, checkout)) {
      if (paths.length > 0) throw new Error('checkout needs a separate run directory');
      return warnings;
    }
    const previous = registeredCopies(checkout);
    if (paths.length === 0 && previous.length === 0) return warnings;
    const current = new Set(paths);
    for (const path of previous) {
      if (current.has(path)) continue;
      try {
        removeManagedCopy(repo, checkout, path);
      } catch (error) {
        warnings.push(`Could not remove old sibling dependency ${terminalSafe(path)}: ${reason(error)}`);
        current.add(path);
      }
    }
    const data = JSON.stringify({ version: 1, paths: [...current] });
    if (Buffer.byteLength(data) > MAX_METADATA_BYTES) throw new Error('too many sibling dependencies');
    writePrivateState(registryPath(checkout), data);
    const copied: string[] = [];
    for (const path of paths) {
      if (copied.some((parent) => path.startsWith(`${parent}/`))) continue;
      try {
        refreshCopy(repo, checkout, path, specs.get(path)!);
        copied.push(path);
      } catch (error) {
        warnings.push(`Skipped sibling dependency ${terminalSafe(path)}: ${reason(error)}`);
      }
    }
  } catch (error) {
    warnings.push(`Could not prepare sibling dependencies: ${reason(error)}`);
  }
  return warnings;
}

/** Includes only marked copies so cleanup can also protect archive destinations. */
export function siblingFileDepCopies(repo: string, checkout: string): string[] {
  repo = realpathSync(repo);
  if (!safeCheckoutParent(repo, checkout)) return [];
  const paths: string[] = [];
  for (const path of registeredCopies(checkout)) {
    let target: string;
    try {
      target = destination(checkout, path);
    } catch {
      continue; // A worker may have replaced a parent with something we cannot traverse.
    }
    if (!overlaps(repo, target) && isManaged(target, checkout, path)) paths.push(target);
  }
  return paths;
}

export function removeSiblingFileDeps(repo: string, checkout: string): void {
  if (!safeCheckoutParent(realpathSync(repo), checkout)) return;
  for (const target of siblingFileDepCopies(repo, checkout)) removeCopy(target);
  rmSync(registryPath(checkout), { force: true });
}
