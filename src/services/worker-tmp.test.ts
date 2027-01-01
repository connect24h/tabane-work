import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canPinDirectories } from './cache-dirs.ts';
import { confirmWorkerTmp, createWorkerTmp, discardWorkerTmp, finishLocalTmp, syncWorkerTmp } from './worker-tmp.ts';

vi.mock('node:fs', { spy: true });
vi.mock('node:child_process', { spy: true });

const MODULE = fileURLToPath(new URL('./worker-tmp.ts', import.meta.url));

/** A `ps` result whose own process has PID 4194301, above the range the kernel hands out by default. */
function listing(stdout: string): SpawnSyncReturns<string> {
  return { pid: 4194301, status: 0, signal: null, stdout, stderr: '', output: [null, stdout, ''] };
}

/** Runs a command as the leader of a new process group, as the local launcher and pardev's setsid do. */
function runDetached(command: string, args: readonly string[]): Promise<{ readonly pid: number; readonly stdout: string }> {
  return new Promise((done, fail) => {
    const child = spawn(command, [...args], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.on('error', fail);
    child.on('exit', () => { done({ pid: child.pid!, stdout }); });
  });
}

/** Starts a group whose leader exits at once and leaves one child behind. */
async function orphanedGroup(): Promise<{ readonly leader: number; readonly child: number }> {
  const started = await runDetached('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!']);
  return { leader: started.pid, child: Number(started.stdout) };
}

function groupGone(group: number): boolean {
  try {
    process.kill(-group, 0);
    return false;
  } catch {
    return true;
  }
}

