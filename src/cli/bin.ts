import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
  const [{ runCliCommand, startServe }, { handleLocalWorker }, { startSiteServe }, { handlePardevSiblingFileDeps }] = await Promise.all([
    import('./main.ts'),
    import('../services/local-runner.ts'),
    import('./site-cli.ts'),
    import('../services/pardev-dispatch.ts'),
  ]);
  const args = process.argv.slice(2);
  if (['report', 'trace'].includes(args[0] ?? '') && process.env.TABANE_WORK_STRATUM_TRACE === undefined) {
    const sibling = fileURLToPath(new URL('./stratum-trace', import.meta.url));
    if (existsSync(sibling)) process.env.TABANE_WORK_STRATUM_TRACE = sibling;
  }
  const rt = { stdout: process.stdout, stderr: process.stderr };
  const wantsHelp = args.includes('--help') || args.includes('-h');
  const server = wantsHelp ? null : args[0] === 'serve' ? startServe(args.slice(1), rt)
    : args[0] === 'site' && args[1] === 'serve' ? startSiteServe(args.slice(2), rt) : null;
  if (server) {
    const stop = () => server.close();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } else if (!handleLocalWorker(args) && !handlePardevSiblingFileDeps(args)) {
    process.exitCode = await runCliCommand(args, rt);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tabane-work: ${message}\n`);
  process.exitCode = 1;
}
