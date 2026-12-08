import { runCli } from './main.ts';
import { handleLocalWorker } from '../services/local-runner.ts';

try {
  const args = process.argv.slice(2);
  if (!handleLocalWorker(args)) {
    process.exitCode = runCli(args, { stdout: process.stdout, stderr: process.stderr });
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tabane-work: ${message}\n`);
  process.exitCode = 1;
}
