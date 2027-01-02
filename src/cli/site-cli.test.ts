import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { syncSites, type SiteSyncReport } from '../services/site-sync.ts';
import { WorkDb } from '../store/work-db.ts';
import { runCli, type CliRuntime } from './main.ts';

// `site sync` runs the real service unless a test supplies a report.
vi.mock('../services/site-sync.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/site-sync.ts')>();
  return { ...actual, syncSites: vi.fn(actual.syncSites) };
});

const NOW = new Date('2026-12-01T00:00:00.000Z');
const ADD = ['add', 'demo-site', '--os', 'macos', '--worker', 'codex'];
let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-site-cli-'));
  dbPath = join(dir, 'work.db');
  vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'config.json'));
  vi.stubEnv('TABANE_WORK_STATE_DIR', dir);
  vi.mocked(syncSites).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function exec(args: readonly string[], overrides: Partial<CliRuntime> = {}) {
  let out = '';
  let err = '';
  const code = runCli(['site', ...args], {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    now: () => NOW, dbPath, isInteractive: false, ...overrides,
  });
  return { code, out, err };
}

function registerProjects(ids: readonly string[]): void {
  const db = new WorkDb(dbPath);
  try {
    for (const id of ids) {
      db.upsertProject({
        id, repoPath: join(dir, 'repo'), defaultBranch: 'main', priority: 50, concurrency: 1,
        testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
        autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
      }, NOW);
    }
  } finally {
    db.close();
  }
}

it('registers repeated options and exposes only public site data in both list formats', () => {
  registerProjects(['demo', 'tools']);
  const added = exec([...ADD, '--worker', 'claude', '--project', 'demo', '--project', 'tools',
    '--account', 'codex=primary', '--account', 'claude=secondary']);
  expect(added).toMatchObject({ code: 0, err: '', out: /^[A-Za-z0-9_-]{43}\n$/ });
  const token = added.out.trim();
  const hash = createHash('sha256').update(token).digest('hex');
  const json = exec(['list', '--json']);
  expect(JSON.parse(json.out)).toEqual([{
    id: 'demo-site', os: 'macos', workers: ['codex', 'claude'], projects: ['demo', 'tools'],
    accounts: { codex: 'primary', claude: 'secondary' }, status: 'active', freeDiskGb: null, lastSeenAt: null,
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  }]);
  const plain = exec(['list']);
  expect(plain.out).toMatch(/demo-site.*macos.*active/);
  for (const result of [json, plain]) {
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(token);
    expect(result.out).not.toContain(hash);
  }
});

it('renders stored text safely and keeps JSON values round-trippable', () => {
  const label = 'demo\x1b[2J\u009b2J\u202e\n';
  expect(exec([...ADD, '--account', `codex=${label}`]).code).toBe(0);
  const plain = exec(['list']).out;
  const json = exec(['list', '--json']).out;
  expect(plain).toContain('demo\\x1b[2J\\x9b2J\\u202e\\n');
  expect(JSON.parse(json)).toMatchObject([{ accounts: { codex: label } }]);
  for (const output of [plain, json]) {
    for (const char of ['\x1b', '\u009b', '\u202e']) expect(output).not.toContain(char);
  }
});

it('rejects invalid CLI arguments without writing a site', () => {
  for (const args of [
    ['add', 'demo-site', '--os', 'wsl'], ['add', 'demo-site', '--worker', 'codex'],
    [...ADD, '--worker', 'other'], [...ADD, '--project', 'missing'],
    [...ADD, '--account', 'codex'], [...ADD, '--account', 'other=primary'],
    [...ADD, '--account', 'codex='], ['list', 'extra'], ['pause', 'demo-site', 'extra'],
  ]) expect(() => exec(args)).toThrow();
  expect(JSON.parse(exec(['list', '--json']).out)).toEqual([]);
});

it('pauses, rotates and resumes a site through the CLI', () => {
  const first = exec(ADD).out.trim();
  expect(exec(['pause', 'demo-site']).code).toBe(0);
  expect(JSON.parse(exec(['list', '--json']).out)).toMatchObject([{ status: 'paused' }]);
  const rotated = exec(['rotate-token', 'demo-site']);
  expect(rotated).toMatchObject({ code: 0, err: '', out: /^[A-Za-z0-9_-]{43}\n$/ });
  expect(exec(['resume', 'demo-site']).code).toBe(0);
  const db = new WorkDb(dbPath);
  try {
    expect(db.sites.verifySiteToken('demo-site', first)).toBe(false);
    expect(db.sites.verifySiteToken('demo-site', rotated.out.trim())).toBe(true);
  } finally {
    db.close();
  }
});

it('removes a site only with an interactive confirmation or explicit --yes', () => {
  const confirm = vi.fn(() => false);
  expect(exec(ADD).code).toBe(0);
  expect(exec(['remove', 'demo-site'], { confirm })).toMatchObject({ code: 1, out: /--yes/ });
  expect(confirm).not.toHaveBeenCalled();
  expect(exec(['remove', 'demo-site'], { confirm, isInteractive: true }).code).toBe(1);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/demo-site.*\[y\/N\]/));
  expect(JSON.parse(exec(['list', '--json']).out)).toHaveLength(1);
  expect(exec(['remove', 'demo-site'], { isInteractive: true, confirm: () => true }).code).toBe(0);
  expect(JSON.parse(exec(['list', '--json']).out)).toEqual([]);
  expect(exec(ADD).code).toBe(0);
  expect(exec(['remove', 'demo-site', '--yes'], { confirm }).code).toBe(0);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(JSON.parse(exec(['list', '--json']).out)).toEqual([]);
});

