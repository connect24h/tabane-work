const MINIMUM = [22, 13] as const;

/** Returns an error message when this Node.js release lacks the unflagged `node:sqlite` module. */
export function unsupportedNodeMessage(version: string): string | null {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const supported = major > MINIMUM[0] || (major === MINIMUM[0] && minor >= MINIMUM[1]);
  return supported ? null : `tabane-work requires Node.js ${MINIMUM.join('.')} or later (found v${version})`;
}
