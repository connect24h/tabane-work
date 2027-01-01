import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { objectIdSchema, siteAttemptIdSchema, type SiteClaim } from '../store/site-attempts.ts';
import { siteIdSchema } from '../store/sites.ts';
import { resolveExecutable } from './executable.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { openTrustedWorktree, type TrustedWorktree } from './pardev-worktree.ts';
import { runSiteProcess } from './site-process.ts';

const GIT_TIMEOUT_MS = 120_000;
export { objectIdSchema };

interface PushIdentity {
  readonly siteId: string;
  readonly taskId: number;
  readonly attemptId: string;
}

export function siteBranch({ siteId, taskId, attemptId }: PushIdentity): string {
  if (!siteIdSchema.safeParse(siteId).success || !Number.isSafeInteger(taskId) || taskId < 1
    || !siteAttemptIdSchema.safeParse(attemptId).success) {
    throw new Error('Invalid site push refspec identity.');
  }
  return `tw/${siteId}/${taskId}-${attemptId}`;
}

/** The only caller-provided push argument is the single exact refspec. */
export function assertSitePushRefspec(identity: PushIdentity, args: readonly string[]): void {
  if (args.length !== 1 || args[0] !== `HEAD:refs/heads/${siteBranch(identity)}`) {
    throw new Error('Invalid site push refspec.');
  }
}

interface GitLocation {
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly tree?: TrustedWorktree;
}

interface Checkout extends TrustedWorktree {
  readonly repoPath: string;
  readonly base: string;
}

interface CheckoutRequest extends PushIdentity {
  readonly repoPath: string;
  readonly projectId: string;
  readonly reviewedWork?: SiteClaim['task']['reviewedWork'];
  readonly workDir: string;
  readonly signal: AbortSignal;
  readonly onCleanupFailure: () => void;
}

async function git(location: GitLocation, args: readonly string[], expected = 0): Promise<string> {
  const { cwd, signal, tree } = location;
  const pin = tree === undefined ? [] : [`--git-dir=${tree.gitDir}`, `--work-tree=${tree.path}`];
  const result = await runSiteProcess(resolveExecutable('git'), [...SAFE_GIT_ARGS, ...pin, ...args], {
    cwd, signal, timeoutMs: GIT_TIMEOUT_MS, capture: true,
  });
  if (result.code !== expected) throw new Error(`Site git ${args[0]} failed.`);
  return result.stdout.replace(/\r?\n$/, '');
}

async function reviewedBase(location: GitLocation, tip: string, expected: string): Promise<string> {
  if (tip !== expected) throw new Error('Site work no longer matches the reviewed commit.');
  const [, parent, extra] = (await git(location, ['rev-list', '--parents', '-n', '1', tip])).split(' ');
  if (extra !== undefined) throw new Error('Reviewed site work must have one parent.');
  return objectIdSchema.parse(parent);
}

async function addCheckout(request: CheckoutRequest, path: string): Promise<Checkout> {
  const { repoPath, projectId, attemptId, signal, reviewedWork } = request;
  const location = { cwd: repoPath, signal };
  if (await git(location, ['rev-parse', '--show-toplevel']) !== repoPath) {
    throw new Error('Site project must map to the repository root.');
  }
  const source = reviewedWork
    ? `refs/heads/${siteBranch({ ...reviewedWork, taskId: request.taskId })}`
    : `refs/heads/tw/base/${projectId}`;
  // Unique per checkout, so runs of the same attempt neither reject nor delete each other's fetch.
  const scratchRef = `refs/tabane-work/site-attempts/${attemptId}-${randomUUID()}`;
  await git(location, ['check-ref-format', source]);
  try {
    await git(location, ['fetch', '--no-tags', '--no-prune', '--no-auto-maintenance', '--no-recurse-submodules',
      '--no-write-fetch-head', '--refmap=', 'origin', `${source}:${scratchRef}`]);
    const tip = objectIdSchema.parse(await git(location, ['rev-parse', '--verify', `${scratchRef}^{commit}`]));
    const base = reviewedWork ? await reviewedBase(location, tip, reviewedWork.commit) : tip;
    await git(location, ['worktree', 'add', '--detach', '--', path, base]);
    const checkout = { ...openTrustedWorktree(repoPath, path), repoPath, base };
    // Keep HEAD on the original parent so the runner publishes both rounds as one commit.
    if (reviewedWork) {
      if (!checkout.attrSource) throw new Error('Restoring reviewed site work requires Git 2.41 or later.');
      await git({ cwd: path, signal, tree: checkout }, [
        `--attr-source=${checkout.attrSource}`, 'restore', `--source=${tip}`, '--staged', '--worktree', '--', '.',
      ]);
    }
    return checkout;
  } finally {
    try {
      await git({ cwd: repoPath, signal: new AbortController().signal }, ['update-ref', '-d', scratchRef]);
    } catch {
      request.onCleanupFailure();
    }
  }
}

