import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { TemporaryDirectoryError } from './temporary-base.ts';
import { WORKER_NAMES, type WorkerName } from '../domain/budget.ts';
import { createWorkerTmp, finishLocalTmp } from './worker-tmp.ts';
import { withCacheEnvironment } from './cache-dirs.ts';
import { ExecutableNotFoundError, resolveExecutable } from './executable.ts';
import { assertPrivateDirectory, ensurePrivateDirectory } from '../store/private-state.ts';
import { MAX_GIT_OUTPUT_BYTES, SAFE_GIT_ARGS } from './git-safety.ts';
import { prepareSharedDependencies } from './shared-deps.ts';
import { prepareSiblingFileDeps, removeSiblingFileDeps } from './sibling-file-deps.ts';

const START_TIMEOUT_MS = 30_000;
const WORKER_TIMEOUT_MS = 60 * 60 * 1_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const workerJobSchema = z.strictObject({
  worker: z.enum(WORKER_NAMES),
  worktree: z.string(),
  promptPath: z.string(),
  readOnly: z.boolean(),
  agyModel: z.string().min(1).optional(),
});

interface LocalLaunch extends z.infer<typeof workerJobSchema> {
  readonly shareDeps: boolean;
  readonly repo: string;
  readonly base: string;
  readonly branch: string;
  readonly metadata: string;
  readonly patchPath?: string;
  readonly reviewPatch?: string;
}

const PRIVATE_WORKER_COMMAND = '__tabane-work-run';
export const LOCAL_REVIEW_PATCH = '.tabane-review.patch';

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], {
    encoding: 'utf-8',
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: START_TIMEOUT_MS,
  }).trim();
}

function record(metadata: string, name: string, value: string): void {
  writeFileSync(join(metadata, name), value, { mode: 0o600 });
}

function finish(metadata: string, status: number, output = ''): void {
  record(metadata, 'result.md', output);
  record(metadata, 'exit', String(status));
  record(metadata, 'state', 'done');
}

/** Creates an isolated git checkout and launches a bounded background worker. */
export function startLocalWorker(script: string, launch: LocalLaunch): void {
  const entry = realpathSync(script);
  if (!entry.endsWith('.mjs')) throw new Error('Build or install tabane-work before starting local workers.');
  const { agyModel, branch, metadata, patchPath, repo, worktree, worker, promptPath, readOnly, reviewPatch } = launch;
  const base = git(repo, ['rev-parse', '--verify', '--end-of-options', `${launch.base}^{commit}`]);
  ensurePrivateDirectory(dirname(metadata));
  mkdirSync(metadata, { mode: 0o700 });
  git(repo, ['worktree', 'add', '-b', branch, '--', worktree, base]);
  try {
    if (patchPath !== undefined) git(worktree, ['apply', '--whitespace=nowarn', '--', patchPath]);
    if (reviewPatch !== undefined) copyFileSync(reviewPatch, join(worktree, LOCAL_REVIEW_PATCH), constants.COPYFILE_EXCL);
    for (const warning of prepareSiblingFileDeps(repo, worktree)) process.stderr.write(`tabane-work: ${warning}\n`);
    if (!readOnly && launch.shareDeps) {
      for (const warning of prepareSharedDependencies(worktree)) process.stderr.write(`tabane-work: ${warning}\n`);
    }
    record(metadata, 'worktree', worktree);
    record(metadata, 'branch', branch);
    record(metadata, 'base', base);
    record(metadata, 'job.json', JSON.stringify({ worker, worktree, promptPath, readOnly, agyModel }));
    record(metadata, 'state', 'running');
    launchChild(entry, metadata);
  } catch (error) {
    try {
      removeSiblingFileDeps(repo, realpathSync(worktree));
      git(repo, ['worktree', 'remove', '--force', '--', worktree]);
      git(repo, ['branch', '-D', '--', branch]);
    } catch {
      finish(metadata, 1, 'Could not start local worker or remove its new checkout.');
      throw error;
    }
    finish(metadata, 1, 'Could not start local worker.');
    throw error;
  }
}

function launchChild(script: string, metadata: string): void {
  const child = spawn(process.execPath, [script, PRIVATE_WORKER_COMMAND, metadata], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    if (child.pid !== undefined) finish(metadata, 1, 'Could not start local worker.');
  });
  if (child.pid === undefined) throw new Error('Could not start local worker.');
  try {
    record(metadata, 'pid', String(child.pid));
    child.unref();
  } catch (error) {
    child.kill();
    throw error;
  }
}

