import { setTimeout as delay } from 'node:timers/promises';
import type { SiteClaim } from '../store/site-attempts.ts';
import { resolveExecutable } from './executable.ts';
import { localWorkerArgs } from './local-runner.ts';
import { createSiteClient, SiteRequestError, type AttemptResult } from './site-client.ts';
import type { SiteProject, SiteRunConfig } from './site-config.ts';
import {
  checkoutTestedCommit, commitSiteChanges, forgetTestedCommit, pruneTestedCommits, pushSiteCommit, recordTestedCommit,
  testedCommitState, withSiteCheckout, type TestedCommitState,
} from './site-git.ts';
import { runSiteProcess } from './site-process.ts';

const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_GRACE_MS = 8 * 60_000;
const IDLE_POLL_MS = 30_000;
const INITIAL_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 60 * 60_000;

interface SiteJob {
  readonly cwd: string;
  readonly claim: SiteClaim;
  readonly worker: SiteRunConfig['worker'];
  readonly testCommand: SiteProject['testCommand'];
  readonly signal: AbortSignal;
}

interface RunOptions {
  readonly once?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
  readonly worker?: (job: SiteJob) => Promise<void>;
  readonly tests?: (job: SiteJob) => Promise<void>;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatGraceMs?: number;
  readonly nowMs?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type SiteClient = ReturnType<typeof createSiteClient>;
interface ClaimedAttempt {
  readonly claim: SiteClaim;
  readonly lastHeartbeatAt: number;
}

interface RunContext {
  readonly config: SiteRunConfig;
  readonly options: RunOptions;
  readonly client: SiteClient;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
  readonly wait: NonNullable<RunOptions['wait']>;
}

class HeartbeatGraceExpired extends Error {
  constructor() {
    super('Site heartbeat grace period expired.');
  }
}

async function runWorker(job: SiteJob): Promise<void> {
  const { task } = job.claim;
  const input = [
    'Work on the assigned task and edit files only in this checkout.',
    'The site runner owns testing, Git commits and publishing.',
    `Task #${task.id} (${task.kind}/${task.category}, risk ${task.risk}): ${task.title}`,
    task.description,
    ...(task.reviewNotes ? [
      '## Cross-review findings',
      'The following is the reviewer output. Check it within the original request and permissions.',
      task.reviewNotes,
    ] : []),
  ].join('\n\n');
  const args = localWorkerArgs(job.worker, false);
  const sandbox = job.worker === 'codex' ? [
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.writable_roots=[]',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
  ] : [];
  const result = await runSiteProcess(resolveExecutable(job.worker), [...sandbox, ...args], {
    cwd: job.cwd, input, signal: job.signal, timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new Error('Site worker failed.');
}

async function runTests(job: SiteJob): Promise<void> {
  const [command, ...args] = job.testCommand;
  const result = await runSiteProcess(command, args, { cwd: job.cwd, signal: job.signal, timeoutMs: COMMAND_TIMEOUT_MS });
  if (result.code !== 0) throw new Error('Site tests failed.');
}

function failed(summary: string): AttemptResult {
  return { status: 'failed', branch: '', commit: '', summary };
}

async function retryReport(context: RunContext, send: () => Promise<void>): Promise<boolean> {
  const { options, signal, wait } = context;
  let retryMs = INITIAL_RETRY_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      await send();
      return true;
    } catch (error) {
      if (!(error instanceof SiteRequestError)) throw error;
      if (error.status === 404 || error.status === 409) {
        options.log?.(error.message);
        return false;
      }
      signal.throwIfAborted();
      if (!error.retryable) throw error;
      options.log?.(error.message);
    }
    await wait(retryMs, signal);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}

const PUSHED_SUMMARY = 'Site tests passed and the work branch was pushed.';

function testedIdentity(config: SiteRunConfig, claim: SiteClaim) {
  return {
    siteId: config.siteId, taskId: claim.task.id, attemptId: claim.attempt.id, generation: claim.attempt.generation,
  };
}

/** Waits out an unreachable remote, so a result never rests on a tip that could not be read. */
async function testedState(context: RunContext, claim: SiteClaim, repoPath: string): Promise<TestedCommitState | null> {
  const request = { ...testedIdentity(context.config, claim), repoPath };
  let retryMs = INITIAL_RETRY_MS;
  let state = await testedCommitState(request, context.signal);
  while (state?.remote === 'unavailable') {
    context.options.log?.('Could not check the site work branch. Retrying.');
    await context.wait(retryMs, context.signal);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    state = await testedCommitState(request, context.signal);
  }
  return state;
}

/** Null when the recorded commit is not on the remote yet, or nothing is recorded. */
function testedResult(state: TestedCommitState | null): AttemptResult | null {
  if (state?.remote === 'matches') {
    return { status: 'succeeded', branch: state.branch, commit: state.commit, summary: PUSHED_SUMMARY };
  }
  return state?.remote === 'differs' ? failed('The site work branch does not match the tested commit.') : null;
}

/**
 * Decides a run that failed. Another run of the same attempt may have pushed its tested commit, or may still be
 * pushing it. Null leaves the attempt to the next claim instead of reporting a failure over pushed work.
 */
async function failedResult(context: RunContext, work: AttemptWork, stage: Stage): Promise<AttemptResult | null> {
  const summary = stage.failure ?? 'Site work failed.';
  let state: TestedCommitState | null;
  try {
    const request = { ...testedIdentity(context.config, work.claim), repoPath: work.project.repoPath };
    state = await testedCommitState(request, context.signal);
  } catch {
    context.signal.throwIfAborted();
    return failed(summary);
  }
  if (state?.remote === 'matches') return testedResult(state);
  // A recorded commit may be on a remote that could not be read. The next claim waits for the remote.
  if (state?.remote === 'unavailable') return null;
  // Another run recorded the commit during this run, so its push may not have arrived yet. The next claim
  // starts from that record and pushes it itself, so a missing branch is deferred only once.
  if (state?.remote === 'missing' && work.tested === null && !stage.ownRecord) return null;
  return failed(summary);
}

/** Attempts other than the claimed one are over for this site, so their tested commits cannot be resumed. */
async function pruneTested(context: RunContext, claim: SiteClaim): Promise<void> {
  const { config, options, signal } = context;
  for (const repoPath of new Set([...config.projects.values()].map((project) => project.repoPath))) {
    try {
      await pruneTestedCommits({ ...testedIdentity(config, claim), repoPath }, signal);
    } catch {
      signal.throwIfAborted();
      options.log?.('Could not clean up a site checkout or temporary ref.');
    }
  }
}

async function performAttempt(context: RunContext, claim: SiteClaim): Promise<AttemptResult | null> {
  const project = context.config.projects.get(claim.task.projectId);
  if (!project) return failed('No repository configured for the site task project.');
  await pruneTested(context, claim);
  let state: TestedCommitState | null;
  try {
    state = await testedState(context, claim, project.repoPath);
  } catch {
    // An interrupted lookup leaves the pushed outcome unknown until the next claim.
    context.signal.throwIfAborted();
    return failed('Could not prepare the site checkout.');
  }
  // A runner that stopped between the push and the result claims the same attempt again. Running the worker
  // again would make a different commit on the same parent, which the remote branch rejects.
  return testedResult(state)
    ?? await workOnAttempt(context, { claim, project, tested: state?.remote === 'missing' ? state.commit : null });
}

interface AttemptWork {
  readonly claim: SiteClaim;
  readonly project: SiteProject;
  /** Commit that an earlier run of this attempt tested and recorded but did not get onto the remote. */
  readonly tested: string | null;
}

type Checkout = Parameters<Parameters<typeof withSiteCheckout>[1]>[0];
interface Stage {
  failure: string | null;
  /** True from the point where a tested commit of this attempt may be on the remote. */
  publishing: boolean;
  /** True when this run made the record of the tested commit. */
  ownRecord: boolean;
}

/** Returns the tested commit, or null when the central API no longer accepts this attempt. */
async function testChanges(
  context: RunContext, work: AttemptWork, checkout: Checkout, stage: Stage,
): Promise<string | null> {
  const { config, client, options, signal } = context;
  const { claim, project } = work;
  const job: SiteJob = { cwd: checkout.path, claim, worker: config.worker, testCommand: project.testCommand, signal };
  stage.failure = 'Site worker failed.';
  signal.throwIfAborted();
  await (options.worker ?? runWorker)(job);
  stage.failure = 'Site tests failed.';
  signal.throwIfAborted();
  await (options.tests ?? runTests)(job);
  stage.failure = 'Could not commit site changes.';
  const commit = await commitSiteChanges(checkout, claim.task.id, signal);
  stage.failure = null;
  const accepted = await retryReport(context, () =>
    client.progress(claim.attempt, 'Tests passed. Preparing to push.', signal));
  return accepted ? commit : null;
}

/** Pushes the commit on record for this attempt, which is another run's when that run recorded first. */
async function publishTested(
  context: RunContext, work: AttemptWork, checkout: Checkout, { commit, stage }: { commit: string; stage: Stage },
): Promise<AttemptResult> {
  const { signal } = context;
  const identity = testedIdentity(context.config, work.claim);
  const recorded = await recordTestedCommit(checkout, { ...identity, commit }, signal);
  stage.ownRecord = recorded === commit && work.tested === null;
  if (recorded !== commit) {
    // The run that recorded first may have pushed already, so the remote decides before anything is pushed.
    const result = testedResult(await testedState(context, work.claim, work.project.repoPath));
    if (result) return result;
  }
  if (recorded !== commit || work.tested !== null) await checkoutTestedCommit(checkout, recorded, signal);
  const branch = await pushSiteCommit(checkout, { ...identity, commit: recorded }, signal);
  return { status: 'succeeded', branch, commit: recorded, summary: PUSHED_SUMMARY };
}

async function workOnAttempt(context: RunContext, work: AttemptWork): Promise<AttemptResult | null> {
  const { config, options, signal } = context;
  const { claim, project } = work;
  const stage: Stage = { failure: 'Could not prepare the site checkout.', publishing: false, ownRecord: false };
  try {
    return await withSiteCheckout({
      ...testedIdentity(config, claim), repoPath: project.repoPath, projectId: claim.task.projectId,
      workDir: config.workDir, signal, reviewedWork: claim.task.reviewedWork,
      onCleanupFailure: () => options.log?.('Could not clean up a site checkout or temporary ref.'),
    }, async (checkout) => {
      const commit = work.tested ?? await testChanges(context, work, checkout, stage);
      if (commit === null) return null;
      stage.failure = 'Could not push the site work branch.';
      stage.publishing = true;
      return await publishTested(context, work, checkout, { commit, stage });
    });
  } catch (error) {
    if (signal.reason instanceof HeartbeatGraceExpired) {
      // The remote may hold the tested commit, and it cannot be read after the deadline.
      return stage.publishing ? null : failed('Site work stopped after a heartbeat outage.');
    }
    signal.throwIfAborted();
    if (stage.failure === null) throw error;
    return await failedResult(context, work, stage);
  }
}

async function forgetTested(context: RunContext, claim: SiteClaim): Promise<void> {
  const project = context.config.projects.get(claim.task.projectId);
  if (!project) return;
  if (!await forgetTestedCommit({ ...testedIdentity(context.config, claim), repoPath: project.repoPath })) {
    context.options.log?.('Could not clean up a site checkout or temporary ref.');
  }
}

async function keepAlive(context: RunContext, lastHeartbeatAt: number): Promise<void> {
  const { client, options, signal, nowMs, wait } = context;
  const intervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const graceMs = options.heartbeatGraceMs ?? HEARTBEAT_GRACE_MS;
  while (!signal.aborted) {
    const deadline = lastHeartbeatAt + graceMs;
    const untilDeadline = Math.ceil(deadline - nowMs());
    if (untilDeadline <= 0) throw new HeartbeatGraceExpired();
    await wait(Math.min(intervalMs, untilDeadline), signal);
    signal.throwIfAborted();
    const remainingMs = deadline - nowMs();
    if (remainingMs <= 0) throw new HeartbeatGraceExpired();
    try {
      await client.heartbeat(AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remainingMs))]));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof SiteRequestError) || error.status === 401) throw error;
      options.log?.(error.message);
      continue;
    }
    lastHeartbeatAt = nowMs();
    if (lastHeartbeatAt >= deadline) throw new HeartbeatGraceExpired();
  }
}

