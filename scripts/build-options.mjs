import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));

/** esbuild options shared by the build and by the third-party notice generator. */
export const bundleOptions = {
  absWorkingDir: root,
  entryPoints: ['src/cli/bin.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['node:*'],
  metafile: true,
};
