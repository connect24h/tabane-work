import { closeSync, constants, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export interface TraceTask {
  readonly id: number;
  readonly kind: string;
  readonly title: string;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

export interface TraceLog {
  readonly task: TraceTask;
  readonly review: number | null;
  readonly harness: 'claude' | 'codex';
  readonly path: string;
  readonly mtime: number;
}

const DAY = 86_400_000;
const MAX_FILES = 50;
// A failed review is relaunched as r<task>-<round>-retry<n>; keep in step with MAX_REVIEW_RETRIES in pardev-dispatch.ts.
const ROLE = String.raw`(?:t(\d+)|r(\d+)-(\d+)(?:-retry[12])?)`;
const CODEX_ROLE = new RegExp(String.raw`\/${ROLE}\/worktree-checkout`);
const CLAUDE_ROLE = new RegExp(`-${ROLE}-worktree-checkout`);
const meta = z.object({ type: z.literal('session_meta'), payload: z.object({ cwd: z.string() }) });

function entries(dir: string) {
  try {
    if (lstatSync(dir).isDirectory()) return readdirSync(dir, { withFileTypes: true });
  } catch {
    // Sessions may have been removed or may belong to another account.
  }
  return [];
}

function firstLine(path: string, buffer: Buffer): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    let used = 0;
    while (used < buffer.length) {
      const size = readSync(fd, buffer, used, Math.min(8192, buffer.length - used), null);
      if (!size) break;
      const end = buffer.subarray(used, used + size).indexOf(10);
      if (end >= 0) return buffer.toString('utf8', 0, used + end);
      used += size;
    }
    return used === buffer.length ? '' : buffer.toString('utf8', 0, used);
  } finally {
    closeSync(fd);
  }
}

function codexRole(path: string, buffer: Buffer) {
  const parsed = meta.safeParse(JSON.parse(firstLine(path, buffer)));
  return parsed.success ? CODEX_ROLE.exec(parsed.data.payload.cwd) : null;
}

function matchTask(tasks: Map<number, TraceTask>, match: RegExpExecArray | null) {
  if (!match) return;
  const raw = match[1] ?? match[2];
  const task = tasks.get(Number(raw));
  const review = match[3] === undefined ? null : Number(match[3]);
  if (task && String(task.id) === raw && (review === null || Number.isSafeInteger(review))) return { task, review };
}

function* codexDays(tasks: readonly TraceTask[], now: number, deadline: number) {
  const root = resolve(process.env.TABANE_WORK_CODEX_SESSIONS_DIR || join(homedir(), '.codex/sessions'));
  const ranges = tasks.map(task => ({
    task, start: Math.floor(Date.parse(task.createdAt) / DAY) - 1,
    end: Math.floor((task.finishedAt ? Date.parse(task.finishedAt) : now) / DAY) + 1,
  }));
  for (const year of entries(root)) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearPath = join(root, year.name);
    for (const month of entries(yearPath)) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const monthPath = join(yearPath, month.name);
      for (const day of entries(monthPath)) {
        if (performance.now() >= deadline) return;
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        const iso = `${year.name}-${month.name}-${day.name}`;
        const date = Date.parse(iso);
        if (!Number.isFinite(date) || !new Date(date).toISOString().startsWith(iso)) continue;
        const active = ranges.filter(({ start, end }) => start <= date / DAY && date / DAY <= end);
        if (active.length) yield { dir: join(monthPath, day.name), tasks: new Map(active.map(({ task }) => [task.id, task])) };
      }
    }
  }
}

function* findLogs(tasks: readonly TraceTask[], now: number, deadline: number): Generator<TraceLog> {
  const root = resolve(process.env.TABANE_WORK_CLAUDE_PROJECTS_DIR || join(homedir(), '.claude/projects'));
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const project of entries(root)) {
    if (performance.now() >= deadline) return;
    if (!project.isDirectory()) continue;
    const role = matchTask(byId, CLAUDE_ROLE.exec(project.name));
    if (!role) continue;
    const start = Date.parse(role.task.createdAt) - DAY;
    const end = (role.task.finishedAt ? Date.parse(role.task.finishedAt) : now) + DAY;
    for (const file of entries(join(root, project.name))) {
      if (performance.now() >= deadline) return;
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(root, project.name, file.name);
      const mtime = modified(path);
      if (mtime === undefined) continue;
      if (Number.isFinite(start) && (mtime < start || mtime > end)) continue;
      yield { ...role, harness: 'claude', path, mtime };
    }
  }
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const day of codexDays(tasks, now, deadline)) {
    for (const file of entries(day.dir)) {
      if (performance.now() >= deadline) return;
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(day.dir, file.name);
      try {
        const role = matchTask(day.tasks, codexRole(path, buffer));
        const mtime = role && modified(path);
        if (role && mtime !== undefined) yield { ...role, harness: 'codex', path, mtime };
      } catch {
        // Ignore unreadable files and malformed session headers.
      }
    }
  }
}

function modified(path: string) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile()) return stat.mtimeMs;
  } catch {
    // A log can disappear between listing the directory and reading its metadata.
  }
  return undefined;
}

export function traceLogs(tasks: readonly TraceTask[], now: number, deadline: number) {
  if (!tasks.length) return { logs: [], truncated: [] };
  const groups = new Map<number, TraceLog[]>();
  const truncated = new Set<number>();
  for (const log of findLogs(tasks, now, deadline)) {
    const group = groups.get(log.task.id) ?? [];
    group.push(log);
    if (group.length > MAX_FILES) {
      group.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
      group.pop();
      truncated.add(log.task.id);
    }
    groups.set(log.task.id, group);
  }
  return { logs: [...groups.values()].flat(), truncated: [...truncated] };
}
