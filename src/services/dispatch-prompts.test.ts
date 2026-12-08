import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { buildAutoScanPrompt, buildCrossReviewPrompt, buildTaskPrompt } from './dispatch-prompts.ts';

const cjk = /[぀-ヿ一-鿿]/u;
const project: ProjectRecord = {
  id: 'demo', repoPath: '/srv/demo', defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: 'pnpm test',
  lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
  sourceManifest: null, lastScannedAt: null, focusedUntil: null, createdAt: '', updatedAt: '',
};
const task: TaskRecord = {
  id: 7, projectId: 'demo', title: 'Add a test', description: 'Cover the empty case', kind: 'implement',
  category: 'test', risk: 'low', priority: 50, status: 'ready', preferredWorker: null, assignedWorker: 'codex',
  orchestrator: null, pardevRun: null, pardevTask: null, branch: null, worktreePath: null, baseCommit: null,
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
