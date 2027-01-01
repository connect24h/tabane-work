import { temporaryDirectory } from './temporary-dirs.ts';
import { cacheEnvironment } from './cache-dirs.ts';

export const COMMAND_TIMEOUT_MS = 300_000;
const VERIFY_ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR', 'CI']);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isBasicEnvironmentName(name: string): boolean {
  return VERIFY_ENV_NAMES.has(name) || name.startsWith('LC_');
}

/** Verification and dependency preparation get only basic locale and path variables, plus explicit pass-through names. */
export function verificationEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra = new Set((source.TABANE_WORK_VERIFY_ENV_PASSTHROUGH ?? '').split(',').map((name) => name.trim())
    .filter((name) => envName.test(name)));
  return Object.fromEntries(Object.entries(source).filter(([name, value]) => value !== undefined
    && (isBasicEnvironmentName(name) || extra.has(name))));
}

/** What verification and dependency preparation run with: the allowlist, with temporary files and caches on disk. */
export function verificationProcessEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv & { TMPDIR: string } {
  return {
    ...verificationEnvironment(source), ...cacheEnvironment('verify', source),
    TMPDIR: temporaryDirectory('verify', true, source),
  };
}
