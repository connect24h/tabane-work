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
  const scratchRef = `refs/tabane-work/site-attempts/${attemptId}`;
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
  const destinations = await git(location, ['remote', 'get-url', '--push', '--all', 'origin']);
  if (!destinations || destinations.includes('\n')) throw new Error('Site origin must have one push destination.');
  if (await git(location, ['rev-parse', 'HEAD']) !== request.commit) throw new Error('Site checkout HEAD changed.');
  // Git reads the remote's mirror setting even when --no-mirror is supplied.
  await git(location, ['-c', 'remote.origin.mirror=false', 'push', '--no-follow-tags', '--recurse-submodules=no', '--no-push-option',
    '--', 'origin', ...refspecs]);
  return branch;
}
