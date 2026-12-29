import { isAbsolute } from 'node:path';
import { CODEX_NOTE, collectTrace, summarizeTrace, totals, type Trace } from '../services/trace.ts';
import { readTraceTasks } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';

function metrics(data: ReturnType<typeof totals> | Trace['runs'][number]) {
  const anomalies = Object.entries(data.anomalies).map(([kind, n]) => `${kind}=${n}`);
  return [
    `イベント ${data.events}`, `ツール呼び出し ${data.toolCalls}`, `ツールエラー ${data.toolErrors}`,
    `トークン ${data.tokens}`, ...anomalies,
  ].join('  ');
}

function describeTrace(trace: Trace, sum: ReturnType<typeof totals>, notes: string[]) {
  return [
    ...trace.runs.map(run => [
      run.review === null ? '実装' : `レビュー ${run.review}`, run.harness,
      new Date(run.startedAt).toISOString(), `${run.durationMs}ms`, metrics(run),
    ].join('  ')),
    ...(sum.runs ? [] : ['対象ログの解析結果は0件です。']),
    ...notes,
    `合計 ${sum.runs}件  ${metrics(sum)}`,
  ].join('\n');
}

interface Context {
  readonly binary: string;
  readonly dbPath: string;
  readonly rt: CliRuntime;
}

export async function handleTrace(id: number, json: boolean, { binary, dbPath, rt }: Context) {
  if (!isAbsolute(binary)) {
    rt.stderr.write('TABANE_WORK_STRATUM_TRACE が未設定か相対パスです。実行ファイルの絶対パスを指定してください。\n');
    return 1;
  }
  const tasks = readTraceTasks(dbPath, { id });
  if (!tasks.length) throw new Error(`Task not found: ${id}`);
  const now = rt.now?.() ?? new Date();
  const trace = await collectTrace(tasks, {
    binary, now: now.getTime(), deadline: Infinity, warn: message => rt.stderr.write(message + '\n'),
  });
  const sum = totals(trace.runs);
  const notes = [
    ...(trace.truncated.length ? ['対象ログを新しい順に50件に制限しました。'] : []),
    ...(trace.runs.some(run => run.harness === 'codex') ? [CODEX_NOTE] : []),
  ];
  const data = { taskId: id, runs: trace.runs, truncated: !!trace.truncated.length, notes, totals: sum };
  rt.stdout.write((json ? JSON.stringify(data, null, 2) : describeTrace(trace, sum, notes)) + '\n');
  return 0;
}

export async function weeklyTrace({ binary, dbPath, rt }: Context, until: string) {
  const deadline = performance.now() + 30_000;
  const now = Date.parse(until);
  const since = new Date(now - 7 * 86_400_000).toISOString();
  const tasks = readTraceTasks(dbPath, { since, until });
  const trace = await collectTrace(tasks, { binary, now, deadline, warn: message => rt.stderr.write(message + '\n') });
  return summarizeTrace(tasks, trace);
}
