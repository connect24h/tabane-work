import { chmod, copyFile, readFile } from 'node:fs/promises';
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

const explorer = fileURLToPath(new URL('../dist/tabane-stratum.mjs', import.meta.url));
await build({
  ...bundleOptions,
  entryPoints: ['scripts/trace-explorer/generate.mjs'],
  outfile: explorer,
  banner: { js: "#!/usr/bin/env node\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await chmod(explorer, 0o755);
for (const file of ['page.html', 'style.css', 'viewer.js']) {
  await copyFile(new URL('./trace-explorer/' + file, import.meta.url), new URL('../dist/' + file, import.meta.url));
}
