import { unsupportedNodeMessage } from './node-version.ts';
import { suppressSqliteExperimentalWarning } from './warnings.ts';

// Check before loading the CLI: older releases fail while linking `node:sqlite`.
const unsupported = unsupportedNodeMessage(process.versions.node);
if (unsupported) {
  process.stderr.write(`${unsupported}\n`);
  process.exit(1);
}

suppressSqliteExperimentalWarning();

try {
  const [{ runCli }, { handleLocalWorker }] = await Promise.all([
    import('./main.ts'),
    import('../services/local-runner.ts'),
  ]);
  const args = process.argv.slice(2);
  if (!handleLocalWorker(args)) {
    process.exitCode = runCli(args, { stdout: process.stdout, stderr: process.stderr });
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tabane-work: ${message}\n`);
  process.exitCode = 1;
}
