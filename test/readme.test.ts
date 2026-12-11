import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf-8');
const sections = (text: string) => text.match(/^## .+$/gm) ?? [];

it('keeps the Japanese README in step with the English sections', () => {
  expect(sections(read('README.ja.md'))).toHaveLength(sections(read('README.md')).length);
});

it.each(['README.md', 'README.ja.md'])('documents every example config key in %s', (name) => {
  const keys = Object.keys(JSON.parse(read('examples/config.example.json')) as Record<string, unknown>);
  const text = read(name);
  for (const key of [...keys, 'timeZone', 'agyModel', 'workerAccounts']) expect(text).toContain(`\`${key}\``);
});
