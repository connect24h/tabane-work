import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';

const identity = z.object({
  env: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  displayName: z.string().trim().min(1).max(48).regex(/^[^\p{Cc}]+$/u).optional(),
});

// Match tabane's config path without requiring its binary or reading the ledger.
function configDirectory(): string {
  const explicit = process.env.TABANE_CONFIG_DIR;
  if (explicit) {
    if (explicit.startsWith('~/')) return join(homedir(), explicit.slice(2));
    if (!isAbsolute(explicit)) throw new Error('Expected an absolute TABANE_CONFIG_DIR');
    return explicit;
  }
  const windows = process.platform === 'win32';
  const base = windows ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
  const fallback = windows ? 'AppData/Roaming' : '.config';
  return join(base && isAbsolute(base) ? base : join(homedir(), fallback), 'tabane');
}

export function taskEnvironment(): { local: string; displayName?: string; snapshots: never[] } | undefined {
  const path = join(configDirectory(), 'config.json');
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  try {
    if (info.isFile() && info.size <= 1024 * 1024) {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      const { env, displayName } = identity.parse(raw);
      return { local: env, ...(displayName ? { displayName } : {}), snapshots: [] };
    }
  } catch {
    // Do not include config contents or paths in diagnostics.
  }
  throw new Error('Cannot read the tabane environment ID or display name');
}

// Never label local DB records with the identity of a different dashboard.
export function verifyEnvironment(input: unknown): unknown {
  const current = taskEnvironment();
  if (!current) return input;
  if (!input || typeof input !== 'object' || !('local' in input) || current.local !== input.local) {
    throw new Error('Export does not match the local tabane environment ID');
  }
  return { ...input, displayName: current.displayName };
}
