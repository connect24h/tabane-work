import { describe, expect, it } from 'vitest';
import { terminalSafe } from './terminal-text.ts';

// Built from code points so the source stays plain ASCII and the inputs are reviewable.
const RLO = String.fromCodePoint(0x202e);
const LRI = String.fromCodePoint(0x2066);
const PDI = String.fromCodePoint(0x2069);

describe('terminalSafe', () => {
  it('escapes ESC so escape sequences are shown instead of interpreted', () => {
    expect(terminalSafe('a\x1b[2Jb')).toBe('a\\x1b[2Jb');
  });

  it('escapes C1 controls such as CSI', () => {
    expect(terminalSafe('a\x9b31mb')).toBe('a\\x9b31mb');
  });

  it('escapes DEL and other C0 controls', () => {
    expect(terminalSafe('a\x7fb\x00c\x07')).toBe('a\\x7fb\\x00c\\x07');
  });

  it('escapes bidirectional overrides and isolates as \\uXXXX', () => {
    expect(terminalSafe(`a${RLO}b`)).toBe('a\\u202eb');
    expect(terminalSafe(`a${LRI}b${PDI}`)).toBe('a\\u2066b\\u2069');
  });

  it('escapes tab, newline and carriage return by name', () => {
    expect(terminalSafe('a\tb\nc\rd')).toBe('a\\tb\\nc\\rd');
  });

  it('leaves normal text, including Japanese, unchanged', () => {
    const text = 'Task #409: テストを追加する — done (100%) 🎉';
    expect(terminalSafe(text)).toBe(text);
    expect(terminalSafe('')).toBe('');
  });
});
