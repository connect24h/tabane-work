import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const FORBIDDEN_PATTERNS = [
  { label: 'private key header', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'OpenAI/Anthropic API key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'hardcoded /root/ path', regex: /\/root\// },
  { label: 'hardcoded home directory path', regex: /\/(?:home|Users)\/[^\s/]+\// },
  {
    label: 'personal gmail address',
    regex: /[a-zA-Z0-9._%+-]+@gmail\.com/i,
    // Bundled packages' licenses require keeping their copyright lines. The notices are generated from
    // node_modules and a test fails if they are edited, so only those lines are exempt.
    allow: (rel, line) => rel === 'THIRD_PARTY_NOTICES.md' && line.startsWith('Copyright '),
  },
];

const IGNORE_FILES = new Set(['pnpm-lock.yaml', 'scripts/privacy-audit.mjs']);

function listCandidateFiles() {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf-8' },
  );
  return out
    .split('\0')
    .filter((line) => line.length > 0 && !IGNORE_FILES.has(line));
}

const violations = [];
for (const rel of listCandidateFiles()) {
  if (/(?:^|\/)\.env(\.|$)/i.test(rel) || /\.(?:key|pem|age|db|sqlite)$/i.test(rel)) {
    violations.push(`${rel}: forbidden sensitive file extension`);
    continue;
  }
  const fullPath = resolve(root, rel);
  if (!lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
  const content = readFileSync(fullPath, 'utf-8');
  const lines = content.split('\n');
  lines.forEach((line, idx) => {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(line) && !rule.allow?.(rel, line)) {
        violations.push(`${rel}:${idx + 1}: matched ${rule.label}`);
      }
    }
  });
}

if (violations.length > 0) {
  process.stderr.write(`Privacy/secret audit failed:\n${violations.map((v) => `  - ${v}`).join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('Privacy/secret audit passed.\n');
