import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import type { GoalRecord } from '../store/goals.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { buildAutoScanPrompt, buildCrossReviewPrompt, buildTaskPrompt } from './dispatch-prompts.ts';

const cjk = /[぀-ヿ一-鿿]/u;
const project: ProjectRecord = {
  id: 'demo', repoPath: '/srv/demo', defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: 'pnpm test',
  lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
  siteOnly: false, sourceManifest: null, lastScannedAt: null, focusedUntil: null, allocation: null, createdAt: '', updatedAt: '',
};
const task: TaskRecord = {
  id: 7, projectId: 'demo', title: 'Add a test', description: 'Cover the empty case', kind: 'implement',
  category: 'test', risk: 'low', priority: 50, status: 'ready', preferredWorker: null, assignedWorker: 'codex',
  orchestrator: null, pardevRun: null, pardevTask: null, branch: null, worktreePath: null, baseCommit: null, goalId: null,
  resultSummary: null, verificationSummary: null, reviewStatus: 'needs_fix', reviewWorker: 'agy',
  reviewNotes: 'Check the boundary', reviewRounds: 1, reviewPardevRun: null, reviewPardevTask: null,
  createdBy: 'user', createdAt: '', updatedAt: '', startedAt: null, finishedAt: null,
};
const prompts = (lang?: 'en' | 'ja') => [
  buildTaskPrompt(project, task, lang),
  buildAutoScanPrompt(project, lang),
  buildCrossReviewPrompt(project, task, lang),
];

describe('worker prompts', () => {
  it('are written in English by default', () => {
    const [implement, scan, review] = prompts();
    for (const prompt of [implement, scan, review]) expect(prompt?.match(cjk)?.[0]).toBeUndefined();
    expect(implement).toMatch(/## Request\nCover the empty case\n\n## Cross-review findings/);
    expect(implement).toContain('- Tests: `pnpm test`');
    expect(scan).toContain('"category":');
    expect(review).toContain('{"verdict":"PASS"');
  });

  it('are written in Japanese when configured', () => {
    const [implement, scan, review] = prompts('ja');
    expect(implement).toMatch(/## 依頼内容\nCover the empty case\n\n## クロスレビューの指摘/);
    expect(scan).toContain('# 改善スキャンと新規タスク提案 (demo)');
    expect(review).toContain('# クロスレビュー #7: Add a test');
  });
});

describe('auto-scan goals', () => {
  const goal: GoalRecord = {
    id: 3, projectId: 'demo', title: 'Cut p95\nlatency', metric: 'p95 ms', baseline: 420, target: 200, current: 380,
    dueDate: '2027-01-31', status: 'active', createdAt: '', updatedAt: '', closedAt: null,
  };

  it('lists active goals on one line each and asks for a goalId', () => {
    const scan = buildAutoScanPrompt(project, 'en', [goal, { ...goal, id: 4, title: 'Docs', metric: 'pages', baseline: null, target: null, dueDate: null }]);
    expect(scan).toContain('## Active goals');
    expect(scan).toContain('- #3 Cut p95 latency (metric: p95 ms, 420 -> 200, current 380, due 2027-01-31)');
    expect(scan).toContain('- #4 Docs (metric: pages, current 380)');
    expect(scan).toContain('"goalId": 3');
    expect(scan.match(cjk)?.[0]).toBeUndefined();
  });

  it('omits the goal section and the goalId field without goals', () => {
    const scan = buildAutoScanPrompt(project, 'en', []);
    expect(scan).not.toContain('goal');
    expect(buildAutoScanPrompt(project, 'ja', [goal])).toContain('## 進行中の目的');
  });
});
