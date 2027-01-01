import { spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDirectory } from '../store/private-state.ts';
import { cacheRoot, removeCacheTree } from './cache-dirs.ts';
import { readMetadata } from './pardev-worktree.ts';

const receiptSchema = z.strictObject({
  metadata: z.string(),
  group: z.int32().positive().nullable(),
  dev: z.string(),
  ino: z.string(),
  birth: z.string(),
});
type Receipt = z.infer<typeof receiptSchema>;

// With TABANE_WORK_CACHE=0 the receipts sit in the system temporary directory, where a sandboxed worker can write.
// A copy in the metadata folder, which it cannot reach, is then the one that counts.
const TRUSTED_COPY = 'worker-tmp.json';
const unconfirmed = new Map<string, string>();

function temporaryRoot(create: boolean): string | undefined {
  const parent = cacheRoot() ?? join(tmpdir(), `tabane-work-${process.getuid?.()}`);
  const root = join(parent, 'worker-tmp');
  if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Linked worker cache root.');
  if (create) ensurePrivateDirectory(parent);
  const existing = lstatSync(root, { throwIfNoEntry: false });
  if (create && !existing) mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = existing ?? lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Expected a private worker-tmp directory.');
  }
  return root;
}

function identity(stat: BigIntStats) {
  const uid = process.getuid?.();
  if (!stat.isDirectory() || uid === undefined || stat.uid !== BigInt(uid)) {
    throw new Error('Invalid worker temporary directory.');
  }
  return { dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs) };
}

function writeTrustedCopy(metadata: string, receipt: string): void {
  const copy = join(metadata, TRUSTED_COPY);
  rmSync(copy, { force: true });
  writeFileSync(copy, receipt, { mode: 0o600, flag: 'wx' });
}

// The sandbox can write inside TMPDIR. Keep the receipt beside it, out of reach of the worker.
export function createWorkerTmp(metadata: string, runner: 'local' | 'external'): string {
  const root = temporaryRoot(true)!;
  const path = mkdtempSync(join(root, 'run-'));
  try {
    const group = runner === 'local' ? process.pid : null;
    const receipt = JSON.stringify({ metadata: resolve(metadata), group, ...identity(lstatSync(path, { bigint: true })) });
    writeFileSync(path + '.json', receipt, { mode: 0o600, flag: 'wx' });
    // An external launcher creates the metadata folder itself, so that copy waits for confirmWorkerTmp.
    if (cacheRoot() === undefined && runner === 'local') writeTrustedCopy(metadata, receipt);
    else if (cacheRoot() === undefined) unconfirmed.set(path, receipt);
    return path;
  } catch (error) {
    rmSync(path + '.json', { force: true });
    rmdirSync(path);
    throw error;
  }
}

/** Call once an external launcher has started the worker and created its metadata folder. */
export function confirmWorkerTmp(metadata: string, path: string): void {
  const receipt = unconfirmed.get(path);
  unconfirmed.delete(path);
  try {
    if (receipt !== undefined) writeTrustedCopy(metadata, receipt);
  } catch {
    // The worker runs either way. Without the copy its folder is kept.
  }
}

function missing(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH';
  }
}

// The detached local launcher leads the group. spawnSync reaps the provider, but its children may still be exiting.
function groupQuiet(group: number): boolean {
  if (missing(-group)) return true;
  if (group !== process.pid) return false;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!groupBusy(group)) return true;
    Atomics.wait(pause, 0, 0, 50);
  }
  return false;
}

/** Whether the group holds anything besides this process and the listing command. An unreadable listing counts as busy. */
function groupBusy(group: number): boolean {
  const listing = spawnSync('/bin/ps', ['-A', '-o', 'pgid=,pid='], { encoding: 'utf8', timeout: 1000 });
  if (listing.error !== undefined || listing.status !== 0) return true;
  return listing.stdout.trim().split('\n').some((line) => {
    const [pgid, pid] = line.trim().split(/\s+/).map(Number);
    return pgid === group && pid !== process.pid && pid !== listing.pid;
  });
}

function parsePid(value: string): number | undefined {
  if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2_147_483_647) return undefined;
  return Number(value);
}

