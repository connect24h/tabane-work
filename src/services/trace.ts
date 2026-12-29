import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { traceLogs, type TraceLog, type TraceTask } from './trace-logs.ts';

const count = z.int().nonnegative();
const result = z.object({
  file_index: count, harness: z.enum(['claude', 'codex']), schema_version: z.literal(1),
  started_at: count.max(8_640_000_000_000_000), duration_ms: z.number().nonnegative(),
  events: z.object({ total: count }),
  tool_calls: z.object({ total: count, tool_errors: z.record(z.string(), z.unknown()) }),
  tokens: z.object({ total: count }),
  anomalies: z.object({ by_kind: z.record(z.string(), z.unknown()) }),
});
const envelope = z.object({ results: z.array(z.unknown()).max(50) });
const key = /^[A-Za-z0-9_.:-]{1,64}$/;
const kinds = ['repeated_shell_failure', 'edit_test_loop', 'error_burst', 'unverified_edit'] as const;
type Anomalies = Partial<Record<typeof kinds[number], number>>;

function visibleAnomalies(log: TraceLog, data: Record<string, unknown>) {
  const anomalies: Anomalies = {};
  for (const kind of kinds) {
    if (kind === 'unverified_edit' && (log.review !== null || log.task.kind !== 'implement')) continue;
    const value = count.safeParse(data[kind]);
    if (value.success && value.data) anomalies[kind] = value.data;
  }
  return anomalies;
}

function readRun(log: TraceLog, data: z.infer<typeof result>) {
  let toolErrors = 0;
  for (const [name, value] of Object.entries(data.tool_calls.tool_errors)) {
    const parsed = count.safeParse(value);
    if (key.test(name) && parsed.success) toolErrors += parsed.data;
  }
  return {
    taskId: log.task.id, review: log.review, harness: log.harness,
    startedAt: data.started_at, durationMs: data.duration_ms, events: data.events.total,
    toolCalls: data.tool_calls.total, toolErrors, tokens: data.tokens.total,
    anomalies: visibleAnomalies(log, data.anomalies.by_kind),
  };
}

type Run = ReturnType<typeof readRun>;

function parseRuns(stdout: string, logs: TraceLog[]): Run[] {
  const { results } = envelope.parse(JSON.parse(stdout));
  const seen = new Set<number>();
  const runs: Run[] = [];
  for (const item of results) {
    const parsed = result.safeParse(item);
    if (!parsed.success) continue;
    const index = parsed.data.file_index;
    const log = logs[index];
    if (!log || seen.has(index) || parsed.data.harness !== log.harness) continue;
    seen.add(index);
    runs.push(readRun(log, parsed.data));
  }
  return runs;
}

function batch(binary: string, logs: TraceLog[], timeout: number): Promise<Run[]> {
  if (!isAbsolute(binary)) return Promise.resolve([]);
  const args = ['--harness', logs[0]!.harness, ...logs.map(log => log.path)];
  return new Promise<Run[]>(resolve => {
    execFile(binary, args, {
      encoding: 'utf8',
      timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    }, (error, stdout) => {
      if (error) return resolve([]);
      try {
        resolve(parseRuns(stdout, logs));
      } catch {
        // Diagnostics must never include raw process output.
        resolve([]);
      }
    });
  }).catch(() => []);
}

interface TraceOptions {
  readonly binary: string;
  readonly now: number;
  readonly deadline: number;
  readonly warn: (message: string) => void;
}

export async function collectTrace(tasks: TraceTask[], options: TraceOptions) {
  const { binary, now, deadline, warn } = options;
  const { logs, truncated } = traceLogs(tasks, now, deadline);
  const runs: Run[] = [];
  for (const harness of ['claude', 'codex'] as const) {
    const files = logs.filter(log => log.harness === harness);
    for (let i = 0; i < files.length; i += 50) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return { runs, truncated, timedOut: true };
      const group = files.slice(i, i + 50);
      const results = await batch(binary, group, Math.min(60_000, remaining));
      if (performance.now() >= deadline) return { runs, truncated, timedOut: true };
      if (results.length < group.length) warn(`警告: ${harness} のログ ${group.length - results.length}件を解析できませんでした。`);
      runs.push(...results);
    }
  }
  return { runs, truncated, timedOut: performance.now() >= deadline };
}

export type Trace = Awaited<ReturnType<typeof collectTrace>>;

export function totals(runs: Run[]) {
  const anomalies: Anomalies = {};
  const sum = { runs: runs.length, events: 0, toolCalls: 0, toolErrors: 0, tokens: 0, anomalies };
  for (const run of runs) {
    sum.events += run.events;
    sum.toolCalls += run.toolCalls;
    sum.toolErrors += run.toolErrors;
    sum.tokens += run.tokens;
    for (const kind of kinds) {
      const n = run.anomalies[kind];
      if (n) anomalies[kind] = (anomalies[kind] ?? 0) + n;
    }
  }
  return sum;
}

export function summarizeTrace(tasks: TraceTask[], trace: Trace) {
  const { runs, truncated, timedOut } = trace;
  const byHarness = { claude: { runs: 0, toolErrors: 0, tokens: 0 }, codex: { runs: 0, toolErrors: 0, tokens: 0 } };
  const anomalyRuns: Anomalies = {};
  const errors = new Map<number, number>();
  for (const run of runs) {
    const group = byHarness[run.harness];
    group.runs++;
    group.toolErrors += run.toolErrors;
    group.tokens += run.tokens;
    for (const kind of kinds) {
      if (run.anomalies[kind]) anomalyRuns[kind] = (anomalyRuns[kind] ?? 0) + 1;
    }
    errors.set(run.taskId, (errors.get(run.taskId) ?? 0) + run.toolErrors);
  }
  const topTasks = tasks.map(({ id, title }) => ({ id, title, toolErrors: errors.get(id) ?? 0 }))
    .filter(task => task.toolErrors > 0)
    .sort((a, b) => b.toolErrors - a.toolErrors || a.id - b.id).slice(0, 5);
  const notes = byHarness.codex.runs ? [CODEX_NOTE] : [];
  return { byHarness, anomalyRuns, topTasks, truncated, timedOut, notes };
}

export type TraceSummary = ReturnType<typeof summarizeTrace>;
export const CODEX_NOTE = '異常検知は codex では未対応';
