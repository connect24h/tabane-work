import { chmod, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { z } from 'zod';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = z
  .object({ version: z.string().min(1) })
  .parse(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8')));
const output = fileURLToPath(new URL('../dist/tabane-work.mjs', import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: ['src/cli/bin.ts'],
  outfile: output,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: [
      '#!/usr/bin/env -S node --no-warnings=ExperimentalWarning',
      "import { createRequire as __twCreateRequire } from 'node:module';",
      'const require = __twCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  external: ['node:*'],
  define: { __TABANE_WORK_VERSION__: JSON.stringify(manifest.version) },
  minify: false,
  legalComments: 'inline',
});
await chmod(output, 0o755);
