import { vi } from 'vitest';

// The sandbox permits fixtures under /tmp only. Model a different system tmpfs for these tests.
vi.mock('../src/services/temporary-base.ts', async (importOriginal) => {
  const base = await importOriginal<typeof import('../src/services/temporary-base.ts')>();
  return {
    ...base,
    temporaryParent: (env: NodeJS.ProcessEnv) => base.temporaryParent(env, '/fixture-tmpfs'),
  };
});
