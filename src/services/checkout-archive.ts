import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { readWorktreeArchive, type TrustedWorktree } from './pardev-worktree.ts';

interface ArchiveMetadata {
  readonly taskId: number;
  readonly projectId: string;
  readonly branch: string | null;
}

function archivePaths(tree: TrustedWorktree, paths: Buffer): void {
  const root = Buffer.from(`${tree.path}${sep}`);
  for (let start = 0; start < paths.length;) {
    const end = paths.indexOf(0, start);
    if (end < 0) throw new Error('incomplete untracked file listing');
    const path = paths.subarray(start, end);
    const name = path.toString('utf-8');
    if (/^(?:changes\.patch|index\.patch|meta\.json)(?:\/|$)/.test(name)) {
      throw new Error(`untracked path conflicts with archive metadata: ${name}`);
    }
    const parentEnd = path.lastIndexOf('/');
    if (parentEnd >= 0) {
      const parent = Buffer.concat([root, path.subarray(0, parentEnd)]);
      if (!realpathSync(parent, { encoding: 'buffer' }).equals(parent)) throw new Error(`unsafe untracked path: ${name}`);
    }
    const stat = lstatSync(Buffer.concat([root, path]));
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`cannot archive untracked path: ${name}`);
    start = end + 1;
  }
}

function pack(tree: TrustedWorktree, scratch: string, paths: Buffer, files: readonly string[]): string {
  const archive = join(scratch, 'checkout.tar.gz');
  const fd = openSync(archive, 'wx', 0o600);
  try {
    const env = { ...process.env };
    delete env.TAR_OPTIONS;
    delete env.GZIP;
    const result = spawnSync('tar', ['-czf', '-', '--no-recursion', '-C', scratch, ...files,
      '-C', tree.path, '--null', '-T', '-'], { env, input: paths, encoding: 'utf-8', stdio: ['pipe', fd, 'pipe'] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || `tar failed (${result.status})`);
    fsyncSync(fd);
    return archive;
  } finally {
    closeSync(fd);
  }
}

function publishArchive(source: string, dir: string, name: string): void {
  for (let suffix = 0; ; suffix += 1) {
    try {
      linkSync(source, join(dir, `${name}${suffix === 0 ? '' : `-${suffix}`}.tar.gz`));
      return;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
}

export function archiveCheckout(
  tree: TrustedWorktree, meta: ArchiveMetadata,
  destination: { readonly dir: string; readonly name: string; readonly removalPaths: readonly string[] },
): void {
  checkArchiveDirectory(destination.dir, destination.removalPaths);
  mkdirSync(destination.dir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(destination.dir);
  checkArchiveDirectory(dir, destination.removalPaths);
  const { changes, staged, untracked, baseCommit } = readWorktreeArchive(tree);
  archivePaths(tree, untracked);
  const scratch = mkdtempSync(join(dir, '.checkout-'));
  try {
    const files = ['changes.patch', 'meta.json'];
    writeFileSync(join(scratch, 'changes.patch'), changes);
    writeFileSync(join(scratch, 'meta.json'), `${JSON.stringify({ ...meta, baseCommit, archivedAt: new Date().toISOString() })}\n`);
    // Preserve staged content when the working file differs from what the index holds.
    if (staged.length > 0 && !staged.equals(changes)) {
      files.push('index.patch');
      writeFileSync(join(scratch, 'index.patch'), staged);
    }
    publishArchive(pack(tree, scratch, untracked, files), dir, destination.name);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkArchiveDirectory(dir: string, removalPaths: readonly string[]): void {
  if (removalPaths.some((path) => inside(path, dir))) {
    throw new Error('archive directory must be outside all checkouts and dependency copies marked for removal');
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}
