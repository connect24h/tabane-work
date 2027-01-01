import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { checkBlocker, type RequiredCheck } from '../domain/required-check.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import type { ProjectRecord } from '../store/work-db.ts';
import type { TrustedWorktree } from './pardev-worktree.ts';
import { prepareSiblingFileDeps } from './sibling-file-deps.ts';
import { prepareSharedDependencies } from './shared-deps.ts';
import { TemporaryDirectoryError } from './temporary-base.ts';
import { COMMAND_TIMEOUT_MS, isBasicEnvironmentName, verificationProcessEnvironment } from './verification-environment.ts';

export { verificationEnvironment } from './verification-environment.ts';

const INSTALLERS = [
  ['pnpm-lock.yaml', 'pnpm', 'install', '--frozen-lockfile'],
  ['package-lock.json', 'npm', 'ci'],
  ['yarn.lock', 'yarn', 'install', '--frozen-lockfile'],
] as const;
const OUTPUT_TAIL_CHARS = 4000;
const SUMMARY_CHARS = 600;
const FAILURE_LINE = /fail|✗|×|not ok|error TS/i;
// Shorter pass-through values such as NODE_ENV=test also occur as ordinary words, so replacing them would garble the output.
const MIN_REDACTED_VALUE_CHARS = 8;

interface VerificationResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly output?: string;
}

interface CommandResult {
  readonly failure: string | undefined;
  readonly output: string;
}

export function verifyWorktree(project: ProjectRecord, tree: TrustedWorktree, required?: RequiredCheck): VerificationResult {
  const blocker = required && checkBlocker(project, required);
  if (blocker) return { passed: false, summary: `required verification failed: ${blocker}` };
  if (project.autonomy.run_tests !== 'auto') {
    return { passed: true, summary: `verification skipped: run_tests is ${project.autonomy.run_tests}` };
  }
  if (!required && !project.testCommand?.trim()) return { passed: true, summary: 'verification skipped: no configured test command' };

  const cwd = tree.path;
  let env: ReturnType<typeof verificationProcessEnvironment>;
  try {
    env = verificationProcessEnvironment();
  } catch (error) {
    if (error instanceof TemporaryDirectoryError) return { passed: false, summary: error.message };
    throw error;
  }
  const options = { cwd, env };
  const output = prepareSiblingFileDeps(project.repoPath, cwd);
  output.push(...prepareSharedDependencies(cwd));
  if (existsSync(join(cwd, 'package.json')) && !existsSync(join(cwd, 'node_modules'))) {
    const installer = INSTALLERS.find(([lockfile]) => existsSync(join(cwd, lockfile)));
    if (installer) {
      const [, manager, ...args] = installer;
      const install = runCommand([manager, ...args], options);
      if (install.output) output.push(`Dependency preparation (${manager})\n${install.output}`);
      if (install.failure) {
        return { passed: false, summary: failureSummary('dependency preparation', install), output: output.join('\n\n') };
      }
    }
  }

  const checks = [
    ['configured verification', project.testCommand],
    ['lint', required && required !== 'test' ? project.lintCommand : null],
  ] as const;
  const passed: string[] = [];
  for (const [stage, command] of checks) {
    if (!command?.trim()) continue;
    const check = runCommand(['bash', '-c', command], options);
    if (check.output) output.push(`${stage === 'lint' ? 'Lint' : 'Configured verification'}\n${check.output}`);
    if (check.failure) return { passed: false, summary: failureSummary(stage, check), output: output.join('\n\n') };
    passed.push(stage);
  }
  return { passed: true, summary: `${passed.join(' and ')} passed`, output: output.join('\n\n') };
}

function failureSummary(stage: string, result: CommandResult): string {
  const heading = `${stage} failed (${result.failure})`;
  const lines = result.output.split('\n').filter((line) => line.trim());
  if (!lines.length) return heading;

  const separator = ' | ';
  const tail = lines.slice(-3);
  const prefix = `${heading}: `;
  const budget = SUMMARY_CHARS - prefix.length;
  const ending = tail.join(separator).slice(-budget);
  let remaining = budget - ending.length;
  const failures: string[] = [];
  const seen = new Set(tail);
  for (const line of lines.slice(0, -3)) {
    if (failures.length === 5 || remaining <= separator.length) break;
    if (seen.has(line) || !FAILURE_LINE.test(line)) continue;
    seen.add(line);
    const excerpt = line.slice(0, Math.min(160, remaining - separator.length));
    failures.push(excerpt);
    remaining -= excerpt.length + separator.length;
  }
  return prefix + [...failures, ending].join(separator);
}

function runCommand(
  [program, ...args]: readonly [string, ...string[]],
  options: { readonly cwd: string; readonly env: ReturnType<typeof verificationProcessEnvironment> },
): CommandResult {
  try {
    const fd = openCaptureFile(options.env.TMPDIR);
    try {
      const result = spawnSync(program, args, {
        ...options, stdio: ['ignore', fd, fd], timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
      const failure = result.error
        ? code === 'ETIMEDOUT' ? 'timed out after 300 seconds' : `${program}: ${code ?? 'could not start'}`
        : result.signal ?? (result.status === 0 ? undefined : `exit ${result.status}`);
      return { failure, output: readOutputTail(fd, options.env) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { failure: 'could not capture command output', output: '' };
  }
}

function openCaptureFile(temporary: string): number {
  // An anonymous file lets verbose commands finish or time out without a pipe buffer limit or a raw log on disk by name.
  const dir = mkdtempSync(join(temporary, 'tabane-work-verify-'));
  const path = join(dir, 'output');
  let fd: number | undefined;
  try {
    fd = openSync(path, 'wx+', 0o600);
    unlinkSync(path);
    rmdirSync(dir);
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function readOutputTail(fd: number, env: NodeJS.ProcessEnv): string {
  const size = fstatSync(fd).size;
  const buffer = Buffer.alloc(Math.min(size, OUTPUT_TAIL_CHARS * 8));
  const bytesRead = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
  const redacted = redactOutput(buffer.toString('utf8', 0, bytesRead), env);
  return redacted.trimEnd().split('\n').map(terminalSafe).join('\n').slice(-OUTPUT_TAIL_CHARS);
}

function redactOutput(output: string, env: NodeJS.ProcessEnv): string {
  const values = Object.entries(env).flatMap(([name, value]) =>
    !isBasicEnvironmentName(name) && value && value.length >= MIN_REDACTED_VALUE_CHARS ? [value] : []);
  for (const value of values.sort((a, b) => b.length - a.length)) output = output.replaceAll(value, '[redacted]');
  return output
    .replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:bearer|basic)\s+)[^\s,;"']+/gi, '$1[redacted]')
    .replace(/((?:[\w.-]*(?:token|password|secret|api[_-]?key))["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]');
}
