import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./test/temporary-fixtures.ts'],
    // Tests must not write to the user's cache folder; those that cover it pass their own environment.
    env: { TABANE_WORK_CACHE: '0' },
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/cli/bin.ts'],
    },
  },
});
