import { setTimeout as delay } from 'node:timers/promises';
import type { SiteClaim } from '../store/site-attempts.ts';
import { resolveExecutable } from './executable.ts';
import { localWorkerArgs } from './local-runner.ts';
import { createSiteClient, SiteRequestError, type AttemptResult } from './site-client.ts';
import type { SiteProject, SiteRunConfig } from './site-config.ts';
import { commitSiteChanges, pushSiteCommit, withSiteCheckout } from './site-git.ts';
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

async function performAttempt(context: RunContext, claim: SiteClaim): Promise<AttemptResult | null> {
  const { config, client, options, signal } = context;
  const project = config.projects.get(claim.task.projectId);
  if (!project) return failed('No repository configured for the site task project.');
  const identity = { siteId: config.siteId, taskId: claim.task.id, attemptId: claim.attempt.id };
  let failure: string | null = 'Could not prepare the site checkout.';
  try {
    return await withSiteCheckout({
      ...identity, repoPath: project.repoPath, projectId: claim.task.projectId, workDir: config.workDir, signal,
      reviewedWork: claim.task.reviewedWork,
      onCleanupFailure: () => options.log?.('Could not clean up a site checkout or temporary ref.'),
    }, async (checkout) => {
      const job: SiteJob = {
        cwd: checkout.path, claim, worker: config.worker, testCommand: project.testCommand, signal,
      };
      failure = 'Site worker failed.';
      signal.throwIfAborted();
      await (options.worker ?? runWorker)(job);
      failure = 'Site tests failed.';
      signal.throwIfAborted();
      await (options.tests ?? runTests)(job);
      failure = 'Could not commit site changes.';
      const commit = await commitSiteChanges(checkout, claim.task.id, signal);
      failure = null;
      const accepted = await retryReport(context, () =>
        client.progress(claim.attempt, 'Tests passed. Preparing to push.', signal));
      if (!accepted) return null;
      failure = 'Could not push the site work branch.';
      const branch = await pushSiteCommit(checkout, { ...identity, commit }, signal);
      return { status: 'succeeded', branch, commit, summary: 'Site tests passed and the work branch was pushed.' };
    });
  } catch (error) {
    signal.throwIfAborted();
    if (failure === null) throw error;
    return failed(failure);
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
      if (error instanceof HeartbeatGraceExpired) return failed('Site work stopped after a heartbeat outage.');
      throw error;
    });
    reportSignal.throwIfAborted();
    if (!result) return false;
    // A completed outcome can still be reported after the local work deadline.
    if (!await retryReport({ ...context, signal: reportSignal }, () =>
      client.result(claim.attempt, result, reportSignal))) return false;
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
