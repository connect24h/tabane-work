import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

// Consumer mail providers. An address at one of these domains (or a subdomain) is treated as personal.
const PERSONAL_EMAIL_DOMAINS = [
  'gmail.com', 'googlemail.com',
  'outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp', 'hotmail.co.uk', 'live.com', 'live.jp', 'msn.com',
  'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'ymail.com', 'rocketmail.com',
  'yahoo.com', 'yahoo.co.jp', 'yahoo.co.uk', 'yahoo.co.in', 'yahoo.co.id', 'yahoo.co.kr', 'yahoo.co.nz',
  'yahoo.ca', 'yahoo.de', 'yahoo.es', 'yahoo.fr', 'yahoo.ie', 'yahoo.in', 'yahoo.it', 'yahoo.gr', 'yahoo.se',
  'yahoo.com.ar', 'yahoo.com.au', 'yahoo.com.br', 'yahoo.com.cn', 'yahoo.com.hk', 'yahoo.com.mx',
  'yahoo.com.my', 'yahoo.com.ph', 'yahoo.com.sg', 'yahoo.com.tr', 'yahoo.com.tw', 'yahoo.com.vn',
  'proton.me', 'protonmail.com', 'pm.me', 'tutanota.com', 'tuta.io', 'fastmail.com', 'hey.com', 'zoho.com',
  'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com',
  'yandex.ru', 'yandex.com', 'mail.ru', 'qq.com', '163.com', '126.com', 'naver.com',
  'docomo.ne.jp', 'ezweb.ne.jp', 'au.com', 'softbank.ne.jp', 'i.softbank.jp', 'ymobile.ne.jp',
  'nifty.com', 'ocn.ne.jp', 'biglobe.ne.jp', 'so-net.ne.jp',
];

// Internal or organisation domains must not be committed here either, so they are supplied from the
// environment (comma separated), e.g. via a local shell profile, never hardcoded in this repository.
const EXTRA_DENY_DOMAINS = (process.env.PRIVACY_AUDIT_DENY_DOMAINS ?? '')
  .split(',')
  .map((domain) => domain.trim().toLowerCase().replace(/^@/, ''))
  .filter((domain) => domain.length > 0);

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/g;

function isDeniedDomain(domain) {
  const lower = domain.toLowerCase();
  return [...PERSONAL_EMAIL_DOMAINS, ...EXTRA_DENY_DOMAINS]
    .some((denied) => lower === denied || lower.endsWith(`.${denied}`));
}

function hasPersonalEmail(line) {
  for (const match of line.matchAll(EMAIL_REGEX)) {
    if (isDeniedDomain(match[1])) return true;
  }
  return false;
}

const FORBIDDEN_PATTERNS = [
  { label: 'private key header', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'OpenAI/Anthropic API key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'hardcoded /root/ path', regex: /\/root\// },
  { label: 'hardcoded home directory path', regex: /\/(?:home|Users)\/[^\s/]+\// },
  {
    label: 'personal email address',
    test: hasPersonalEmail,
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
      const matched = rule.test ? rule.test(line) : rule.regex.test(line);
      if (matched && !rule.allow?.(rel, line)) {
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
