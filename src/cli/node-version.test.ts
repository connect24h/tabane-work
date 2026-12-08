import { expect, it } from 'vitest';
import { unsupportedNodeMessage } from './node-version.ts';

it.each(['22.5.0', '22.12.0', '20.18.1', '18.0.0'])('rejects Node.js %s before node:sqlite is loaded', (version) => {
  expect(unsupportedNodeMessage(version)).toBe(`tabane-work requires Node.js 22.13 or later (found v${version})`);
});

it.each(['22.13.0', '22.20.7', '23.0.0', '24.1.0'])('accepts Node.js %s', (version) => {
  expect(unsupportedNodeMessage(version)).toBeNull();
});