export async function withSiteCheckout<T>(
  request: CheckoutRequest, use: (checkout: Checkout) => Promise<T>,
): Promise<T> {
  const root = realpathSync(mkdtempSync(join(request.workDir, 'tabane-work-site-')));
  const path = join(root, 'checkout');
  let registered = false;
  try {
    const checkout = await addCheckout(request, path);
    registered = true;
    return await use(checkout);
  } finally {
    try {
      if (registered || existsSync(join(path, '.git'))) {
        await git({ cwd: request.repoPath, signal: new AbortController().signal },
          ['worktree', 'remove', '--force', '--', path]);
      }
      rmSync(root, { recursive: true, force: true });
    } catch {
      request.onCleanupFailure();
    }
  }
}

interface TestedIdentity extends PushIdentity {
  readonly generation: number;
}

const TESTED_REFS = 'refs/tabane-work/site-tested';

/**
 * Local ref that names the attempt and generation and points at the commit whose tests passed. The site ID
 * keeps the records of site runners that share a repository apart.
 */
function testedRef(identity: TestedIdentity): string {
  siteBranch(identity);
  if (!Number.isSafeInteger(identity.generation) || identity.generation < 1) {
    throw new Error('Invalid site attempt generation.');
  }
  return `${TESTED_REFS}/${identity.siteId}/${identity.attemptId}/${identity.generation}`;
}

async function pushDestination(location: GitLocation): Promise<string> {
  const destinations = await git(location, ['remote', 'get-url', '--push', '--all', 'origin']);
  if (!destinations || destinations.includes('\n')) throw new Error('Site origin must have one push destination.');
  return destinations;
}

async function recordedCommit(location: GitLocation, ref: string): Promise<string | null> {
  const recorded = (await git(location, ['for-each-ref', '--format=%(objectname) %(refname)', ref]))
    .split('\n').find((line) => line.endsWith(` ${ref}`));
  return recorded === undefined ? null : objectIdSchema.parse(recorded.slice(0, recorded.indexOf(' ')));
}

/**
 * Recorded before the push, so a runner that stops right after it can tell its own commit on the remote.
 * The first record of an attempt and generation stays. A second run of the same attempt gets that commit
 * back instead of replacing it, because the first run may already have pushed it.
 */
export async function recordTestedCommit(
  checkout: Checkout, request: TestedIdentity & { readonly commit: string }, signal: AbortSignal,
): Promise<string> {
  const location = { cwd: checkout.repoPath, signal };
  const ref = testedRef(request);
  const commit = objectIdSchema.parse(request.commit);
  try {
    // An empty old value makes Git create the ref only when it does not exist.
    await git(location, ['update-ref', ref, commit, '']);
    return commit;
  } catch (error) {
    signal.throwIfAborted();
    const recorded = await recordedCommit(location, ref);
    if (recorded === null) throw error;
    return recorded;
  }
}

/** Moves the checkout to a commit that a run of the same attempt tested and recorded. */
export async function checkoutTestedCommit(checkout: Checkout, commit: string, signal: AbortSignal): Promise<void> {
  const location = checkoutLocation(checkout, signal);
  await git(location, ['symbolic-ref', '--quiet', 'HEAD'], 1);
  await git(location, ['reset', '--hard', '--no-recurse-submodules', objectIdSchema.parse(commit)]);
}

