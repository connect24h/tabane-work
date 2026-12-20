import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { WORKER_NAMES, type WorkerName } from '../domain/budget.ts';
import { MAX_GIT_OUTPUT_BYTES, SAFE_GIT_ARGS } from './git-safety.ts';

const workerName = z.enum(WORKER_NAMES);

export function detectInteractiveWorkers(psOutput?: string): ReadonlySet<WorkerName> {
  const workers = new Set<WorkerName>();
  try {
    const output = psOutput ?? execFileSync('ps', ['-eo', 'tty=,comm='], { encoding: 'utf-8', timeout: 5_000 });
    for (const line of output.split('\n')) {
      // BSD ps may abbreviate /dev/ttysNNN as sNNN.
      const match = /^\s*(?:\/dev\/)?(?:pts\/\d+|tty\S*|s\d+|console)\s+(.+?)\s*$/.exec(line);
      if (!match?.[1]) continue;
      const worker = workerName.safeParse(basename(match[1]));
      if (worker.success) workers.add(worker.data);
    }
  } catch {
    return workers;
  }
  return workers;
}

function gitOutput(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', [...SAFE_GIT_ARGS, '--no-optional-locks', '-C', repoPath, ...args], {
    encoding: 'utf-8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isRepoRecentlyActive(repoPath: string, now = new Date(), windowMinutes = 15): boolean {
  const end = now.getTime();
  const start = end - windowMinutes * 60_000;
  const isRecent = (timestamp: number) => timestamp >= start && timestamp <= end;

  try {
    const root = gitOutput(repoPath, ['rev-parse', '--show-toplevel']).trim();
    const head = spawnSync('git', [...SAFE_GIT_ARGS, '-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 5_000,
    });
    if (head.status !== 0 && head.status !== 1) return false;
    if (head.status === 0) {
      const committedAt = Number(gitOutput(root, ['log', '-1', '--format=%ct']).trim());
      if (isRecent(committedAt * 1_000)) return true;
    }

    // Disabling rename detection keeps each changed filename in its own NUL-delimited record.
    const status = gitOutput(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
    return status.split('\0').filter(Boolean).some((entry) => {
      const stat = lstatSync(join(root, entry.slice(3)), { throwIfNoEntry: false });
      return stat !== undefined && isRecent(stat.mtimeMs);
    });
  } catch {
    return false;
  }
}
