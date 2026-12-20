import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { DEFAULT_WINDOW_DAYS, inboxGroup, inWindow } from './inbox.ts';

type Outcome = 'done' | 'failed' | 'rejected';

interface RecentResult {
  readonly id: number;
  readonly title: string;
  readonly status: Outcome;
  readonly finishedAt: string;
}

export interface ProjectResults {
  readonly id: string;
  done: number;
  failed: number;
  rejected: number;
  readonly waiting: { merge: number; proposals: number; attention: number };
  readonly recent: RecentResult[];
}

const WAITING_KEYS = { merge: 'merge', approval: 'proposals', issues: 'attention' } as const;

function emptyResults(id: string): ProjectResults {
  return { id, done: 0, failed: 0, rejected: 0, waiting: { merge: 0, proposals: 0, attention: 0 }, recent: [] };
}

export function summarizeResults(
  projects: readonly Pick<ProjectRecord, 'id' | 'enabled'>[],
  tasks: readonly TaskRecord[],
  { now, days = DEFAULT_WINDOW_DAYS }: { now: Date; days?: number },
): ProjectResults[] {
  const summaries = new Map(projects.map(({ id, enabled }) => [id, { active: enabled, results: emptyResults(id) }]));
  for (const task of tasks) {
    const summary = summaries.get(task.projectId);
    if (!summary) continue;
    const { results } = summary;
    const group = inboxGroup(task, now, days);
    if (group) results.waiting[WAITING_KEYS[group]] += 1;

    const updatedInWindow = inWindow(task.updatedAt, now, days);
    summary.active ||= updatedInWindow;
    const { id, title, status } = task;
    if (status !== 'done' && status !== 'rejected' && status !== 'failed') continue;
    if (status === 'failed' ? group !== 'issues' : !updatedInWindow) continue;

    // A successful worker run can finish before review. Done and rejected count the closing decision.
    const at = status === 'failed' ? task.finishedAt ?? task.updatedAt : task.updatedAt;
    results[status] += 1;
    results.recent.push({ id, title, status, finishedAt: new Date(at).toISOString() });
    summary.active = true;
  }

  return [...summaries.values()].filter(({ active }) => active).map(({ results }) => ({
    ...results,
    recent: results.recent.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt) || b.id - a.id).slice(0, 20),
  }));
}
