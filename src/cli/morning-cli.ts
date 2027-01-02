import { dirname, join } from 'node:path';
import { loadLocalConfig } from '../config/local-config.ts';
import { writePrivateState } from '../store/private-state.ts';
import { parseArgs } from 'node:util';
import { DEFAULT_WINDOW_DAYS, inWindow, listInbox } from '../services/inbox.ts';
import { readMorningTasks, type TaskRecord } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';

// Only expose identifiers and states. Review notes and verification output can contain private logs.
function reference({ id, projectId, status, reviewStatus }: Pick<TaskRecord, 'id' | 'projectId' | 'status' | 'reviewStatus'>) {
  return { id, projectId, status, reviewStatus };
}

function morningReport(tasks: readonly TaskRecord[], now: Date) {
  const inbox = listInbox(tasks, now);
  const updated = tasks.filter(task => inWindow(task.updatedAt, now, 1));
  const skipped = tasks.filter(task => task.finishedAt && inWindow(task.finishedAt, now, 1)
    && task.verificationSummary?.startsWith('verification skipped:'));
  return {
    schema: 'tabane-work-morning/v1',
    generatedAt: now.toISOString(),
    decisions: inbox.filter(item => item.group === 'approval' || (item.group === 'issues' && item.status === 'review')).map(reference),
    reviewPassed: inbox.filter(item => item.group === 'merge').map(reference),
    failed: inbox.filter(item => item.status === 'failed').map(reference),
    last24h: {
      done: updated.filter(task => task.status === 'done').map(reference),
      rework: updated.filter(task => task.reviewRounds > 0 || task.reviewStatus === 'needs_fix').map(reference),
      verificationSkipped: skipped.map(reference),
    },
  };
}

function row(label: string, items: readonly { id: number }[]): string {
  const ids = items.map(item => `#${item.id}`).join(' ');
  return `${label} ${items.length}件${ids ? `  ${ids}` : ''}`;
}

export function handleMorning(args: readonly string[], dbPath: string, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { save: { type: 'boolean' }, json: { type: 'boolean' } } });
  const report = morningReport(readMorningTasks(dbPath), rt.now?.() ?? new Date());
  const { done, rework, verificationSkipped } = report.last24h;
  const text = values.json ? JSON.stringify(report, null, 2) : [
    row('要判断', report.decisions),
    row('レビュー通過（取り込み待ち）', report.reviewPassed),
    row(`失敗（直近${DEFAULT_WINDOW_DAYS}日）`, report.failed),
    '直近24時間',
    row('完了', done),
    row('再作業履歴のある更新タスク', rework),
    row('検証スキップ', verificationSkipped),
  ].join('\n');
  if (values.save) {
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: loadLocalConfig().timeZone }).format(new Date(report.generatedAt));
    const dir = join(dirname(dbPath), 'morning');
    const ext = values.json ? 'json' : 'md';
    const body = values.json ? text : `# ${day}\n\n${text.replaceAll('\n', '  \n')}`;
    for (const name of [day, 'latest']) writePrivateState(join(dir, `${name}.${ext}`), `${body}\n`);
  }
  rt.stdout.write(`${text}\n`);
  return 0;
}
