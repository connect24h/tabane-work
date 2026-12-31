import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { z } from 'zod';
import { defaultStateDir } from '../config/local-config.ts';
import { ensurePrivateDirectory } from '../store/private-state.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { resolveExecutable } from './executable.ts';
import { gitLfsFilterArgs, GIT_INSPECTION_ENV, MAX_GIT_OUTPUT_BYTES, MAX_GIT_OUTPUT_MIB, SAFE_GIT_ARGS } from './git-safety.ts';

const gitObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'] as const;

/** A worker checkout bound to the git admin directory that the project repository registered for it. */
export interface TrustedWorktree {
  readonly path: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** Empty attribute source for inspection without LFS, when supported by Git. */
  readonly attrSource?: string | null;
  readonly inspectionConfig?: string;
}

/**
 * Binds the checkout to the registered admin directory. Inspection uses a private copy of its HEAD and index.
 */
export function openTrustedWorktree(repo: string, worktree: string): TrustedWorktree {
  const repoPath = realpathSync(repo);
  const path = realpathSync(worktree);
  if (path === repoPath) throw new Error('Expected a separate worktree belonging to the registered project.');
  const commonDir = realpathSync(git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  const attrSource = supportsAttrSource()
    ? gitObjectId.parse(git(repoPath, ['hash-object', '-t', 'tree', devNull]).trim())
    : null;
  const tree = { path, gitDir: registeredGitDir(commonDir, path), commonDir, attrSource };
  assertTrustedWorktree(tree);
  return { ...tree, inspectionConfig: inspectionConfig(repoPath) };
}

/** Repeated before every git call to narrow the window for swapping the files after the check. */
function assertTrustedWorktree({ path, gitDir, commonDir }: TrustedWorktree): void {
  const target = /^gitdir: (.+?)\r?\n?$/.exec(readRegularFile(join(path, '.git'), 'Worktree .git'))?.[1];
  if (target === undefined || realpathOrNull(resolve(path, target)) !== gitDir) {
    throw new Error('Worktree .git does not point to its registered git directory.');
  }
  if (!pointsToCheckout(gitDir, readRegularFile(join(gitDir, 'gitdir'), 'Worktree gitdir').trim(), path)) {
    throw new Error('Worktree git directory does not point back to the checkout.');
  }
  const common = readRegularFile(join(gitDir, 'commondir'), 'Worktree commondir').trim();
  if (realpathOrNull(resolve(gitDir, common)) !== commonDir) {
    throw new Error('Worktree commondir does not point to the project repository.');
  }
  for (const name of ['config', 'config.worktree']) {
    const stat = lstatSync(join(gitDir, name), { throwIfNoEntry: false });
    // The Claude Code sandbox leaves an empty regular file where it denied writes. It holds no settings.
    if (stat && !(stat.isFile() && stat.size === 0)) {
      throw new Error(`Worktree git directory must not contain ${name}.`);
    }
  }
}

function readRegularFile(path: string, label: string): string {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`${label} must be a regular file.`);
  return readFileSync(path, 'utf-8');
}

function pointsToCheckout(adminDir: string, recorded: string, worktree: string): boolean {
  return basename(recorded) === '.git' && realpathOrNull(dirname(resolve(adminDir, recorded))) === worktree;
}

function registeredGitDir(commonDir: string, worktree: string): string {
  const root = join(commonDir, 'worktrees');
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const adminDir = join(root, entry.name);
    if (pointsToCheckout(adminDir, readMetadata(adminDir, 'gitdir'), worktree)) return realpathSync(adminDir);
  }
  throw new Error('Worktree is not registered with the project repository.');
}

let attrSourceSupport: boolean | undefined;

function supportsAttrSource(): boolean {
  attrSourceSupport ??= attrSourceSupported(git('.', ['--version']));
  return attrSourceSupport;
}

