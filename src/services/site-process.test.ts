import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SITE_TOKEN_ENV } from './site-config.ts';
import { runSiteProcess } from './site-process.ts';

const INTERRUPTED = 'Site command interrupted.';
const LONG_TIMEOUT_MS = 30_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await delay(20);
  }
  return true;
}

describe('runSiteProcess', () => {
  let dir: string;

  function run(script: string, options: { timeoutMs?: number; input?: string; capture?: boolean; signal?: AbortSignal } = {}) {
    return runSiteProcess(process.execPath, ['-e', script], {
      cwd: dir,
      signal: options.signal ?? new AbortController().signal,
      timeoutMs: options.timeoutMs ?? LONG_TIMEOUT_MS,
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.capture === undefined ? {} : { capture: options.capture }),
    });
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-site-process-')));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('interrupts a command whose captured output exceeds 64 KiB', async () => {
    const script = `
      process.stdout.write('x'.repeat(64 * 1024 + 1));
      setInterval(() => {}, 1000);
    `;
    await expect(run(script, { capture: true })).rejects.toThrow(INTERRUPTED);
  });

  it('returns captured output of exactly 64 KiB', async () => {
    const result = await run(`process.stdout.write('x'.repeat(64 * 1024));`, { capture: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toHaveLength(64 * 1024);
  });

  it('kills the whole process group when the timeout expires', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
      setInterval(() => {}, 1000);
    `;
    await expect(run(script, { timeoutMs: 2000 })).rejects.toThrow(INTERRUPTED);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(await waitUntil(() => !isAlive(pid), 5000)).toBe(true);
  });

  it('throws before spawning when the signal is already aborted', () => {
    const marker = join(dir, 'spawned');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1');`;
    expect(() => run(script, { signal: AbortSignal.abort() })).toThrow();
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects when the command cannot be launched', async () => {
    const missing = join(dir, 'missing-command');
    const options = { cwd: dir, signal: new AbortController().signal, timeoutMs: LONG_TIMEOUT_MS };
    await expect(runSiteProcess(missing, [], options)).rejects.toThrow('Could not launch site command.');
  });

  it('hides the site token and inherited GIT_* variables from the child', async () => {
    vi.stubEnv('GIT_DIR', join(dir, 'elsewhere.git'));
    vi.stubEnv(SITE_TOKEN_ENV, 'fixture-token');
    vi.stubEnv('TABANE_WORK_SITE_PROCESS_FIXTURE', 'kept');
    const script = `
      const names = ['GIT_DIR', ${JSON.stringify(SITE_TOKEN_ENV)}, 'GIT_TERMINAL_PROMPT', 'TABANE_WORK_SITE_PROCESS_FIXTURE'];
      process.stdout.write(JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))));
    `;
    const result = await run(script, { capture: true });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      GIT_DIR: null,
      [SITE_TOKEN_ENV]: null,
      GIT_TERMINAL_PROMPT: '0',
      TABANE_WORK_SITE_PROCESS_FIXTURE: 'kept',
    });
  });

  it('delivers input on stdin and returns the exit code and stdout', async () => {
    const script = `
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { input += chunk; });
      process.stdin.on('end', () => {
        process.stdout.write(input.toUpperCase(), () => process.exit(7));
      });
    `;
    expect(await run(script, { input: 'hello site\n', capture: true })).toEqual({ code: 7, stdout: 'HELLO SITE\n' });
  });

  it('returns an empty stdout when output is not captured', async () => {
    expect(await run(`process.stdout.write('ignored'); process.exitCode = 3;`)).toEqual({ code: 3, stdout: '' });
  });
});
