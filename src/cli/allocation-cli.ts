import { parseArgs } from 'node:util';
import { ALLOCATION_WINDOW_DAYS, type Allocation } from '../domain/allocation.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import { countRecentStarts } from '../services/allocation.ts';
import type { ProjectRecord, WorkDb } from '../store/work-db.ts';

interface AllocateContext {
  readonly stdout: { write(chunk: string): void };
  readonly now: Date;
}

const USAGE = 'Usage: project allocate <id> [--feature N --maintenance N --cost N | --clear] (whole percent, adding up to 100)';

function parsePercent(raw: string): number {
  if (!/^\d{1,3}$/.test(raw)) throw new Error(`Invalid percent "${raw}". Use a whole number from 0 to 100`);
  return Number(raw);
}

function describeAllocation(project: ProjectRecord, db: WorkDb, now: Date): string {
  const { allocation } = project;
  if (!allocation) return `Allocation for ${terminalSafe(project.id)}: none`;
  const starts = countRecentStarts(db.listTasks({ projectId: project.id }), project.id, now);
  return `Allocation for ${terminalSafe(project.id)}: feature ${allocation.feature}% / maintenance ${allocation.maintenance}% / cost ${allocation.cost}%`
    + ` (starts in the last ${ALLOCATION_WINDOW_DAYS} days: feature ${starts.feature}, maintenance ${starts.maintenance}, cost ${starts.cost})`;
}

/** `project allocate <id>`: shows, sets or clears the target shares of feature, maintenance and cost work. */
export function handleProjectAllocate(args: readonly string[], db: WorkDb, { stdout, now }: AllocateContext): number {
  const { values, positionals } = parseArgs({
    args: [...args], allowPositionals: true,
    options: {
      feature: { type: 'string' }, maintenance: { type: 'string' }, cost: { type: 'string' },
      clear: { type: 'boolean', default: false },
    },
  });
  const [id] = positionals;
  const given = [values.feature, values.maintenance, values.cost].filter((value) => value !== undefined);
  if (!id || positionals.length !== 1 || (given.length !== 0 && given.length !== 3) || (values.clear && given.length > 0)) {
    throw new Error(USAGE);
  }
  let project = db.getProject(id);
  if (!project) throw new Error(`Project not found: ${id}`);
  if (values.clear) project = db.setProjectAllocation(id, null, now);
  if (given.length === 3) {
    const allocation: Allocation = {
      feature: parsePercent(values.feature!), maintenance: parsePercent(values.maintenance!), cost: parsePercent(values.cost!),
    };
    project = db.setProjectAllocation(id, allocation, now);
  }
  stdout.write(`${describeAllocation(project, db, now)}\n`);
  return 0;
}