export type TestedCommitState =
  | { readonly remote: 'matches'; readonly branch: string; readonly commit: string }
  | { readonly remote: 'missing'; readonly commit: string }
  | { readonly remote: 'differs' | 'unavailable' };

/** Null when this attempt and generation never got as far as recording a tested commit. */
export async function testedCommitState(
  request: TestedIdentity & { readonly repoPath: string }, signal: AbortSignal,
): Promise<TestedCommitState | null> {
  const location = { cwd: request.repoPath, signal };
  const ref = testedRef(request);
  const commit = await recordedCommit(location, ref);
  if (commit === null) return null;
  const branch = siteBranch(request);
  // A missing or ambiguous push destination is a local setup problem that waiting does not fix.
  const destination = await pushDestination(location);
  let listed: string;
  try {
    listed = await git(location, ['ls-remote', '--refs', '--', destination, `refs/heads/${branch}`]);
  } catch {
    signal.throwIfAborted();
    return { remote: 'unavailable' };
  }
  // ls-remote matches trailing path components, so keep only the exact branch.
  const tip = listed.split('\n').find((line) => line.endsWith(`\trefs/heads/${branch}`))?.split('\t')[0];
  if (tip === undefined) return { remote: 'missing', commit };
  return tip === commit ? { remote: 'matches', branch, commit } : { remote: 'differs' };
}

/**
 * Removes this site's records other than the claimed attempt and generation. An attempt that expired or was
 * released is never claimed again, so its record would otherwise stay and keep its commit alive.
 */
export async function pruneTestedCommits(
  request: TestedIdentity & { readonly repoPath: string }, signal: AbortSignal,
): Promise<void> {
  const location = { cwd: request.repoPath, signal };
  const keep = testedRef(request);
  const prefix = `${TESTED_REFS}/${request.siteId}/`;
  const refs = (await git(location, ['for-each-ref', '--format=%(refname)', prefix])).split('\n');
  for (const ref of refs) {
    if (ref.startsWith(prefix) && ref !== keep) await git(location, ['update-ref', '-d', ref]);
  }
}

/** Returns false when the record could not be removed. */
export async function forgetTestedCommit(request: TestedIdentity & { readonly repoPath: string }): Promise<boolean> {
  try {
    await git({ cwd: request.repoPath, signal: new AbortController().signal }, ['update-ref', '-d', testedRef(request)]);
    return true;
  } catch {
    return false;
  }
}

function checkoutLocation(checkout: Checkout, signal: AbortSignal): GitLocation {
  const current = openTrustedWorktree(checkout.repoPath, checkout.path);
  if (current.path !== checkout.path || current.gitDir !== checkout.gitDir || current.commonDir !== checkout.commonDir) {
    throw new Error('Site checkout Git metadata changed.');
  }
  return { cwd: checkout.path, signal, tree: checkout };
}

export async function commitSiteChanges(checkout: Checkout, taskId: number, signal: AbortSignal): Promise<string> {
  const location = checkoutLocation(checkout, signal);
  await git(location, ['symbolic-ref', '--quiet', 'HEAD'], 1);
  if (await git(location, ['rev-parse', 'HEAD']) !== checkout.base) throw new Error('Site checkout HEAD changed.');
  await git(location, ['add', '--all', '--', '.']);
  await git(location, ['commit', '--allow-empty', '-m', `Complete site task #${taskId}`]);
  return objectIdSchema.parse(await git(location, ['rev-parse', 'HEAD']));
}

export async function pushSiteCommit(
  checkout: Checkout, request: PushIdentity & { readonly commit: string }, signal: AbortSignal,
): Promise<string> {
  const branch = siteBranch(request);
  const refspecs = [`HEAD:refs/heads/${branch}`];
  assertSitePushRefspec(request, refspecs);
  const location = checkoutLocation(checkout, signal);
  await pushDestination(location);
  if (await git(location, ['rev-parse', 'HEAD']) !== request.commit) throw new Error('Site checkout HEAD changed.');
  // Git reads the remote's mirror setting even when --no-mirror is supplied.
  await git(location, ['-c', 'remote.origin.mirror=false', 'push', '--no-follow-tags', '--recurse-submodules=no', '--no-push-option',
    '--', 'origin', ...refspecs]);
  return branch;
}