// Without descriptors to pin folders nothing is removed, as for the worker cache.
describe.runIf(canPinDirectories())('worker-tmp', () => {
  let dir: string;
  let root: string;
  beforeEach(() => {
    dir = mkdtempSync('/tmp/tabane-work-test-');
    vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
    root = join(dir, `tabane-work-${process.getuid?.()}`, 'worker-tmp');
    mkdirSync(join(dir, 'run', 't1'), { recursive: true });
    mkdirSync(join(dir, 'run', 't2'), { recursive: true });
    vi.stubEnv('TABANE_WORK_CACHE', '');
    vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, '.cache'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(spawnSync('setfacl', ['--version']).status !== 0)('stops before launch on inherited ACLs', () => {
    expect(spawnSync('setfacl', ['-d', '-m', 'u::rwx,g::---,o::---', dir]).status).toBe(0);
    expect(() => createWorkerTmp(join(dir, 'run', 't1'), 'local')).toThrow(/ACL/);
    expect(readdirSync(root)).toEqual([]);
  });

  it('rejects a linked root before creation and during recovery', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    expect(temporary.split('/').some((part) => part.startsWith('.'))).toBe(false);
    const moved = join(dir, 'other');
    renameSync(root, moved);
    symlinkSync(moved, root);
    expect(() => createWorkerTmp(join(dir, 'run', 't2'), 'local')).toThrow();
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    syncWorkerTmp(dir);
    expect(existsSync(temporary)).toBe(true);
  });

  it('preserves unrelated directories, replacement directories and targets of links', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    const other = join(root, 'run-abcdef');
    mkdirSync(other);
    renameSync(temporary, join(dir, 'saved'));
    mkdirSync(temporary);
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    expect(existsSync(temporary)).toBe(true);
    const owned = createWorkerTmp(join(dir, 'run', 't2'), 'local');
    symlinkSync(other, join(owned, 'link'));
    writeFileSync(join(other, 'keep'), 'fixture');
    finishLocalTmp(owned, join(dir, 'run', 't2'));
    expect(existsSync(owned)).toBe(false);
    expect(readdirSync(other)).toEqual(['keep']);
  });

  it('leaves unregistered folders and forged links alone even after a terminal state', () => {
    const metadata = join(dir, 'run', 't1');
    mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'state'), 'done');
    const owned = createWorkerTmp(metadata, 'external');
    confirmWorkerTmp(metadata, owned);
    const other = join(root, 'run-abcdef');
    mkdirSync(other);
    symlinkSync(owned + '.json', other + '.json');
    syncWorkerTmp(dir);
    expect(existsSync(owned)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('keeps a live external reviewer with no runner PID and retries after it stops', () => {
    const metadata = join(dir, 'run', 'r1-0');
    mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'state'), 'running');
    const temporary = createWorkerTmp(metadata, 'external');
    confirmWorkerTmp(metadata, temporary);
    writeFileSync(temporary + '.pid', `${process.pid} ${process.pid}`);
    syncWorkerTmp(dir);
    expect(existsSync(temporary)).toBe(true);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
  });

  it('retries a failed local deletion on the next sync', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    const removal = vi.mocked(rmdirSync).mockImplementationOnce(() => { throw new Error('busy'); });
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    expect(removal).toHaveBeenCalled();
    expect(existsSync(temporary)).toBe(true);
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
  });

  it('retries after the process group outlives the wait', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(spawnSync).mockReturnValue(listing(`${process.pid} ${process.pid}\n${process.pid} 4194301\n${process.pid} 4194302`));
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    syncWorkerTmp(dir);
    expect(existsSync(temporary)).toBe(true);
    probe.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
  });
  it('ignores itself and the listing command when the launcher leads its own group', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(spawnSync).mockReturnValue(listing(`${process.pid} ${process.pid}\n${process.pid} 4194301\n1 1`));
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    expect(readdirSync(root)).toEqual([]);
  });

  it('keeps the folder when the process listing fails', () => {
    const temporary = createWorkerTmp(join(dir, 'run', 't1'), 'local');
    vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(spawnSync).mockReturnValue({ ...listing(''), status: 1 });
    finishLocalTmp(temporary, join(dir, 'run', 't1'));
    expect(existsSync(temporary)).toBe(true);
  });

  it('removes its folder at exit in a real detached launcher', async () => {
    const metadata = join(dir, 'run', 't1');
    const script = [
      `import ${JSON.stringify(new URL('../../test/temporary-child.mjs', import.meta.url).href)};`,
      `const { createWorkerTmp, finishLocalTmp } = await import(${JSON.stringify(MODULE)});`,
      "import { existsSync } from 'node:fs';",
      `const temporary = createWorkerTmp(${JSON.stringify(metadata)}, 'local');`,
      `finishLocalTmp(temporary, ${JSON.stringify(metadata)});`,
      'process.kill(-process.pid, 0);',
      "process.stdout.write('leads its group, folder left: ' + existsSync(temporary));",
    ].join('\n');
    const launcher = await runDetached(process.execPath, [
      '--experimental-strip-types', '--input-type=module', '-e', script,
    ]);
    expect(launcher.stdout).toBe('leads its group, folder left: false');
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it('keeps an external folder while a child outlives the group leader', async () => {
    const metadata = join(dir, 'run', 't1');
    mkdirSync(metadata, { recursive: true });
    const temporary = createWorkerTmp(metadata, 'external');
    confirmWorkerTmp(metadata, temporary);
    const { leader, child } = await orphanedGroup();
    try {
      writeFileSync(join(metadata, 'pid'), String(leader));
      writeFileSync(join(metadata, 'state'), 'done');
      writeFileSync(join(metadata, 'exit'), '0');
      syncWorkerTmp(dir);
      expect(existsSync(temporary)).toBe(true);
    } finally {
      process.kill(child, 'SIGKILL');
    }
    await vi.waitFor(() => { expect(groupGone(leader)).toBe(true); }, { timeout: 10_000 });
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it('keeps a reviewer folder while its recorded group is alive or unknown', async () => {
    const metadata = join(dir, 'run', 'r1-0');
    mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'state'), 'running');
    const temporary = createWorkerTmp(metadata, 'external');
    confirmWorkerTmp(metadata, temporary);
    const { leader, child } = await orphanedGroup();
    try {
      writeFileSync(temporary + '.pid', String(leader));
      syncWorkerTmp(dir);
      expect(existsSync(temporary)).toBe(true);
      writeFileSync(temporary + '.pid', `${leader} ${leader}`);
      syncWorkerTmp(dir);
      expect(existsSync(temporary)).toBe(true);
    } finally {
      process.kill(child, 'SIGKILL');
    }
    await vi.waitFor(() => { expect(groupGone(leader)).toBe(true); }, { timeout: 10_000 });
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it('discards the folder of a launch that never started, and keeps one that did', () => {
    const failed = join(dir, 'run', 't1');
    const temporary = createWorkerTmp(failed, 'external');
    discardWorkerTmp(temporary, failed);
    expect(readdirSync(root)).toEqual([]);

    const started = join(dir, 'run', 't2');
    mkdirSync(started, { recursive: true });
    writeFileSync(join(started, 'state'), 'running');
    const used = createWorkerTmp(started, 'external');
    discardWorkerTmp(used, started);
    expect(existsSync(used)).toBe(true);
    discardWorkerTmp(createWorkerTmp(failed, 'external'), join(dir, 'run', 'other'));
    expect(readdirSync(root)).toHaveLength(4);
  });

  it('removes a folder without following a link that replaced a subfolder', async () => {
    const metadata = join(dir, 'run', 't1');
    const temporary = createWorkerTmp(metadata, 'local');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'fixture');
    mkdirSync(join(temporary, 'nested'));
    writeFileSync(join(temporary, 'nested', 'file'), 'fixture');
    // The swap happens after the folder has been listed, as a racing worker would do it.
    const { lstatSync: actual } = await vi.importActual<typeof import('node:fs')>('node:fs');
    let seen = 0;
    vi.mocked(lstatSync).mockImplementation(((path: string, options?: object) => {
      if (String(path).endsWith('/nested') && ++seen === 2) {
        renameSync(join(temporary, 'nested'), join(dir, 'moved'));
        symlinkSync(outside, join(temporary, 'nested'));
      }
      return Reflect.apply(actual, undefined, [path, options]) as unknown;
    }) as typeof lstatSync);
    finishLocalTmp(temporary, metadata);
    expect(seen).toBe(2);
    expect(readdirSync(outside)).toEqual(['keep']);
    expect(readdirSync(join(dir, 'moved'))).toEqual(['file']);
    expect(existsSync(temporary)).toBe(true);
    syncWorkerTmp(dir);
    expect(readdirSync(root)).toEqual([]);
    expect(readdirSync(outside)).toEqual(['keep']);
  });

  describe.each(['0', '1'])('with TABANE_WORK_CACHE=%s', (cache) => {
    beforeEach(() => {
      vi.stubEnv('TABANE_WORK_CACHE', cache);
      vi.stubEnv('TMPDIR', join(dir, '.cache'));
    });

    it('trusts only the receipt copy that the worker cannot write', () => {
      const metadata = join(dir, 'run', 't1');
      mkdirSync(metadata, { recursive: true });
      const live = createWorkerTmp(metadata, 'external');
      expect(live.split('/').some((part) => part.startsWith('.'))).toBe(false);
      expect(live.startsWith(join(root, 'run-'))).toBe(true);
      confirmWorkerTmp(metadata, live);
      const finished = join(dir, 'run', 't2');
      mkdirSync(finished, { recursive: true });
      writeFileSync(join(finished, 'state'), 'done');
      const done = createWorkerTmp(finished, 'external');
      confirmWorkerTmp(finished, done);
      // A worker rewrites the receipt of a live folder to name a finished run, and adds one for a folder of its own.
      const forged = readFileSync(done + '.json', 'utf8');
      const own = JSON.parse(readFileSync(live + '.json', 'utf8')) as Record<string, unknown>;
      rmSync(live + '.json');
      writeFileSync(live + '.json', JSON.stringify({ ...own, metadata: finished }), { mode: 0o600 });
      const planted = join(root, 'run-abcdef');
      mkdirSync(planted);
      writeFileSync(planted + '.json', forged, { mode: 0o600 });
      syncWorkerTmp(dir);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(planted)).toBe(true);
      expect(existsSync(done)).toBe(false);
    });

    it('keeps an external folder until the launch is confirmed, and a local one is removed at exit', () => {
      const metadata = join(dir, 'run', 't1');
      mkdirSync(metadata, { recursive: true });
      writeFileSync(join(metadata, 'state'), 'done');
      const external = createWorkerTmp(metadata, 'external');
      syncWorkerTmp(dir);
      expect(existsSync(external)).toBe(true);
      confirmWorkerTmp(metadata, external);
      syncWorkerTmp(dir);
      expect(existsSync(external)).toBe(false);

      const local = createWorkerTmp(metadata, 'local');
      finishLocalTmp(local, metadata);
      expect(readdirSync(root)).toEqual([]);
    });
  });
});