/** Interprets `git --version`; the global `--attr-source` option first shipped in Git 2.41. */
export function attrSourceSupported(versionOutput: string): boolean {
  const version = /^git version (\d+)\.(\d+)/.exec(versionOutput.trim());
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > 2 || (major === 2 && minor >= 41);
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function readMetadata(dir: string, name: string): string {
  try {
    return readFileSync(join(dir, name), 'utf-8').trim();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function git(cwd: string, args: readonly string[]): string {
  return runGit(['-C', cwd], args, { acceptedStatuses: [0], env: gitEnvironment() }).toString('utf-8');
}

/** Only the variables tabane-work sets itself reach git; inherited GIT_* values could add config or helpers. */
function gitEnvironment(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  return { ...env, ...extra };
}

// The per-checkout files git needs for diff and listing. Everything else in the admin dir stays unread.
const SNAPSHOT_FILES = [['HEAD', true], ['index', false]] as const;
const SHARED_GIT_FILES = ['objects', 'refs', 'packed-refs', 'reftable', 'shallow'] as const;
const headSchema = z.string().regex(/^(?:ref: refs\/[^\s]+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/);

// Preserve repository format and working-tree comparison settings without loading configured commands.
const inspectionConfigKeys = /^(core\.(repositoryformatversion|filemode|symlinks|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|excludesfile|checkstat|trustctime)|extensions\.(objectformat|refstorage|preciousobjects))$/;
const configEscapes = { '\n': '\\n', '\t': '\\t', '\b': '\\b', '"': '\\"', '\\': '\\\\' } as const;

function inspectionConfig(repo: string): string {
  const settings = runGit(['-C', repo], ['config', '--null', '--get-regexp', inspectionConfigKeys.source], {
    acceptedStatuses: [0, 1], env: gitEnvironment({ GIT_CONFIG_NOSYSTEM: '1' }),
  }).toString('utf8');
  return settings.split('\0').filter(Boolean).map((entry) => {
    const end = entry.indexOf('\n');
    const key = end === -1 ? entry : entry.slice(0, end);
    if (!inspectionConfigKeys.test(key)) throw new Error('Unexpected worktree inspection config key.');
    const [section, name] = key.split('.');
    const value = end === -1 ? 'true' : entry.slice(end + 1);
    const escaped = value.replace(/[\n\t\b"\\]/g, (char) => configEscapes[char as keyof typeof configEscapes]);
    return `[${section}]\n\t${name} = "${escaped}"\n`;
  }).join('');
}

function linkSharedGitFiles(snapshot: string, commonDir: string): void {
  for (const name of SHARED_GIT_FILES) {
    const path = join(commonDir, name);
    if (lstatSync(path, { throwIfNoEntry: false })) symlinkSync(path, join(snapshot, name));
  }
  const exclude = join(commonDir, 'info', 'exclude');
  if (lstatSync(exclude, { throwIfNoEntry: false })) {
    mkdirSync(join(snapshot, 'info'));
    symlinkSync(exclude, join(snapshot, 'info', 'exclude'));
  }
}

/** Keep the common config outside the snapshot so checkout attributes can select only our LFS filter. */
function worktreeGitBytes(tree: TrustedWorktree, args: readonly string[], expectedStatus = 0): Buffer {
  assertTrustedWorktree(tree);
  const snapshot = mkdtempSync(join(tmpdir(), 'tabane-work-git-'));
  let lfsStorage: string | null = null;
  try {
    for (const [name, required] of SNAPSHOT_FILES) {
      const content = readOwnRegularFile(join(tree.gitDir, name), required);
      if (content === null) continue;
      if (name === 'HEAD') headSchema.parse(content.toString('utf-8'));
      writeFileSync(join(snapshot, name), content, { flag: 'wx', mode: 0o600 });
    }
    linkSharedGitFiles(snapshot, tree.commonDir);
    writeFileSync(join(snapshot, 'config'), tree.inspectionConfig ?? '', { flag: 'wx', mode: 0o600 });
    const executable = resolveExecutable('git');
    const lfs = gitLfsFilterArgs(executable);
    const location = [
      '-C', tree.path, `--git-dir=${snapshot}`, `--work-tree=${tree.path}`,
      '-c', `core.attributesFile=${devNull}`, ...lfs,
    ];
    if (lfs.length > 0) {
      // The clean filter writes the content it hashes. Workers can write the repository's own LFS storage (and plant
      // symlinks in it), so git-lfs gets an empty private directory that is removed with the snapshot.
      lfsStorage = mkdtempSync(join(inspectionScratchRoot(), 'lfs-'));
      location.push('-c', `lfs.storage=${lfsStorage}`);
    } else if (tree.attrSource) {
      location.push(`--attr-source=${tree.attrSource}`);
    }
    const env = gitEnvironment({
      ...GIT_INSPECTION_ENV, GIT_DIR: snapshot, GIT_WORK_TREE: tree.path,
    });
    // Index refreshes, if any, land in the discarded snapshot and are never written back.
    return runGit(location, args, { executable, acceptedStatuses: [expectedStatus], env });
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
    if (lfsStorage !== null) rmSync(lfsStorage, { recursive: true, force: true });
  }
}

/** On disk, not the small tmpfs: LFS files can be large. Private to tabane-work, so workers cannot plant links. */
function inspectionScratchRoot(): string {
  const root = join(defaultStateDir(), 'inspect');
  ensurePrivateDirectory(root);
  return root;
}

function worktreeGit(tree: TrustedWorktree, args: readonly string[], expectedStatus = 0): string {
  return worktreeGitBytes(tree, args, expectedStatus).toString('utf-8');
}

/** Reads a file once without following a symlink, so the checked file is the one copied. */
function readOwnRegularFile(path: string, required: boolean): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!required && error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error(`Worktree git file ${basename(path)} must be a regular file.`, { cause: error });
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Worktree git file ${basename(path)} must be a regular file.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface GitOptions {
  readonly executable?: string;
  readonly acceptedStatuses: readonly number[];
  readonly env: NodeJS.ProcessEnv;
}

function runGit(location: readonly string[], args: readonly string[], { executable = 'git', acceptedStatuses, env }: GitOptions): Buffer {
  const result = spawnSync(executable, [...SAFE_GIT_ARGS, '--no-optional-locks', '-c', 'core.quotePath=true', ...location, ...args], {
    maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 30_000, env,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') {
    throw new Error(`git ${args[0]} output exceeded ${MAX_GIT_OUTPUT_MIB} MiB`, { cause: result.error });
  }
  if (result.error) throw result.error;
  if (result.status === null || !acceptedStatuses.includes(result.status)) {
    throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr.toString('utf-8').trim()}`);
  }
  return result.stdout;
}

export function readWorktreeArchive(tree: TrustedWorktree) {
  const baseCommit = gitObjectId.parse(worktreeGit(tree, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']).trim());
  const index = worktreeGitBytes(tree, ['ls-files', '--stage', '-z']);
  // A gitlink only records a commit. A superproject patch cannot save files in an initialized submodule.
  for (let start = 0; start < index.length;) {
    const end = index.indexOf(0, start);
    if (end < 0) throw new Error('incomplete index listing');
    const entry = index.subarray(start, end);
    if (entry.subarray(0, 7).toString() === '160000 ') {
      const path = entry.subarray(entry.indexOf('\t') + 1);
      const fullPath = Buffer.concat([Buffer.from(`${tree.path}/`), path]);
      if (lstatSync(fullPath, { throwIfNoEntry: false })?.isDirectory() && readdirSync(fullPath).length > 0) {
        throw new Error('cannot archive a checkout with a populated submodule');
      }
    }
    start = end + 1;
  }
  const diff = [...diffFlags, '--binary', '--submodule=short', '--ignore-submodules=dirty', '--end-of-options', baseCommit, '--'];
  const changes = worktreeGitBytes(tree, ['diff', ...diff]);
  const staged = worktreeGitBytes(tree, ['diff', '--cached', ...diff]);
  // An archive follows the working ignore rules so newly ignored build output stays out of the archive.
  const untracked = worktreeGitBytes(tree, ['ls-files', '--others', '--exclude-standard', '-z']);
  return { baseCommit, changes, staged, untracked };
}

/** Uses the base recorded at dispatch; worker-writable run metadata is never consulted. */
export function implementationBase(project: ProjectRecord, task: TaskRecord, tree: TrustedWorktree): string {
  return gitObjectId.parse(task.baseCommit
    ?? worktreeGit(tree, ['merge-base', '--end-of-options', 'HEAD', project.defaultBranch]).trim());
}

/** Resolves the start commit before launch so the orchestrator, not the runner, owns it. */
export function resolveBaseCommit(repo: string, ref: string): string {
  return gitObjectId.parse(git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim());
}

export function latestReviewBase(project: ProjectRecord): string {
  const path = project.repoPath;
  const ref = git(path, ['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', project.defaultBranch]).trim();
  if (!ref.startsWith('refs/heads/')) return project.defaultBranch;
  const upstream = git(path, ['for-each-ref', '--format=%(upstream)', '--', ref]).trim();
  if (!upstream) return ref;

  const newer = spawnSync('git', [
    ...SAFE_GIT_ARGS, '-C', path, 'merge-base', '--is-ancestor', '--end-of-options', ref, upstream,
  ], { env: gitEnvironment(), maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 30_000 });
  return newer.status === 0 ? upstream : ref;
}

/** Beyond these, files that are new to the base cannot be reviewed, so inspection fails closed. */
export const MAX_UNTRACKED_FILES = 1000;
export const MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;

const gitignoreEntry = /^(?:100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t((?:[^\n\r]*\/)?\.gitignore)$/;

/**
 * Lists files that are not tracked, honouring only the ignore rules committed in the base. The checkout's own
 * `.gitignore` files, `info/exclude` and `core.excludesFile` are never read, because the worker can edit them.
 */
function untrackedPaths(tree: TrustedWorktree, base: string, enforceLimits = true): readonly string[] {
  const scratch = mkdtempSync(join(tmpdir(), 'tabane-work-exclude-'));
  let paths: string[];
  try {
    const rules = join(scratch, 'exclude');
    writeFileSync(rules, baseIgnoreRules(tree, base), { flag: 'wx', mode: 0o600 });
    paths = worktreeGit(tree, ['ls-files', '--others', `--exclude-from=${rules}`, '-z']).split('\0').filter(Boolean);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (enforceLimits) assertReviewable(tree, paths);
  return paths;
}

/** Every `.gitignore` of the base tree, parents before children so that deeper rules take precedence. */
function baseIgnoreRules(tree: TrustedWorktree, base: string): string {
  const listing = worktreeGit(tree, ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', gitObjectId.parse(base)]);
  const files = listing.split('\0').flatMap((line) => {
    const match = gitignoreEntry.exec(line);
    return match ? [{ blob: match[1]!, dir: posix.dirname(match[2]!) }] : [];
  });
  const depth = (dir: string) => (dir === '.' ? 0 : dir.split('/').length);
  files.sort((a, b) => depth(a.dir) - depth(b.dir) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  return files.flatMap(({ blob, dir }) => worktreeGit(tree, ['cat-file', 'blob', blob]).split('\n')
    .flatMap((line) => rebaseIgnorePattern(dir === '.' ? '' : dir, line) ?? [])).join('\n') + '\n';
}

/**
 * Rewrites one line of `<dir>/.gitignore` so that it means the same from the top level, as `--exclude-from`
 * patterns do. Patterns with an inner slash are anchored to `<dir>`; others match at any depth below it.
 */
export function rebaseIgnorePattern(dir: string, rawLine: string): string | null {
  if (dir === '') return rawLine;
  const line = trimTrailingSpaces(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
  if (line === '' || line.startsWith('#')) return null;
  const negated = line.startsWith('!');
  const body = negated ? line.slice(1) : line;
  if (body === '') return null;
  const prefix = dir.replace(/[\\*?[\]]/g, '\\$&');
  const anchored = body.replace(/\/$/, '').includes('/');
  const rebased = anchored ? `/${prefix}${body.startsWith('/') ? '' : '/'}${body}` : `/${prefix}/**/${body}`;
  return negated ? `!${rebased}` : rebased;
}

/** Git drops trailing spaces unless a backslash escapes them. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let escapes = 0;
    while (end - 2 - escapes >= 0 && line[end - 2 - escapes] === '\\') escapes += 1;
    if (escapes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

/** Fails closed instead of building a patch that is too large to review or that hides a nested repository. */
function assertReviewable(tree: TrustedWorktree, paths: readonly string[]): void {
  if (paths.length > MAX_UNTRACKED_FILES) {
    throw new Error(`untracked files exceed the review limit of ${MAX_UNTRACKED_FILES} files (${paths.length} found)`);
  }
  let bytes = 0;
  for (const file of paths) {
    const stat = lstatSync(join(tree.path, file), { throwIfNoEntry: false });
    if (stat?.isDirectory()) throw new Error('an untracked nested repository cannot be reviewed');
    bytes += stat?.size ?? 0;
  }
  if (bytes > MAX_UNTRACKED_BYTES) {
    throw new Error(`untracked files exceed the review limit of ${MAX_UNTRACKED_BYTES / (1024 * 1024)} MiB`);
  }
}

const sensitiveUntrackedName = /^(?:\.env|id_|credentials)|\.(?:pem|key)$/i;

export function readWorktreePatch(tree: TrustedWorktree, base: string, options: { readonly forReview?: boolean; readonly requireComplete?: boolean } = {}): string {
  const commit = gitObjectId.parse(base);
  const paths = untrackedPaths(tree, commit);
  // Reviewers only need binary change markers. Encoding binary payloads can exhaust the Git output budget.
  const flags = options.forReview ? diffFlags : [...diffFlags, '--binary'];
  const tracked = worktreeGit(tree, ['diff', ...flags, '--ignore-submodules=all', '--end-of-options', commit, '--']);
  const patches = [tracked];
  let bytes = Buffer.byteLength(tracked);
  for (const file of paths) {
    if (file.split('/').some((name) => sensitiveUntrackedName.test(name))) {
      if (options.requireComplete) throw new Error('Incomplete review patch');
      continue;
    }
    const patch = worktreeGit(tree, ['diff', '--no-index', ...flags, '--', devNull, file], 1);
    bytes += Buffer.byteLength(patch);
    if (bytes > MAX_GIT_OUTPUT_BYTES) {
      throw new Error(`worktree patch exceeds the review limit of ${MAX_GIT_OUTPUT_MIB} MiB`);
    }
    patches.push(patch);
  }
  return patches.join('');
}

function changedTrackedPaths(tree: TrustedWorktree, base: string, staged = false): readonly string[] {
  return worktreeGit(tree, [
    'diff', ...(staged ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--name-only', '-z',
    '--end-of-options', gitObjectId.parse(base), '--',
  ]).split('\0').filter(Boolean);
}

/** Counts changed and new files; a change that only adds files is never empty. Fails closed past the limits. */
export function readWorktreeDiffStat(tree: TrustedWorktree, base: string): string {
  const count = new Set([...changedTrackedPaths(tree, base), ...untrackedPaths(tree, base)]).size;
  return count === 0 ? '' : `${count} files changed`;
}

/** A single untracked regular file at the given path may be a disposable runner input. */
export function worktreeHasChanges(tree: TrustedWorktree, runnerInput?: string): boolean {
  const head = worktreeGit(tree, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']).trim();
  // The index can still hold changes when the working files match HEAD.
  if (changedTrackedPaths(tree, head).length > 0 || changedTrackedPaths(tree, head, true).length > 0) return true;
  const untracked = untrackedPaths(tree, head, false);
  if (untracked.length === 0) return false;
  if (runnerInput === undefined || untracked.length !== 1 || untracked[0] !== runnerInput) return true;
  return lstatSync(join(tree.path, runnerInput), { throwIfNoEntry: false })?.isFile() !== true;
}

/** Removes a checkout from the project repository so Git does not run inside it. */
export function removeWorktree(repo: string, tree: TrustedWorktree): void {
  git(repo, ['worktree', 'remove', '--force', '--', tree.path]);
}

export function branchExists(repo: string, branch: string): boolean {
  return spawnSync('git', [...SAFE_GIT_ARGS, '-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    env: gitEnvironment(), maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 30_000,
  }).status === 0;
}

/** True when every commit of the branch is already contained in the target ref. */
export function branchMergedInto(repo: string, branch: string, target: string): boolean {
  const result = spawnSync('git', [
    ...SAFE_GIT_ARGS, '-C', repo, 'merge-base', '--is-ancestor', '--end-of-options', `refs/heads/${branch}`, target,
  ], { env: gitEnvironment(), maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 30_000 });
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error(`git merge-base failed (${result.status})`);
}

export function deleteBranch(repo: string, branch: string): void {
  git(repo, ['branch', '-D', '--', branch]);
}