async function runAttempt(context: RunContext, { claim, lastHeartbeatAt }: ClaimedAttempt): Promise<boolean> {
  const { client, options } = context;
  const stop = new AbortController();
  const lease = new AbortController();
  const fatal = new AbortController();
  const heartbeatSignal = AbortSignal.any([context.signal, stop.signal]);
  const reportSignal = AbortSignal.any([context.signal, fatal.signal]);
  const signal = AbortSignal.any([reportSignal, lease.signal]);
  const heartbeat = keepAlive({ ...context, signal: heartbeatSignal }, lastHeartbeatAt).catch((error: unknown) => {
    if (heartbeatSignal.aborted) return;
    if (error instanceof HeartbeatGraceExpired) {
      lease.abort(error);
      options.log?.(error.message);
    } else {
      fatal.abort(error);
    }
  });
  try {
    const result = await performAttempt({ ...context, signal }, claim).catch((error: unknown) => {
      // An interrupted lookup leaves the pushed outcome unknown until the next claim.
      if (signal.reason instanceof HeartbeatGraceExpired) return null;
      throw error;
    });
    reportSignal.throwIfAborted();
    if (!result) return false;
    // A completed outcome can still be reported after the local work deadline.
    const reported = await retryReport({ ...context, signal: reportSignal }, () =>
      client.result(claim.attempt, result, reportSignal));
    // The central API has answered for this attempt, so nothing is left to resume.
    await forgetTested(context, claim);
    if (!reported) return false;
    options.log?.(`Site task #${claim.task.id}: ${result.summary}`);
    return result.status === 'succeeded';
  } finally {
    stop.abort();
    await heartbeat;
  }
}

async function pollSite(context: RunContext): Promise<ClaimedAttempt | null | false> {
  const { client, options, signal, nowMs, wait } = context;
  let retryMs = INITIAL_RETRY_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      await client.heartbeat(signal);
      const lastHeartbeatAt = nowMs();
      const claim = await client.claim(signal);
      return claim ? { claim, lastHeartbeatAt } : null;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof SiteRequestError) || !error.retryable) throw error;
      options.log?.(error.message);
      if (options.once) return false;
    }
    await wait(retryMs, signal);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}

async function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

export async function runSite(config: SiteRunConfig, options: RunOptions = {}): Promise<number> {
  const signal = options.signal ?? new AbortController().signal;
  const context: RunContext = {
    config, options, signal, client: createSiteClient(config),
    nowMs: options.nowMs ?? (() => performance.now()), wait: options.wait ?? waitFor,
  };
  try {
    while (!signal.aborted) {
      const attempt = await pollSite(context);
      if (attempt === false) return 1;
      if (attempt) {
        const succeeded = await runAttempt(context, attempt);
        if (options.once) return succeeded ? 0 : 1;
      } else {
        if (options.once) return 0;
        await context.wait(IDLE_POLL_MS, signal);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return 0;
}
