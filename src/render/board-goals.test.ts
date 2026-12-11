import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { evaluateBudget } from '../domain/budget.ts';
import type { GoalRecord } from '../store/goals.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { renderWorkBoard, type BoardInput } from './work-board.ts';

const generatedAt = new Date('2026-12-05T02:36:00.000Z'); // 11:36 in Tokyo

const project: ProjectRecord = {
  id: 'demo', repoPath: '/srv/demo', defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: null,
  lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
  siteOnly: false, sourceManifest: null, lastScannedAt: null, focusedUntil: null, allocation: null, createdAt: '', updatedAt: '',
};

const goal: GoalRecord = {
  id: 3, projectId: 'demo', title: 'Cut <p95> latency', metric: 'p95 ms', baseline: 420, target: 200, current: 380,
  dueDate: '2026-12-15', status: 'active', createdAt: '', updatedAt: '', closedAt: null,
};

function task(id: number, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id, projectId: 'demo', title: `Task ${id}`, description: '', kind: 'implement', category: 'feature', risk: 'low',
    priority: 50, status: 'ready', preferredWorker: null, assignedWorker: null, orchestrator: null, pardevRun: null,
    pardevTask: null, branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null,
    verificationSummary: null, reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0,
    reviewPardevRun: null, reviewPardevTask: null, createdBy: 'user', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    startedAt: null, finishedAt: null, ...overrides,
  };
}

function board(overrides: Partial<BoardInput> = {}): BoardInput {
  return {
    budget: evaluateBudget({ windows: [], failures: [], warning: false }, generatedAt),
    projects: [project], tasks: [], links: [], generatedAt, timeZone: 'Asia/Tokyo', ...overrides,
  };
}

describe('board goals and allocation', () => {
  it('shows nothing extra without goals or allocations', () => {
    const html = renderWorkBoard(board());
    expect(html).not.toContain('goals-heading');
    expect(html).not.toContain('allocation-heading');
  });

  it('lists active goals with escaped text, metric progress, linked task counts and days to the due date', () => {
    const tasks = [
      task(1, { goalId: 3, status: 'done' }), task(2, { goalId: 3, status: 'running' }),
      task(3, { goalId: 3, status: 'rejected' }), task(4),
    ];
    const overdue = { ...goal, id: 4, title: 'Docs', metric: 'pages', baseline: null, target: null, current: null, dueDate: '2026-12-01' };
    const html = renderWorkBoard(board({ tasks, goals: [goal, overdue, { ...goal, id: 5, title: 'Undated', dueDate: null }] }));
    expect(html).toContain('id="goals-heading"');
    expect(html).toContain('Cut &lt;p95&gt; latency');
    expect(html).toContain('420 → 380 / 200');
    // Rejected tasks are not part of the goal's work.
    expect(html).toContain('1/2');
    expect(html).toContain('2026-12-15 (in 10 days)');
    expect(html).toContain('2026-12-01 (4 days overdue)');
    expect(html.match(/class="scroll-x"[^>]*>\s*<table>/g)).toHaveLength(3);
  });

  it('compares the allocation with starts in the last 7 days', () => {
    const allocated = { ...project, allocation: { feature: 50, maintenance: 30, cost: 20 } };
    const started = (id: number, category: TaskRecord['category'], at: string) => task(id, { category, startedAt: at });
    const tasks = [
      started(1, 'feature', '2026-12-04T00:00:00.000Z'), started(2, 'bugfix', '2026-12-03T00:00:00.000Z'),
      started(3, 'test', '2026-12-02T00:00:00.000Z'), started(4, 'feature', '2026-11-20T00:00:00.000Z'),
    ];
    const html = renderWorkBoard(board({ projects: [allocated, { ...project, id: 'plain' }], tasks }));
    expect(html).toContain('id="allocation-heading"');
    expect(html).toContain('50% · 1 (33%)');
    expect(html).toContain('30% · 2 (67%)');
    expect(html).toContain('20% · 0 (0%)');
    const allocationSection = /<section aria-labelledby="allocation-heading">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    expect(allocationSection).toContain('<strong>demo</strong>');
    expect(allocationSection).not.toContain('plain');
  });

  it('shows missing values, no starts and the due date around midnight in the board time zone', () => {
    const allocated = { ...project, allocation: { feature: 50, maintenance: 30, cost: 20 } };
    const blank = { ...goal, baseline: null, target: null, current: null, dueDate: null };
    const html = renderWorkBoard(board({ projects: [allocated], goals: [blank] }));
    expect(html).toContain('– → – / –');
    expect(html).toContain('<td class="nowrap">–</td>');
    expect(html.match(/% · 0 \(0%\)/g)).toHaveLength(3);

    const at = (iso: string) => renderWorkBoard(board({ goals: [goal], generatedAt: new Date(iso) }));
    expect(at('2026-12-14T14:59:00.000Z')).toContain('2026-12-15 (in 1 day)'); // 23:59 in Tokyo
    expect(at('2026-12-14T15:00:00.000Z')).toContain('2026-12-15 (today)'); // 00:00 in Tokyo
    expect(at('2026-12-15T15:00:00.000Z')).toContain('2026-12-15 (1 day overdue)');
  });

  it('renders the sections in Japanese when configured', () => {
    const allocated = { ...project, allocation: { feature: 50, maintenance: 30, cost: 20 } };
    const html = renderWorkBoard(board({ lang: 'ja', projects: [allocated], goals: [goal] }));
    expect(html).toContain('2026-12-15（あと10日）');
    expect(html).toContain('>目的 <span');
    expect(html).toContain('>配分（直近7日の着手） <span');
  });
});
