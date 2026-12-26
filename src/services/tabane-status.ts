import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { debuglog } from 'node:util';
import { defaultStateDir, type QuotaSource } from '../config/local-config.ts';
import { hasFreshQuotaTimestamps, isActiveQuotaWindow, tabaneStatusSchema, type TabaneStatusOutput, type TabaneWindow } from '../domain/budget.ts';
import { assertPrivateDirectory, writePrivateState } from '../store/private-state.ts';

export interface StatusReaderOptions {
  readonly nodeBin?: string;
  readonly tabaneScript?: string;
  readonly tabaneBin?: string;
  readonly quotaSource?: QuotaSource;
}

const debug = debuglog('tabane-work');

function resolveInvocation(options: StatusReaderOptions, source: QuotaSource): { readonly cmd: string; readonly args: string[] } {
  const args = source === 'ledger' ? ['status', '--ledger', '--json'] : ['status', '--json'];
  const explicitScript = options.tabaneScript ?? process.env.TABANE_CORE_SCRIPT;
  if (explicitScript) {
    return { cmd: options.nodeBin ?? process.execPath, args: [explicitScript, ...args] };
  }
  const explicitBin = options.tabaneBin ?? process.env.TABANE_CORE_BIN;
  return { cmd: explicitBin || 'tabane', args };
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

function fillMissingSources(status: TabaneStatusOutput, source: QuotaSource): TabaneStatusOutput {
  const cachePath = join(defaultStateDir(), `status-cache-${source}.json`);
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
  return {
    ...status,
    ...(restoredSources.size && { cachedSources: [...restoredSources] }),
    windows: [...live.filter((window) => !restoredSources.has(window.source)), ...fallback],
  };
}

function runStatus(options: StatusReaderOptions, source: QuotaSource): TabaneStatusOutput | string {
  const { cmd, args } = resolveInvocation(options, source);
  const res = spawnSync(cmd, args, {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  // Failures and warnings use exit codes 1 and 2 and can still include usable windows on stdout.
  const raw = res.stdout?.trim();
  if (!raw || res.error) {
    return 'Tabane quota data is unavailable. Check tabane status and PATH.';
  }
  try {
    return tabaneStatusSchema.parse(JSON.parse(raw));
  } catch {
    return 'Tabane returned invalid quota data.';
  }
}

export function readTabaneStatus(options: StatusReaderOptions = {}): TabaneStatusOutput {
  const useLedger = options.quotaSource === 'ledger';
  let ledgerState: TabaneStatusOutput['ledgerState'];
  if (useLedger) {
    const ledger = runStatus(options, 'ledger');
    if (typeof ledger !== 'string') {
      if (ledger.windows.length > 0) return fillMissingSources(ledger, 'ledger');
      ledgerState = ledger.ledgerState;
    }
  }

  const local = runStatus(options, 'local');
  const status = typeof local === 'string'
    ? { windows: [], failures: [local], warning: false }
    : fillMissingSources(local, 'local');
  return useLedger ? {
    ...status, ...(ledgerState && { ledgerState }), failures: [...status.failures, 'Shared ledger quota is unavailable. Using local quota status.'],
  } : status;
}
