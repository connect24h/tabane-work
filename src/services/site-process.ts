import { spawn } from 'node:child_process';
import { SITE_TOKEN_ENV } from './site-config.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

interface SiteProcessOptions {
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly input?: string;
  readonly capture?: boolean;
}

function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    name !== SITE_TOKEN_ENV && !name.startsWith('GIT_')));
}

export function runSiteProcess(
  command: string, args: readonly string[], options: SiteProcessOptions,
): Promise<{ code: number; stdout: string }> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd, env: { ...childEnvironment(), GIT_TERMINAL_PROMPT: '0' }, detached: true,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', options.capture ? 'pipe' : 'ignore', 'ignore'],
    });
    let used = 0;
    let overflow = false;
    const output: Buffer[] = [];
    const stop = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The process group may already have exited.
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      used += chunk.length;
      if (used <= MAX_OUTPUT_BYTES) output.push(chunk);
      else { overflow = true; stop(); }
    });
    child.on('error', () => reject(new Error('Could not launch site command.')));
    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || overflow || code === null) reject(new Error('Site command interrupted.'));
      else resolve({ code, stdout: Buffer.concat(output).toString('utf8') });
    });
    child.stdin?.on('error', () => stop());
    child.stdin?.end(options.input);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}
