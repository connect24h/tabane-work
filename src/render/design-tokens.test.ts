import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { BOARD_TOKENS, CLI_COLORS } from './work-board.ts';

// docs/design-tokens.md is a verbatim copy of tabane's token tables. Changing either side alone fails here.
const doc = readFileSync(new URL('../../docs/design-tokens.md', import.meta.url), 'utf-8');

function table(heading: string): readonly string[][] {
  const section = doc.split(/^## /m).find((part) => part.startsWith(heading));
  if (section === undefined) throw new Error(`Missing section: ${heading}`);
  return section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !/^\| -/.test(line))
    .slice(1)
    .map((line) => line.slice(1, -1).split(' | ').map((cell) => cell.trim().replace(/^`(.*)`$/, '$1')));
}

const pick = (rows: readonly string[][], column: number) =>
  Object.fromEntries(rows.map((row) => [row[0], row[column]]));

it('matches the canonical colour and elevation tokens in both themes', () => {
  const rows = table('Colour and elevation');
  expect(BOARD_TOKENS.light).toEqual(pick(rows, 1));
  expect(BOARD_TOKENS.dark).toEqual(pick(rows, 2));
});

it('matches the canonical type, spacing, radius and motion tokens', () => {
  expect(BOARD_TOKENS.shared).toEqual(pick(table('Type, spacing'), 1));
});

it('uses the canonical CLI colours', () => {
  const rows = pick(table('Data colours'), 1);
  expect(CLI_COLORS).toEqual({ claude: rows.Claude, codex: rows.Codex, agy: rows['Gemini (agy)'] });
});
