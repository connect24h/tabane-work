import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { canPinDirectories } from './cache-dirs.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { handleLocalWorker, localWorkerArgs, localWorkerEnv, startLocalWorker, withAgyPromptFile } from './local-runner.ts';

it.each([
  ['codex', '--sandbox', 'read-only', 'workspace-write'],
  ['claude', '--permission-mode', 'dontAsk', 'acceptEdits'],
  ['agy', '--mode', 'plan', 'accept-edits'],
] as const)('chooses explicit permissions for %s', (worker, option, readOnly, implement) => {
  const reader = localWorkerArgs(worker, true);
  const writer = localWorkerArgs(worker, false);
  expect(reader[reader.indexOf(option) + 1]).toBe(readOnly);
  expect(writer[writer.indexOf(option) + 1]).toBe(implement);
  expect([...reader, ...writer].join(' ')).not.toMatch(/--yolo|dangerously-skip-permissions/);
});

it('removes the new worktree and branch when a prepared patch cannot be used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-runner-'));
  const repo = join(dir, 'repo');
  const metadata = join(dir, 'run');
  const runner = join(dir, 'runner.mjs');
  const patchPath = join(dir, 'fixture.patch');
  const branch = 'fixture/new-run';
  const git = (...args: string[]) => execFileSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  try {
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('-c', `core.hooksPath=${devNull}`, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'Fixture');
    writeFileSync(runner, '');
    writeFileSync(patchPath, 'invalid patch fixture');
    expect(() => startLocalWorker(runner, {
      repo, metadata, patchPath, branch, base: 'main', worker: 'codex', promptPath: runner,
      worktree: join(metadata, 'worktree-checkout'), readOnly: false, shareDeps: false,
    })).toThrow();
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(git('branch', '--list', branch)).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { readOnly: true, shareDeps: true },
  { readOnly: false, shareDeps: true },
  { readOnly: false, shareDeps: false },
])('prepares sibling copies and gates npm sharing for %j', async ({ readOnly, shareDeps }) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-runner-')));
  const repo = join(dir, 'repo');
  const metadata = join(dir, 'runs', 'task');
  const worktree = join(metadata, 'worktree-checkout');
  const copy = join(metadata, 'lib');
  const runner = join(dir, 'runner.mjs');
  const git = (...args: string[]) => execFileSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], { stdio: 'pipe' });
  try {
    mkdirSync(repo);
    mkdirSync(join(dir, 'lib'));
    writeFileSync(join(dir, 'lib', 'index.js'), 'fixture library');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { lib: 'file:../lib' } }));
    writeFileSync(join(join(dir, 'lib'), 'package.json'), JSON.stringify({ name: 'lib' }));
    git('init', '-q', '-b', 'main');
    mkdirSync(join(repo, 'app'));
    writeFileSync(join(repo, 'app', 'package.json'), '{}');
    writeFileSync(join(repo, 'app', 'package-lock.json'), '{}');
    writeFileSync(join(dir, 'npm'), '#!/bin/sh\nmkdir node_modules\n', { mode: 0o700 });
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    vi.stubEnv('TABANE_WORK_SHARED_DEPS_DIR', join(dir, 'cache'));
    git('add', 'package.json', 'app');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
    writeFileSync(runner, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const dir = process.argv[3];',
      "const value = readFileSync(join(dir, 'lib', 'index.js'), 'utf-8');",
      "writeFileSync(join(dir, 'observed'), value);",
    ].join('\n'));

    startLocalWorker(runner, {
      repo, metadata, branch: 'fixture/run', base: 'main', worker: 'codex',
      promptPath: runner, worktree, readOnly, shareDeps,
    });
    await vi.waitFor(() => expect(readFileSync(join(metadata, 'observed'), 'utf-8')).toBe('fixture library'));
    expect(existsSync(join(worktree, 'app', 'node_modules'))).toBe(!readOnly && shareDeps);
  } finally {
    vi.unstubAllEnvs();
    if (existsSync(copy)) chmodSync(copy, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('looks up provider CLIs only in absolute PATH directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-runner-'));
  const worktree = join(dir, 'worktree-checkout');
  const absoluteBin = join(dir, 'bin');
  const promptPath = join(dir, 'prompt.md');
  try {
    mkdirSync(worktree);
    mkdirSync(absoluteBin);
    mkdirSync(join(worktree, 'relative-bin'));
    writeFileSync(promptPath, 'fixture task');
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ worker: 'codex', worktree, promptPath, readOnly: true }));
    // The fake CLIs read the prompt like real workers; exiting before stdin is written makes spawnSync fail with EPIPE.
    writeFileSync(join(worktree, 'codex'), '#!/bin/sh\n/bin/cat >/dev/null\nprintf cwd', { mode: 0o700 });
    writeFileSync(join(worktree, 'relative-bin', 'codex'), '#!/bin/sh\n/bin/cat >/dev/null\nprintf relative', { mode: 0o700 });
    writeFileSync(join(absoluteBin, 'codex'), '#!/bin/sh\n/bin/cat >/dev/null\nprintf absolute', { mode: 0o700 });

    vi.stubEnv('TABANE_WORK_CACHE', '');
    vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, 'tool-cache'));
    vi.stubEnv('PATH', `:relative-bin:${absoluteBin}`);
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    handleLocalWorker(['__tabane-work-run', dir]);
    expect(readFileSync(join(dir, 'result.md'), 'utf-8')).toBe('absolute');
    expect(readdirSync(join(dir, `tabane-work-${process.getuid?.()}`, 'worker-tmp'))).toHaveLength(canPinDirectories() ? 0 : 2);

    vi.stubEnv('PATH', ':relative-bin');
    handleLocalWorker(['__tabane-work-run', dir]);
    expect(readFileSync(join(dir, 'exit'), 'utf-8')).toBe('1');
    expect(readFileSync(join(dir, 'result.md'), 'utf-8')).toContain('Executable not found: codex');
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('passes a configured agy model and otherwise leaves the model to agy', () => {
  expect(localWorkerArgs('agy', true)).not.toContain('--model');
  const args = localWorkerArgs('agy', false, 'Fixture Model');
  expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'Fixture Model']);
  expect(localWorkerArgs('codex', false, 'Fixture Model')).not.toContain('--model');
});

