import { terminalSafe } from '../render/terminal-text.ts';
import type { WorkReport } from './report.ts';
import type { TraceSummary } from './trace.ts';

const NONE = '該当なし';
const UNKNOWN = '不明';

export function formatReport(report: WorkReport & { trace?: TraceSummary }): string {
  return [
    '# 運用レポート',
    '',
    `集計期間 ${report.period.since} 〜 ${report.period.until}`,
    '',
    '## 全体',
    '',
    ...formatMetrics(report.overall),
    ...report.projects.flatMap((project) => [
      '', `## プロジェクト ${markdownText(project.projectId)}`, '', ...formatMetrics(project),
    ]),
    '',
    `## ${report.staleDays}日以上の承認待ち`,
    '',
    ...(report.staleProposals.length
      ? report.staleProposals.map(({ projectId, taskId, pendingSince }) =>
        `- #${taskId}（${markdownText(projectId)}） ${pendingSince}`)
      : [NONE]),
    ...(report.trace ? formatTrace(report.trace) : []),
  ].join('\n');
}

function formatTrace({ byHarness, anomalyRuns, topTasks, truncated, timedOut, notes }: TraceSummary): string[] {
  return [
    '', '## Trace（直近7日）', '',
    ...Object.entries(byHarness).map(([harness, data]) =>
      `- ${harness} 実行 ${data.runs}件、ツールエラー ${data.toolErrors}件、トークン ${data.tokens}`),
    ...notes.map(note => `- ${note}`),
    '- 異常を検出した実行数',
    ...Object.entries(anomalyRuns).map(([kind, n]) => `  - ${kind} ${n}件`),
    ...(Object.keys(anomalyRuns).length ? [] : [`  - ${NONE}`]),
    '- ツールエラーの多いタスク（上位5件）',
    ...topTasks.map(({ id, title, toolErrors }) => `  - #${id} ${markdownText(title)}（${toolErrors}件）`),
    ...(topTasks.length ? [] : [`  - ${NONE}`]),
    ...(truncated.length ? [`- 新しいログ50件に制限したタスク ${truncated.map(id => '#' + id).join('、')}`] : []),
    ...(timedOut ? ['- 30秒で集計を打ち切りました。'] : []),
  ];
}

function formatMetrics(metrics: WorkReport['overall']): string[] {
  const { failed, rework, approvalPending, disk } = metrics;
  const failedByKind = Object.entries(failed.byKind)
    .map(([kind, value]) => `${kind === 'unknown' ? UNKNOWN : kind} ${count(value)}`).join(' / ');
  return [
    `- 完了数 ${count(metrics.done)}`,
    `- 却下数 ${count(metrics.rejected)}`,
    `- 失敗数 ${count(failed.total)}（${failedByKind}）`,
    `- 着手から終了までの中央値 ${duration(metrics.medianExecutionMs)}`,
    `- レビュー待ちの中央値 ${duration(metrics.medianReviewWaitMs)}`,
    `- 差し戻し率 ${rate(rework.rate, rework.needsFix, rework.reviewed)}`,
    `- 再実行したタスク数 ${count(metrics.rerunTasks)}`,
    `- 承認待ち数 ${count(approvalPending.count)}`,
    `- 最古の承認待ち ${approvalPending.oldestAt ?? NONE}`,
    `- レビュー待ち数 ${count(metrics.reviewPending)}`,
    `- レビュー未実施数 ${count(metrics.reviewIncomplete)}`,
    `- 作業ツリーの使用容量 ${bytes(disk.worktreeBytes, NONE)}`,
    `- ファイルシステムの空き容量 ${bytes(disk.availableBytes, '0 B')}`,
    `- 提案元ごとの採択率${metrics.acceptanceBySource.length ? '' : ` ${NONE}`}`,
    ...metrics.acceptanceBySource.map(({ source, accepted, decided, rate: value }) =>
      `  - ${source === null ? '非公開の提案元' : markdownText(source)} ${rate(value, accepted, decided)}`),
  ];
}

function count(value: number): string {
  return value === 0 ? NONE : `${value}件`;
}

function rate(value: number | null, numerator: number, denominator: number): string {
  return value === null ? NONE : `${(value * 100).toFixed(1)}%（${numerator}/${denominator}件）`;
}

function duration(ms: number | null): string {
  return ms === null ? NONE : `${(ms / 3_600_000).toFixed(2)}時間`;
}

function bytes(value: number | null, zero: string): string {
  if (value === null) return UNKNOWN;
  if (value === 0) return zero;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`;
  return `${value} B`;
}

function markdownText(value: string): string {
  return terminalSafe(value).replace(/[\\`*_{}[\]()#+.!|<>~&]/g, '\\$&');
}
