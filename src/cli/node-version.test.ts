import { expect, it } from 'vitest';
import { unsupportedNodeMessage } from './node-version.ts';

it.each(['22.5.0', '22.12.0', '20.18.1', '18.0.0'])('rejects Node.js %s before node:sqlite is loaded', (version) => {
  expect(unsupportedNodeMessage(version)).toBe(`tabane-work requires Node.js 22.13 or later (found v${version})`);
});

it.each(['23.0.0', '23.3.0'])('rejects Node.js %s, which still flags node:sqlite', (version) => {
  expect(unsupportedNodeMessage(version)).toBe(
    `tabane-work requires Node.js 22.13 or later, and 23.4 or later on Node.js 23 (found v${version})`,
  );
});

it.each(['22.13.0', '22.20.7', '23.4.0', '23.11.1', '24.1.0', '25.0.0'])('accepts Node.js %s', (version) => {
  expect(unsupportedNodeMessage(version)).toBeNull();
});
