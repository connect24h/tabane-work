import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminalSafe } from '../render/terminal-text.ts';
import type { ProjectRecord } from '../store/work-db.ts';
import type { TrustedWorktree } from './pardev-worktree.ts';
import { prepareSiblingFileDeps } from './sibling-file-deps.ts';

const INSTALLERS = [
  ['pnpm-lock.yaml', 'pnpm', 'install', '--frozen-lockfile'],
  ['package-lock.json', 'npm', 'ci'],
  ['yarn.lock', 'yarn', 'install', '--frozen-lockfile'],
] as const;
const COMMAND_TIMEOUT_MS = 300_000;
const OUTPUT_TAIL_CHARS = 4000;
const SUMMARY_CHARS = 600;
const FAILURE_LINE = /fail|✗|×|not ok|error TS/i;
const VERIFY_ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR', 'CI']);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface VerificationResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly output?: string;
}

interface CommandResult {
  readonly failure: string | undefined;
  readonly output: string;
}

function isBasicEnvironmentName(name: string): boolean {
  return VERIFY_ENV_NAMES.has(name) || name.startsWith('LC_');
}

/** Verification and dependency preparation get only basic locale and path variables, plus explicit pass-through names. */
export function verificationEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra = new Set((source.TABANE_WORK_VERIFY_ENV_PASSTHROUGH ?? '').split(',').map((name) => name.trim())
    .filter((name) => envName.test(name)));
  return Object.fromEntries(Object.entries(source).filter(([name, value]) => value !== undefined
    && (isBasicEnvironmentName(name) || extra.has(name))));
}

export function verifyWorktree(project: ProjectRecord, tree: TrustedWorktree): VerificationResult {
  if (project.autonomy.run_tests !== 'auto') {
    return { passed: true, summary: `verification skipped: run_tests is ${project.autonomy.run_tests}` };
  }
  if (!project.testCommand) return { passed: true, summary: 'verification skipped: no configured test command' };

  const cwd = tree.path;
  const options = { cwd, env: verificationEnvironment() };
  const output = prepareSiblingFileDeps(project.repoPath, cwd);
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

  const check = runCommand(['bash', '-c', project.testCommand], options);
  if (check.output) output.push(`Configured verification\n${check.output}`);
  return {
    passed: check.failure === undefined,
    summary: check.failure ? failureSummary('configured verification', check) : 'configured verification passed',
    output: output.join('\n\n'),
  };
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
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): CommandResult {
  try {
    const fd = openCaptureFile();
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

function openCaptureFile(): number {
  // An anonymous file lets verbose commands finish or time out without a pipe buffer limit or a raw log on disk by name.
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-verify-'));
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
  const values = Object.entries(env).flatMap(([name, value]) => !isBasicEnvironmentName(name) && value ? [value] : []);
  for (const value of values.sort((a, b) => b.length - a.length)) output = output.replaceAll(value, '[redacted]');
  return output
    .replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:bearer|basic)\s+)[^\s,;"']+/gi, '$1[redacted]')
    .replace(/((?:[\w.-]*(?:token|password|secret|api[_-]?key))["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]');
}