it('lists site attempts and releases a task only after confirmation or --yes', () => {
  registerProjects(['demo']);
  const token = exec([...ADD, '--project', 'demo']).out.trim();
  const db = new WorkDb(dbPath);
  try {
    const task = db.createTask({
      projectId: 'demo', title: 'Fixture', description: '', kind: 'implement', category: 'feature',
      risk: 'low', priority: 50, proposed: false, createdBy: 'user',
    }, NOW);
    const auth = { id: 'demo-site', token };
    db.siteAttempts.operate(auth, { action: 'heartbeat', freeDiskGb: 30 }, NOW);
    const reply = db.siteAttempts.operate(auth, { action: 'claim', worker: 'codex' }, NOW);
    if (reply.kind !== 'claimed') throw new Error('No site attempt created');
    const { id } = reply.claim.attempt;
    const release = ['attempt', 'release', id];
    expect(exec(['attempt', 'list']).out).toContain(id);
    expect(JSON.parse(exec(['attempt', 'list', '--json']).out)).toMatchObject([{ id, status: 'running' }]);
    expect(exec(release)).toMatchObject({ code: 1, out: /--yes/ });
    const confirm = vi.fn(() => false);
    expect(exec(release, { confirm, isInteractive: true }).code).toBe(1);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(id));
    expect(db.getTask(task.id)?.status).toBe('running');
    expect(exec([...release, '--yes']).code).toBe(0);
    expect(db.getTask(task.id)).toMatchObject({ status: 'ready', assignedWorker: null, orchestrator: null, startedAt: null });
    expect(db.siteAttempts.list()).toMatchObject([{ id, status: 'released' }]);
    expect(() => exec([...release, '--yes'])).toThrow(/releasable/);
  } finally {
    db.close();
  }
});

const EMPTY_REPORT: SiteSyncReport = { bases: [], harvested: [], deleted: [], errors: [] };

it('site sync on an empty database prints the fallback, or an empty report with --json, and exits 0', () => {
  expect(exec(['sync'])).toEqual({ code: 0, out: 'Nothing to sync.\n', err: '' });
  const json = exec(['sync', '--json']);
  expect(json).toMatchObject({ code: 0, err: '' });
  expect(JSON.parse(json.out)).toEqual(EMPTY_REPORT);
  expect(syncSites).toHaveBeenCalledTimes(2);
  expect(syncSites).toHaveBeenLastCalledWith(expect.any(WorkDb), { checkoutRoot: join(dir, 'site-checkouts'), now: NOW });
});

it('site sync prints one line per base, task and branch in report order and exits 0 without errors', () => {
  vi.mocked(syncSites).mockReturnValueOnce({
    bases: ['demo', 'tools'], harvested: [{ taskId: 7, outcome: 'review' }, { taskId: 8, outcome: 'failed' }],
    deleted: ['tw/demo-site/7-abc'], errors: [],
  });
  expect(exec(['sync'])).toEqual({
    code: 0, err: '',
    out: 'base published: demo\nbase published: tools\ntask #7 -> review\ntask #8 -> failed\nbranch deleted: tw/demo-site/7-abc\n',
  });
});

it('site sync exits 1 and escapes every line when the report has errors', () => {
  const report: SiteSyncReport = {
    bases: ['demo\x1b[2J'], harvested: [], deleted: ['tw/demo-site/7\u202e-abc'],
    errors: ['task #7: remote said\x1b[1A\u009b2K\r\nerror: forged\u202e', 'demo: could not publish the base branch'],
  };
  vi.mocked(syncSites).mockReturnValueOnce(report).mockReturnValueOnce(report);
  const plain = exec(['sync']);
  expect(plain).toEqual({
    code: 1, err: '',
    out: 'base published: demo\\x1b[2J\nbranch deleted: tw/demo-site/7\\u202e-abc\n'
      + 'error: task #7: remote said\\x1b[1A\\x9b2K\\r\\nerror: forged\\u202e\n'
      + 'error: demo: could not publish the base branch\n',
  });
  const json = exec(['sync', '--json']);
  expect(json).toMatchObject({ code: 1, err: '' });
  expect(JSON.parse(json.out)).toEqual(report);
  expect(json.out.endsWith('\n')).toBe(true);
  expect(json.out.trimEnd()).not.toContain('\n');
  for (const char of ['\x1b', '\u009b', '\r', '\u202e']) expect(plain.out + json.out).not.toContain(char);
});

it('site sync exits 1 when only the errors array is non-empty', () => {
  vi.mocked(syncSites).mockReturnValueOnce({ ...EMPTY_REPORT, errors: ['demo: could not publish the base branch'] });
  expect(exec(['sync'])).toEqual({ code: 1, out: 'error: demo: could not publish the base branch\n', err: '' });
});

it('site sync rejects positionals and unknown options before syncing', () => {
  for (const args of [['sync', 'demo-site'], ['sync', '--json', 'extra'], ['sync', '--force']]) {
    expect(() => exec(args)).toThrow();
  }
  expect(syncSites).not.toHaveBeenCalled();
});
