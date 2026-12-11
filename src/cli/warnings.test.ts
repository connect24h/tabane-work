import { describe, expect, it, vi } from 'vitest';
import { suppressSqliteExperimentalWarning } from './warnings.ts';

const SQLITE = 'SQLite is an experimental feature and might change at any time';

function fakeProcess() {
  const emitWarning = vi.fn();
  const proc = { emitWarning } as unknown as Pick<NodeJS.Process, 'emitWarning'>;
  suppressSqliteExperimentalWarning(proc);
  return { proc, emitWarning };
}

describe('suppressSqliteExperimentalWarning', () => {
  it('drops only the node:sqlite experimental warning', () => {
    const { proc, emitWarning } = fakeProcess();
    proc.emitWarning(SQLITE, 'ExperimentalWarning');
    proc.emitWarning(SQLITE, { type: 'ExperimentalWarning' });
    proc.emitWarning(Object.assign(new Error(SQLITE), { name: 'ExperimentalWarning' }));
    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('passes every other warning through unchanged', () => {
    const { proc, emitWarning } = fakeProcess();
    proc.emitWarning('The fetch API is an experimental feature', 'ExperimentalWarning');
    proc.emitWarning(SQLITE, 'DeprecationWarning', 'DEP0000');
    proc.emitWarning(SQLITE);
    expect(emitWarning.mock.calls).toEqual([
      ['The fetch API is an experimental feature', 'ExperimentalWarning'],
      [SQLITE, 'DeprecationWarning', 'DEP0000'],
      [SQLITE],
    ]);
  });

  it('intercepts the warning that loading node:sqlite emits', () => {
    const original = process.emitWarning;
    const seen = vi.fn();
    process.emitWarning = seen as typeof process.emitWarning;
    try {
      suppressSqliteExperimentalWarning(process);
      // The same call Node.js makes for an experimental built-in module.
      process.emitWarning(SQLITE, 'ExperimentalWarning');
      process.emitWarning('Something else', 'Warning');
      expect(seen.mock.calls).toEqual([['Something else', 'Warning']]);
    } finally {
      process.emitWarning = original;
    }
  });
});
