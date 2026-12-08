import { chmod, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { z } from 'zod';
import { bundleOptions } from './build-options.mjs';
import { writeNotices } from './third-party-notices.mjs';

const manifest = z
  .object({ version: z.string().min(1) })
  .parse(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8')));
const output = fileURLToPath(new URL('../dist/tabane-work.mjs', import.meta.url));

const { metafile } = await build({
  ...bundleOptions,
  outfile: output,
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __twCreateRequire } from 'node:module';",
      'const require = __twCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  define: { __TABANE_WORK_VERSION__: JSON.stringify(manifest.version) },
  minify: false,
  legalComments: 'inline',
});
await chmod(output, 0o755);
// The bundle contains these packages, so their licenses ship with it.
writeNotices(metafile);
