import { bucketOf, type Allocation, type AllocationBucket, type BucketCounts } from '../domain/allocation.ts';
import type { ProjectRecord, TaskRecord, TaskStart } from '../store/work-db.ts';

export {
  ALLOCATION_BUCKETS, ALLOCATION_WINDOW_DAYS, bucketOf, parseAllocation, type Allocation, type AllocationBucket, type BucketCounts,
} from '../domain/allocation.ts';

/** The project's starts by bucket, from `WorkDb.listRecentStarts`. A task started twice counts twice. */
export function countRecentStarts(recentStarts: readonly TaskStart[], projectId: string): BucketCounts {
  const counts = { feature: 0, maintenance: 0, cost: 0 };
  for (const start of recentStarts) {
    if (start.projectId === projectId) counts[bucketOf(start.category)] += 1;
  }
  return counts;
}

/**
 * How far each bucket's share of recent starts falls below its target, scaled by 100 x total starts so the
 * comparison stays in whole numbers; negative when above.
 */
function bucketShortfalls(allocation: Allocation, counts: BucketCounts): BucketCounts {
  const total = counts.feature + counts.maintenance + counts.cost;
  const shortfall = (bucket: AllocationBucket): number =>
    total === 0 ? allocation[bucket] : allocation[bucket] * total - 100 * counts[bucket];
  return { feature: shortfall('feature'), maintenance: shortfall('maintenance'), cost: shortfall('cost') };
}

/** Identifies an implementation by project and normalized title; VPS dispatch and site claims both skip duplicates by it. */
export function implementationKey(task: TaskRecord): string {
  return JSON.stringify([task.projectId, task.title.trim().replace(/\s+/g, ' ').toLowerCase()]);
}

/** Implementations that are running or in review, by key, with the id of the task that holds each key. */
export function activeImplementations(history: readonly TaskRecord[]): Map<string, number> {
  return new Map(history
    .filter((task) => task.kind === 'implement' && (task.status === 'running' || task.status === 'review'))
    .map((task) => [implementationKey(task), task.id]));
}

export interface OrderReadyInput {
  readonly ready: readonly TaskRecord[];
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  /** Starts within the allocation window, from `WorkDb.listRecentStarts`. */
  readonly recentStarts: readonly TaskStart[];
  readonly activeGoalIds: ReadonlySet<number>;
}

/** One project's ready tasks: under-target buckets first, then goal-linked tasks, then priority. */
function orderProjectQueue(tasks: readonly TaskRecord[], project: ProjectRecord | undefined, input: OrderReadyInput): TaskRecord[] {
  const shortfalls = project?.allocation
    ? bucketShortfalls(project.allocation, countRecentStarts(input.recentStarts, project.id))
    : null;
  const linked = (task: TaskRecord): number => (task.goalId !== null && input.activeGoalIds.has(task.goalId) ? 1 : 0);
  return tasks.toSorted((a, b) =>
    (shortfalls ? shortfalls[bucketOf(b.category)] - shortfalls[bucketOf(a.category)] : 0)
    || linked(b) - linked(a)
    || b.priority - a.priority
    || a.id - b.id);
}

interface Queue {
  readonly tasks: readonly TaskRecord[];
  /** Project priority plus the best task priority from each position to the end. */
  readonly ranks: readonly number[];
  next: number;
}

function buildQueue(tasks: readonly TaskRecord[], projectPriority: number): Queue {
  const ranks: number[] = new Array<number>(tasks.length);
  let best = Number.NEGATIVE_INFINITY;
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    best = Math.max(best, tasks[i]!.priority);
    ranks[i] = projectPriority + best;
  }
  return { tasks, ranks, next: 0 };
}

/**
 * Orders ready tasks for dispatch. Projects keep their order by project priority plus their best task
 * priority, as before; the allocation and goals only change which task of a project comes first.
 */
export function orderReadyTasks(input: OrderReadyInput): TaskRecord[] {
  const byProject = new Map<string, TaskRecord[]>();
  for (const task of input.ready) {
    const tasks = byProject.get(task.projectId);
    if (tasks) tasks.push(task);
    else byProject.set(task.projectId, [task]);
  }
  const queues = [...byProject].map(([projectId, tasks]) => {
    const project = input.projects.get(projectId);
    return buildQueue(orderProjectQueue(tasks, project, input), project?.priority ?? 0);
  });
  const ordered: TaskRecord[] = [];
  for (;;) {
    let pick: Queue | null = null;
    for (const queue of queues) {
      if (queue.next >= queue.tasks.length) continue;
      if (!pick || queue.ranks[queue.next]! > pick.ranks[pick.next]!
        || (queue.ranks[queue.next] === pick.ranks[pick.next] && queue.tasks[queue.next]!.id < pick.tasks[pick.next]!.id)) {
        pick = queue;
      }
    }
    if (!pick) return ordered;
    ordered.push(pick.tasks[pick.next]!);
    pick.next += 1;
  }
}