it('names the Codex model explicitly instead of relying on the Codex config file', () => {
  vi.stubEnv('CODEX_MODEL', '');
  try {
    const args = localWorkerArgs('codex', true);
    expect(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2)).toEqual(['-m', 'gpt-6.2-sol']);
    expect(args.indexOf('-m')).toBeGreaterThan(args.indexOf('exec'));
    vi.stubEnv('CODEX_MODEL', 'fixture-model');
    const override = localWorkerArgs('codex', false);
    expect(override.slice(override.indexOf('-m'), override.indexOf('-m') + 2)).toEqual(['-m', 'fixture-model']);
    expect(override.at(-1)).toBe('-');
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([true, false])('keeps user rules and approvals from running Codex commands outside the sandbox (read-only: %s)', (readOnly) => {
  const args = localWorkerArgs('codex', readOnly);
  const exec = args.indexOf('exec');
  expect(args.slice(0, exec)).toEqual(['-c', 'approval_policy="never"']);
  expect(args.indexOf('--ignore-rules')).toBeGreaterThan(exec);
});

it.each([true, false])('opens Codex networking only for implementers and only behind its proxy (read-only: %s)', (readOnly) => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-runner-'));
  const worktree = join(dir, 'worktree-checkout');
  const promptPath = join(dir, 'prompt.md');
  try {
    mkdirSync(worktree);
    writeFileSync(promptPath, 'fixture task');
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ worker: 'codex', worktree, promptPath, readOnly }));
    writeFileSync(join(dir, 'codex'), `#!/bin/sh\n/bin/cat >"${dir}/input"\nprintf "%s\\n" "$@"`, { mode: 0o700 });
    vi.stubEnv('PATH', dir);
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    handleLocalWorker(['__tabane-work-run', dir]);
    const args = readFileSync(join(dir, 'result.md'), 'utf-8').trimEnd().split('\n');
    const proxied = ['--enable', 'network_proxy', '-c', 'sandbox_workspace_write.network_access=true'];
    expect(args).toEqual([...(readOnly ? [] : proxied), ...localWorkerArgs('codex', readOnly)]);
    expect(localWorkerArgs('codex', readOnly).join(' ')).not.toContain('network_access');
    const input = readFileSync(join(dir, 'input'), 'utf-8');
    if (readOnly) expect(input).toBe('fixture task');
    else expect(input).toMatch(/^fixture task\n[^]*env NODE_USE_ENV_PROXY=0 NO_PROXY=(\S+) no_proxy=\1 /);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('gives the Claude implementer Bash only together with a closed sandbox', () => {
  const reader = localWorkerArgs('claude', true);
  const writer = localWorkerArgs('claude', false);
  expect(reader[reader.indexOf('--tools') + 1]).not.toContain('Bash');
  expect(reader).not.toContain('--settings');
  expect(writer[writer.indexOf('--setting-sources') + 1]).toBe('user');
  expect(writer[writer.indexOf('--tools') + 1]).toContain('Bash');
  const settings = JSON.parse(writer[writer.indexOf('--settings') + 1]!) as { sandbox: Record<string, unknown> };
  expect(settings.sandbox).toMatchObject({
    enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
    network: { allowedDomains: [], strictAllowlist: true },
  });
  expect(settings.sandbox.filesystem).toMatchObject({ denyRead: expect.arrayContaining(['~/.ssh', '~/.git-credentials', '~/.npmrc']) });
});

it('puts the sandbox directory ahead of PATH for Claude only', () => {
  const env = { PATH: '/usr/bin', TABANE_WORK_CLAUDE_SANDBOX_BIN: '/tmp/fixture-sandbox-bin' };
  expect(localWorkerEnv('claude', env).PATH).toBe('/tmp/fixture-sandbox-bin:/usr/bin');
  expect(localWorkerEnv('codex', env).PATH).toBe('/usr/bin');
  expect(localWorkerEnv('claude', { PATH: '/usr/bin' }).PATH).toBe('/usr/bin');
  expect(() => localWorkerEnv('claude', { ...env, TABANE_WORK_CLAUDE_SANDBOX_BIN: 'relative' })).toThrow();
});

it('points agy at its private prompt file instead of putting the task on the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabane-work-runner-'));
  const worktree = join(dir, 'worktree-checkout');
  const bin = join(dir, 'bin');
  const promptPath = join(dir, 'prompt.md');
  try {
    mkdirSync(worktree);
    mkdirSync(bin);
    writeFileSync(promptPath, 'fixture secret-free review task');
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ worker: 'agy', worktree, promptPath, readOnly: true }));
    // Records the whole command line, the way another local user could see it.
    writeFileSync(join(bin, 'agy'), '#!/bin/bash\nprintf "%s\\n" "$@"', { mode: 0o700 });
    vi.stubEnv('PATH', bin);
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    handleLocalWorker(['__tabane-work-run', dir]);
    const argv = readFileSync(join(dir, 'result.md'), 'utf-8').split('\n');
    expect(argv.join('\n')).not.toContain('fixture secret-free review task');
    // Only a fresh directory holding the copied prompt is opened, never the prompt's own directory.
    const opened = argv[argv.indexOf('--add-dir') + 1]!;
    expect(opened).not.toBe(dir);
    expect(opened.startsWith(join(dir, 'agy-prompt-'))).toBe(true);
    expect(readdirSync(opened)).toEqual(['prompt.md']);
    expect(readFileSync(join(opened, 'prompt.md'), 'utf-8')).toBe('fixture secret-free review task');
    expect(argv.join('\n')).toContain(`Read the task file ${join(opened, 'prompt.md')} first.`);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the other workers reading the prompt from standard input', () => {
  expect(withAgyPromptFile(localWorkerArgs('agy', true), '/tmp/fixture/prompt.md')).toContain('/tmp/fixture');
  expect(localWorkerArgs('codex', true).at(-1)).toBe('-');
});

it('keeps agy plan mode effective for read-only runs', () => {
  // agy prints "--mode plan has no effect while slash command expansion is disabled".
  expect(localWorkerArgs('agy', true)).not.toContain('--disable-slash-commands');
  expect(localWorkerArgs('agy', false)).toContain('--disable-slash-commands');
  const instruction = withAgyPromptFile(localWorkerArgs('agy', true), '/tmp/fixture/prompt.md').at(-1)!;
  expect(instruction.startsWith('Read the task file /tmp/fixture/prompt.md')).toBe(true);
});
