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
  const [{ runCli, startServe }, { handleLocalWorker }] = await Promise.all([
    import('./main.ts'),
    import('../services/local-runner.ts'),
  ]);
  const args = process.argv.slice(2);
  const rt = { stdout: process.stdout, stderr: process.stderr };
  if (args[0] === 'serve' && !args.includes('--help') && !args.includes('-h')) {
    const server = startServe(args.slice(1), rt);
    const stop = () => server.close();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } else if (!handleLocalWorker(args)) {
    process.exitCode = runCli(args, rt);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tabane-work: ${message}\n`);
  process.exitCode = 1;
}
