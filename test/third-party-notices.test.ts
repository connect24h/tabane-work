import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const notices = join(root, 'THIRD_PARTY_NOTICES.md');
const check = (path: string) => spawnSync(process.execPath, ['scripts/third-party-notices.mjs', '--check', path], {
  cwd: root, encoding: 'utf-8', timeout: 60_000,
});

it('lists each bundled package with its installed version and full license', () => {
  const text = readFileSync(notices, 'utf-8');
  for (const name of ['yaml', 'zod']) {
    const manifest = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf-8')) as { version: string };
    expect(text).toContain(`## ${name} ${manifest.version}`);
    expect(text).toContain(readFileSync(join(root, 'node_modules', name, 'LICENSE'), 'utf-8').trim());
  }
  const result = check(notices);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

it('detects notices that no longer match the bundle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-notices-'));
  try {
    const stale = join(dir, 'THIRD_PARTY_NOTICES.md');
    writeFileSync(stale, readFileSync(notices, 'utf-8').replace(/^## zod \S+$/m, '## zod 0.0.1'));
    const result = check(stale);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pnpm build');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ships the notices in the npm package', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as { files: string[] };
  expect(manifest.files).toContain('THIRD_PARTY_NOTICES.md');
});