// Bash runs only inside the Claude Code sandbox: writes stay in the checkout, the network is closed,
// credential folders cannot be read, and a missing sandbox stops the command instead of running it unsandboxed.
export const CLAUDE_SANDBOX_SETTINGS = JSON.stringify({
  sandbox: {
    enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
    network: { allowedDomains: [], strictAllowlist: true },
    filesystem: {
      // The checkout itself can live under the home directory, so the list names credential stores instead.
      denyRead: [
        '~/.ssh', '~/.gnupg', '~/.aws', '~/.config', '~/.codex', '~/.gemini', '~/.claude', '~/.local/share/claude',
        '~/.git-credentials', '~/.netrc', '~/.docker', '~/.kube', '~/.npmrc', '~/.pypirc',
      ],
    },
  },
});

/**
 * Claude permissions shared by the local and the external runner. Settings from the repository under work
 * are not read, so a checked-in .claude/settings.json cannot widen the tools or the sandbox.
 */
export function claudeWorkerArgs(readOnly: boolean, settings: string): readonly string[] {
  return [
    '--restricted', '--setting-sources', 'user', '--permission-mode', readOnly ? 'dontAsk' : 'acceptEdits',
    '--tools', readOnly ? 'Read,Grep,Glob' : 'Read,Grep,Glob,Edit,Write,Bash',
    ...(readOnly ? [] : ['--settings', settings]),
  ];
}
const CLAUDE_SANDBOX_BIN_ENV = 'TABANE_WORK_CLAUDE_SANDBOX_BIN';

/** Puts an optional directory with the sandbox's bubblewrap ahead of PATH, for Claude only. */
export function localWorkerEnv(worker: WorkerName, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const bin = env[CLAUDE_SANDBOX_BIN_ENV];
  if (worker !== 'claude' || bin === undefined || bin === '') return env;
  if (!isAbsolute(bin)) throw new Error(`${CLAUDE_SANDBOX_BIN_ENV} must be an absolute path.`);
  return { ...env, PATH: env.PATH ? `${bin}${delimiter}${env.PATH}` : bin };
}

/** What a launched worker runs with: temporary files and caches go to disk instead of the system temporary directory. */
export function localWorkerProcessEnv(worker: WorkerName, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withCacheEnvironment('worker', localWorkerEnv(worker, env));
}

// agy reads its prompt only from --print (standard input needs stream-json). The task stays in its private
// file, because a command line is visible to every local user; agy gets the path and read access to it.
const AGY_PROMPT_PLACEHOLDER = 'Follow the task provided on standard input.';

/**
 * Copies the prompt into a new directory of its own, so --add-dir opens only that file and not the
 * run's shared artifact directory, which holds other tasks' prompts, patches and sandbox settings.
 */
function privatePromptCopy(metadata: string, prompt: Buffer): string {
  const dir = mkdtempSync(join(metadata, 'agy-prompt-'));
  const path = join(dir, 'prompt.md');
  writeFileSync(path, prompt, { flag: 'wx', mode: 0o600 });
  return path;
}

/** Points agy's --print at the private prompt file. Other workers keep reading the prompt from standard input. */
export function withAgyPromptFile(args: readonly string[], promptPath: string): readonly string[] {
  const instruction = `Read the task file ${promptPath} first. It is your whole task; follow it exactly.`;
  return [
    '--add-dir', dirname(promptPath),
    ...args.map((arg) => arg === AGY_PROMPT_PLACEHOLDER ? instruction : arg),
  ];
}

// `codex exec` ignores a preceding --ask-for-approval, so the policy is set as a config value. With it, no command
// can be approved to run outside the sandbox.
export const CODEX_NEVER_APPROVE = ['-c', 'approval_policy="never"'] as const;

