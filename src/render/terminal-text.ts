// C0 and C1 controls (including ESC), DEL, and bidirectional marks, embeddings, overrides and isolates.
const UNSAFE_TERMINAL_CHARS = /[\p{Cc}\p{Bidi_Control}]/gu;
const NAMED: Readonly<Record<string, string>> = { '\t': '\\t', '\n': '\\n', '\r': '\\r' };

/** Makes worker- or user-supplied text visible as-is, so it cannot move the cursor or rewrite earlier lines. */
export function terminalSafe(text: string): string {
  return text.replace(UNSAFE_TERMINAL_CHARS, (char) => {
    const code = char.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    return NAMED[char] ?? (code <= 0xff ? `\\x${hex.padStart(2, '0')}` : `\\u${hex.padStart(4, '0')}`);
  });
}