// pardev starts a worker with setsid, so its PID also names the process group. A review wrapper execs the reviewer
// in place and records its own PID and group, which survive even if pardev never published a PID.
function externalFinished(metadata: string, path: string): boolean {
  const pid = parsePid(readMetadata(metadata, 'pid'));
  const [reviewPid, reviewGroup] = readMetadata(dirname(path), basename(path) + '.pid').split(' ').map(parsePid);
  const groups = [pid, reviewGroup].filter((group) => group !== undefined);
  const leaders = [pid, reviewPid].filter((leader) => leader !== undefined);
  // A child can outlive its leader, and it may still be using the folder.
  if (![...leaders, ...groups.map((group) => -group)].every(missing)) return false;
  // With no group on record, the children of a dead reviewer cannot be ruled out.
  if (reviewPid !== undefined && groups.length === 0) return false;
  if (readMetadata(metadata, 'state') === 'done') return true;
  return leaders.length > 0 || /^-?\d+$/.test(readMetadata(metadata, 'exit'));
}

function readReceipt(file: string): Receipt | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return undefined;
  return receiptSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

function remove(path: string, receipt: Receipt): void {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    const created = (stat: BigIntStats): boolean => {
      const actual = identity(stat);
      return actual.dev === receipt.dev && actual.ino === receipt.ino && actual.birth === receipt.birth;
    };
    // Entries are reached through the opened folder, so a link swapped in meanwhile is never followed.
    if (!removeCacheTree(path, created)) return;
  }
  rmSync(path + '.pid', { force: true });
  unlinkSync(path + '.json');
}

function collect(path: string, owned: (metadata: string) => boolean): void {
  const listed = readReceipt(path + '.json');
  if (!listed || listed.metadata !== resolve(listed.metadata) || !owned(listed.metadata)) return;
  const receipt = cacheRoot() === undefined ? readReceipt(join(listed.metadata, TRUSTED_COPY)) : listed;
  if (receipt?.metadata !== listed.metadata) return;
  const stopped = receipt.group === null ? externalFinished(receipt.metadata, path) : groupQuiet(receipt.group);
  if (stopped) remove(path, receipt);
}

export function finishLocalTmp(path: string, metadata: string): void {
  try {
    if (temporaryRoot(false) !== dirname(path)) return;
    collect(path, (owner) => owner === resolve(metadata));
  } catch {
    // Leave the receipt for sync. Cleanup must not change the worker result.
  }
}

/** Removes the folder of an external worker whose launch failed. Any sign that it did start leaves the folder to sync. */
export function discardWorkerTmp(path: string, metadata: string): void {
  try {
    if (temporaryRoot(false) !== dirname(path)) return;
    const started = ['state', 'pid', 'exit'].some((name) => readMetadata(metadata, name) !== '')
      || lstatSync(path + '.pid', { throwIfNoEntry: false }) !== undefined;
    if (started) return confirmWorkerTmp(metadata, path);
    // The receipt kept in memory is preferred: nothing else could have rewritten it.
    const pending = unconfirmed.get(path);
    const receipt = pending === undefined ? readReceipt(path + '.json') : receiptSchema.parse(JSON.parse(pending));
    if (receipt?.metadata === resolve(metadata)) remove(path, receipt);
  } catch {
    // Not knowing whether the worker runs, keep the folder.
  } finally {
    unconfirmed.delete(path);
  }
}

export function syncWorkerTmp(home: string, startingReviews: ReadonlySet<string> = new Set()): void {
  try {
    const root = temporaryRoot(false);
    if (!root) return;
    const owned = (metadata: string): boolean => dirname(dirname(metadata)) === home && !startingReviews.has(metadata);
    for (const name of readdirSync(root)) {
      if (!/^run-[a-zA-Z0-9]{6}\.json$/.test(name)) continue;
      try {
        collect(join(root, name.slice(0, -5)), owned);
      } catch {
        // One busy, malformed or inaccessible entry must not block the others or task synchronization.
      }
    }
  } catch {
    // A missing or unsafe temporary root is never traversed.
  }
}
