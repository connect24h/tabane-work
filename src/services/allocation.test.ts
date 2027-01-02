import { describe, expect, it } from 'vitest';
import type { TaskCategory } from '../domain/autonomy.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { bucketOf, countRecentStarts, orderReadyTasks, parseAllocation, type Allocation } from './allocation.ts';

function project(id: string, priority: number, allocation: Allocation | null = null): ProjectRecord {
  return { id, priority, allocation } as ProjectRecord;
}

interface TaskSpec {
  readonly id: number;
  readonly projectId?: string;
  readonly category?: TaskCategory;
  readonly priority?: number;
  readonly goalId?: number | null;
}

function task(spec: TaskSpec): TaskRecord {
  return {
    id: spec.id,
    projectId: spec.projectId ?? 'demo',
    category: spec.category ?? 'feature',
    priority: spec.priority ?? 50,
    goalId: spec.goalId ?? null,
  } as TaskRecord;
}

const ids = (tasks: readonly TaskRecord[]) => tasks.map((t) => t.id);

describe('allocation', () => {
  it('sorts categories into feature, maintenance and cost work', () => {
    expect(bucketOf('feature')).toBe('feature');
    expect(bucketOf('architecture')).toBe('feature');
    expect(bucketOf('cost')).toBe('cost');
    for (const category of ['bugfix', 'test', 'security', 'dependency', 'ops', 'docs'] as const) {
      expect(bucketOf(category)).toBe('maintenance');
    }
  });

  it('accepts whole percentages that add up to 100 and nothing else', () => {
    expect(parseAllocation({ feature: 50, maintenance: 30, cost: 20 })).toEqual({ feature: 50, maintenance: 30, cost: 20 });
    expect(() => parseAllocation({ feature: 50, maintenance: 30, cost: 30 })).toThrow(/add up to 100/);
    expect(() => parseAllocation({ feature: 100.5, maintenance: -0.5, cost: 0 })).toThrow();
    expect(() => parseAllocation({ feature: 100, maintenance: 0 })).toThrow();
  });

  it('counts every start by bucket for one project', () => {
    const recentStarts = [
      { projectId: 'demo', category: 'feature' }, { projectId: 'demo', category: 'bugfix' },
      { projectId: 'demo', category: 'bugfix' }, { projectId: 'other', category: 'cost' },
    ] as const;
    expect(countRecentStarts(recentStarts, 'demo')).toEqual({ feature: 1, maintenance: 2, cost: 0 });
  });

  it('keeps the priority order when no project has an allocation or goal-linked tasks', () => {
    const projects = new Map([['demo', project('demo', 50)], ['other', project('other', 60)]]);
    const ready = [
      task({ id: 1, priority: 50 }),
      task({ id: 2, projectId: 'other', priority: 45 }),
      task({ id: 3, priority: 70 }),
      task({ id: 4, projectId: 'other', priority: 45 }),
    ];
    expect(ids(orderReadyTasks({ ready, projects, recentStarts: [], activeGoalIds: new Set() }))).toEqual([3, 2, 4, 1]);
  });

  it('orders tied tasks across projects by id without changing the ready array', () => {
    const projects = new Map([['demo', project('demo', 50)], ['other', project('other', 50)]]);
    const ready = [
      task({ id: 4 }),
      task({ id: 3, projectId: 'other' }),
      task({ id: 2 }),
      task({ id: 1, projectId: 'other' }),
    ];
    const ordered = orderReadyTasks({ ready, projects, recentStarts: [], activeGoalIds: new Set() });
    expect(ids(ordered)).toEqual([1, 2, 3, 4]);
    expect(ids(ready)).toEqual([4, 3, 2, 1]);
  });

  it('puts the bucket furthest below its share first within a project', () => {
    const projects = new Map([['demo', project('demo', 50, { feature: 50, maintenance: 30, cost: 20 })]]);
    const recentStarts = [1, 2, 3].map(() => ({ projectId: 'demo', category: 'feature' as const }));
    const ready = [
      task({ id: 1, category: 'feature', priority: 90 }),
      task({ id: 2, category: 'bugfix', priority: 40 }),
      task({ id: 3, category: 'cost', priority: 30 }),
    ];
    // Shares so far: feature 100%, maintenance 0% (target 30%), cost 0% (target 20%).
    expect(ids(orderReadyTasks({ ready, projects, recentStarts, activeGoalIds: new Set() }))).toEqual([2, 3, 1]);
  });

  it('puts tasks linked to an active goal first within the same bucket', () => {
    const projects = new Map([['demo', project('demo', 50)]]);
    const ready = [
      task({ id: 1, priority: 90 }),
      task({ id: 2, priority: 40, goalId: 7 }),
      task({ id: 3, priority: 60, goalId: 8 }),
    ];
    expect(ids(orderReadyTasks({ ready, projects, recentStarts: [], activeGoalIds: new Set([7]) }))).toEqual([2, 1, 3]);
  });

  it('keeps a project ranked by its best task when the allocation moves a lower task first', () => {
    const projects = new Map([
      ['demo', project('demo', 50, { feature: 0, maintenance: 100, cost: 0 })],
      ['other', project('other', 50)],
    ]);
    const ready = [
      task({ id: 1, category: 'feature', priority: 90 }),
      task({ id: 2, category: 'bugfix', priority: 10 }),
      task({ id: 3, projectId: 'other', priority: 60 }),
    ];
    expect(ids(orderReadyTasks({ ready, projects, recentStarts: [], activeGoalIds: new Set() }))).toEqual([2, 1, 3]);
  });
});
