const SQLITE_EXPERIMENTAL = /^SQLite is an experimental feature\b/;

type EmitWarningArgs = Parameters<NodeJS.Process['emitWarning']>;

function isSqliteExperimental([warning, typeOrOptions]: readonly unknown[]): boolean {
  if (warning instanceof Error) return warning.name === 'ExperimentalWarning' && SQLITE_EXPERIMENTAL.test(warning.message);
  const type = typeof typeOrOptions === 'string'
    ? typeOrOptions
    : (typeOrOptions as { type?: unknown } | undefined)?.type;
  return type === 'ExperimentalWarning' && typeof warning === 'string' && SQLITE_EXPERIMENTAL.test(warning);
}

/**
 * Drops the warning that Node.js prints on every run when `node:sqlite` loads. Other warnings, including other
 * experimental features, still reach stderr.
 */
export function suppressSqliteExperimentalWarning(proc: Pick<NodeJS.Process, 'emitWarning'> = process): void {
  const emitWarning = proc.emitWarning.bind(proc) as (...args: EmitWarningArgs) => void;
  proc.emitWarning = ((...args: EmitWarningArgs) => {
    if (!isSqliteExperimental(args)) emitWarning(...args);
  }) as NodeJS.Process['emitWarning'];
}
