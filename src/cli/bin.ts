import { runCli } from './main.ts';

try {
  process.exitCode = runCli(process.argv.slice(2), {
    stdout: process.stdout,
    stderr: process.stderr,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tabane-work: ${message}\n`);
  process.exitCode = 1;
}
