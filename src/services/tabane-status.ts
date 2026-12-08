import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { debuglog } from 'node:util';
import { defaultStateDir } from '../config/local-config.ts';
import { hasFreshQuotaTimestamps, isActiveQuotaWindow, tabaneStatusSchema, type TabaneStatusOutput, type TabaneWindow } from '../domain/budget.ts';
import { assertPrivateDirectory, writePrivateState } from '../store/private-state.ts';

export interface StatusReaderOptions {
  readonly nodeBin?: string;
  readonly tabaneScript?: string;
  readonly tabaneBin?: string;
}

const debug = debuglog('tabane-work');

function resolveInvocation(options: StatusReaderOptions): { readonly cmd: string; readonly args: readonly string[] } {
  const explicitScript = options.tabaneScript ?? process.env.TABANE_CORE_SCRIPT;
  if (explicitScript) {
    return { cmd: options.nodeBin ?? process.execPath, args: [explicitScript, 'status', '--json'] };
  }
  const explicitBin = options.tabaneBin ?? process.env.TABANE_CORE_BIN;
  if (explicitBin) {
    return { cmd: explicitBin, args: ['status', '--json'] };
  }
  return { cmd: 'tabane', args: ['status', '--json'] };
}

function readCache(cachePath: string): TabaneWindow[] {
  try {
    assertPrivateDirectory(dirname(cachePath));
    return tabaneStatusSchema.shape.windows.parse(JSON.parse(readFileSync(cachePath, 'utf-8')));
  } catch {
    debug('Status cache is unavailable or invalid');
    return [];
  }
}

function writeCache(cachePath: string, windows: readonly TabaneWindow[]): void {
  try {
    writePrivateState(cachePath, JSON.stringify(windows));
  } catch {
    debug('Could not write status cache');
  }
}

function fillMissingSources(status: TabaneStatusOutput): TabaneStatusOutput {
  const cachePath = join(defaultStateDir(), 'status-cache.json');
  const now = Date.now();
  const cached = readCache(cachePath).filter((window) => isActiveQuotaWindow(window, now));
  // A partial snapshot could hide an account or the short window's hard stop.
  const rejectedSources = new Set(status.windows
    .filter((window) => !hasFreshQuotaTimestamps(window, now)).map((window) => window.source));
  const live = status.windows.filter((window) => !rejectedSources.has(window.source));
  const fresh = live.filter((window) => isActiveQuotaWindow(window, now));
  const presentSources = new Set(fresh.map((window) => window.source));
  const fallback = cached.filter((window) => !presentSources.has(window.source) && !rejectedSources.has(window.source));

  if (fresh.length > 0) {
    writeCache(cachePath, [...fresh, ...fallback]);
  }

  // Account numbers are local to a snapshot. Replace or restore each source's windows together.
  const restoredSources = new Set(fallback.map((window) => window.source));
  return { ...status, windows: [...live.filter((window) => !restoredSources.has(window.source)), ...fallback] };
}

export function readTabaneStatus(options: StatusReaderOptions = {}): TabaneStatusOutput {
  const { cmd, args } = resolveInvocation(options);
  const res = spawnSync(cmd, [...args], {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  // tabane status exits 2 when a window hits warning threshold, yet still emits valid JSON on stdout.
  const raw = res.stdout?.trim();
  if (!raw || res.error) {
    return { windows: [], failures: ['Tabane quota data is unavailable. Check tabane status and PATH.'], warning: false };
  }
  try {
    return fillMissingSources(tabaneStatusSchema.parse(JSON.parse(raw)));
  } catch {
    return { windows: [], failures: ['Tabane returned invalid quota data.'], warning: false };
  }
}
