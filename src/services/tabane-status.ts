import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tabaneStatusSchema, type TabaneStatusOutput } from '../domain/budget.ts';

export interface StatusReaderOptions {
  readonly nodeBin?: string;
  readonly tabaneScript?: string;
  readonly tabaneBin?: string;
}

const DEFAULT_SCRIPT_CANDIDATES: readonly string[] = [
  '/usr/local/lib/tabane/tabane.mjs',
  '/usr/local/lib/node_modules/tabane/dist/tabane.mjs',
];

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
  return tabaneStatusSchema.parse(JSON.parse(raw));
}
