import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { debuglog } from 'node:util';
import { defaultStateDir } from '../config/local-config.ts';
import { tabaneStatusSchema, type TabaneStatusOutput, type TabaneWindow } from '../domain/budget.ts';

export interface StatusReaderOptions {
  readonly nodeBin?: string;
  readonly tabaneScript?: string;
  readonly tabaneBin?: string;
}

const DEFAULT_SCRIPT_CANDIDATES: readonly string[] = [
  '/usr/local/lib/tabane/tabane.mjs',
  '/usr/local/lib/node_modules/tabane/dist/tabane.mjs',
];
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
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
  for (const candidate of DEFAULT_SCRIPT_CANDIDATES) {
    if (existsSync(candidate)) {
      return { cmd: options.nodeBin ?? process.execPath, args: [candidate, 'status', '--json'] };
    }
  }
  return { cmd: 'tabane', args: ['status', '--json'] };
}

function isCacheable(window: TabaneWindow, now: number): boolean {
  const age = now - Date.parse(window.observedAt);
  return age >= 0 && age <= CACHE_TTL_MS &&
    window.usedPercent !== null && !window.stale && window.level !== 'reset' && window.level !== 'stale' &&
    (window.resetsAt === null || Date.parse(window.resetsAt) > now);
}

function readCache(cachePath: string): TabaneWindow[] {
  try {
    return tabaneStatusSchema.shape.windows.parse(JSON.parse(readFileSync(cachePath, 'utf-8')));
  } catch {
    debug('Status cache is unavailable or invalid');
    return [];
  }
}

function writeCache(cachePath: string, windows: readonly TabaneWindow[]): void {
  const dir = dirname(cachePath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tempDir = mkdtempSync(join(dir, '.status-cache-'));
    try {
      const tempPath = join(tempDir, 'status-cache.json');
      writeFileSync(tempPath, JSON.stringify(windows), { mode: 0o600 });
      // Readers see a complete snapshot even if another process is updating the cache.
      renameSync(tempPath, cachePath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } catch {
    debug('Could not write status cache');
  }
}

function fillMissingSources(status: TabaneStatusOutput): TabaneStatusOutput {
  const cachePath = join(defaultStateDir(), 'status-cache.json');
  const now = Date.now();
  const cached = readCache(cachePath).filter((window) => isCacheable(window, now));
  const fresh = status.windows.filter((window) => isCacheable(window, now));

  if (fresh.length > 0) {
    const freshSources = new Set(fresh.map((window) => window.source));
    writeCache(cachePath, [...fresh, ...cached.filter((window) => !freshSources.has(window.source))]);
  }

  const presentSources = new Set(status.windows.map((window) => window.source));
  const fallback = cached.filter((window) => !presentSources.has(window.source));
  return { ...status, windows: [...status.windows, ...fallback] };
}

export function readTabaneStatus(options: StatusReaderOptions = {}): TabaneStatusOutput {
  const { cmd, args } = resolveInvocation(options);
  const res = spawnSync(cmd, [...args], {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  // tabane status exits 2 when a window hits warning threshold, yet still emits valid JSON on stdout.
  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(`tabane status failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  return fillMissingSources(tabaneStatusSchema.parse(JSON.parse(raw)));
}