// With networking off, the Codex sandbox also refuses shutdown(), so Node cannot pipe data to a child process and
// many test suites fail or hang. Behind network_proxy, commands get their own loopback, and the proxy refuses every
// host that the Codex config does not allow. --enable makes Codex stop if it does not know the feature.
const CODEX_PROXIED_NETWORK = ['--enable', 'network_proxy', '-c', 'sandbox_workspace_write.network_access=true'] as const;
// Codex empties NO_PROXY and no_proxy (which Node prefers) for every command, so only the command line itself can keep
// localhost off the proxy. Allowing localhost in the proxy instead would expose the host's local services.
const CODEX_SANDBOX_NOTE = [
  '', '',
  '## Command sandbox',
  '- Commands have no external network, and Codex stops a command whose request its proxy refuses. Prefix test commands so that localhost requests skip the proxy: `env NODE_USE_ENV_PROXY=0 NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 <test command>`.',
  '- Only this checkout and the temporary directory are writable. Point tests that write elsewhere, such as the state directory, to a directory under `$TMPDIR` (for example with `XDG_STATE_HOME`). `$TMPDIR` is on disk; `/tmp` is small, so keep caches and large files out of it.',
  '',
].join('\n');

// Named on every run so a model change in the Codex config file cannot stop the workers.
const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';

/** Selects provider-specific permission flags, independently of local legacy runner settings. */
export function localWorkerArgs(worker: WorkerName, readOnly: boolean, agyModel?: string): readonly string[] {
  switch (worker) {
    case 'codex':
      return [
        ...CODEX_NEVER_APPROVE, 'exec', '-m', process.env.CODEX_MODEL || DEFAULT_CODEX_MODEL,
        // Commands allowed by the user's .rules files (such as "npm install") would run outside the sandbox.
        '--ignore-rules',
        '--sandbox', readOnly ? 'read-only' : 'workspace-write', '-',
      ];
    case 'claude':
      return [
        '--print', '--strict-mcp-config', ...claudeWorkerArgs(readOnly, CLAUDE_SANDBOX_SETTINGS),
      ];
    case 'agy':
      // agy ignores --mode plan while slash commands are disabled, so read-only runs keep them enabled.
      // That is safe because --print only ever carries the fixed "read the task file" instruction.
      return [
        '--sandbox', '--mode', readOnly ? 'plan' : 'accept-edits', ...(readOnly ? [] : ['--disable-slash-commands']),
        ...(agyModel === undefined ? [] : ['--model', agyModel]),
        '--print', AGY_PROMPT_PLACEHOLDER,
      ];
  }
}

/** Runs the private child entry point. Its status files are read by the existing sync command. */
export function handleLocalWorker(argv: readonly string[]): boolean {
  if (argv[0] !== PRIVATE_WORKER_COMMAND) return false;
  const metadata = argv[1];
  if (argv.length !== 2 || metadata === undefined || !isAbsolute(metadata)) throw new Error('Invalid worker job.');
  assertPrivateDirectory(metadata);
  let temporary: string | undefined;
  try {
    const job = workerJobSchema.parse(JSON.parse(readFileSync(join(metadata, 'job.json'), 'utf-8')));
    if (job.worktree !== resolve(metadata, 'worktree-checkout') || !isAbsolute(job.promptPath)) {
      throw new Error('Invalid worker job paths.');
    }
    const prompt = readFileSync(job.promptPath);
    const baseArgs = localWorkerArgs(job.worker, job.readOnly, job.agyModel);
    const agy = job.worker === 'agy';
    const codexWriter = job.worker === 'codex' && !job.readOnly;
    const args = agy ? withAgyPromptFile(baseArgs, privatePromptCopy(metadata, prompt))
      : [...(codexWriter ? CODEX_PROXIED_NETWORK : []), ...baseArgs];
    const executable = resolveExecutable(job.worker);
    const env = localWorkerProcessEnv(job.worker);
    temporary = createWorkerTmp(metadata, 'local');
    const result = spawnSync(executable, [...args], {
      cwd: job.worktree,
      env: { ...env, TMPDIR: temporary },
      input: agy ? '' : codexWriter ? Buffer.concat([prompt, Buffer.from(CODEX_SANDBOX_NOTE)]) : prompt,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: WORKER_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    const output = result.error ? 'Worker unavailable, timed out or exceeded the output limit.' : result.stdout;
    finish(metadata, result.status ?? 1, output);
  } catch (error) {
    const known = error instanceof ExecutableNotFoundError || error instanceof TemporaryDirectoryError;
    finish(metadata, 1, known ? error.message : 'Could not run local worker.');
  } finally {
    if (temporary) finishLocalTmp(temporary, metadata);
  }
  return true;
}
