/**
 * Returns an error message when this Node.js release lacks the unflagged `node:sqlite` module.
 * The flag was removed in 22.13.0 and 23.4.0.
 */
export function unsupportedNodeMessage(version: string): string | null {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major === 23) {
    return minor >= 4
      ? null
      : `tabane-work requires Node.js 22.13 or later, and 23.4 or later on Node.js 23 (found v${version})`;
  }
  const supported = major > 23 || (major === 22 && minor >= 13);
  return supported ? null : `tabane-work requires Node.js 22.13 or later (found v${version})`;
}
