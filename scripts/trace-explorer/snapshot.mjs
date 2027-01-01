import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
const count = z.int().nonnegative();
const row = z.object({
  taskId: count,
  review: count.nullable(),
  harness: z.enum(['claude', 'codex']),
  startedAt: count.max(8640000000000000),
  durationMs: count,
  events: count,
  toolCalls: count,
  toolErrors: count,
  tokens: count,
  anomalies: z.object({
    repeated_shell_failure: count.optional(),
    edit_test_loop: count.optional(),
    error_burst: count.optional(),
    unverified_edit: count.optional(),
  }),
});
function preview(value, limit) {
  const text = (value ?? '')
    .split(/\r?\n\s*\r?\n|```|~~~|-----BEGIN /, 1)[0]
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/(?:authorization|bearer\s|cookie:|(?:token|pass(?:word|wd)?|secret|key|api[_ -]?key|パスワード|トークン)\s*[:=：]|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]{8,})/i.test(
          line,
        ),
    )
    .join(' ')
    .replace(/https?:\/\/[^\s]+|[\w.+-]*@[\w.-]+|\/[\w.-]+(?:\/[\w.*<>-]+)+|[\w+/=-]{36,}/gi, '［省略］')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}
export function snapshot(rows, until, partial, tasks = []) {
  const data = z
    .object({ rows: z.array(row), until: count, partial: z.boolean() })
    .parse({ rows, until, partial });
  const ids = new Set(data.rows.map((r) => r.taskId));
  data.tasks = Object.fromEntries(
    tasks
      .filter((t) => ids.has(t.id))
      .map((t) => [
        t.id,
        {
          title: preview(t.title, 200),
          summary: preview(t.description, 360),
        },
      ]),
  );
  return data;
}
export function render(data) {
  const asset = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
  const js = asset('viewer.js');
  const hash = createHash('sha256').update(js).digest('base64');
  return asset('page.html')
    .replace('SCRIPT_HASH', hash)
    .replace('/*STYLE*/', () => asset('style.css'))
    .replace('/*PAYLOAD*/', () => JSON.stringify(data).replaceAll('<', '\\u003c'))
    .replace('/*CLIENT*/', () => js);
}

const env = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const displayName = z.string().min(1).max(48).regex(/^[^\p{Cc}]+$/u);
const taskText = z.record(
  z.string().regex(/^\d+$/),
  z.object({ title: z.string(), summary: z.string() }),
);
function safeTasks(tasks, rows) {
  const ids = new Set(rows.map((r) => String(r.taskId)));
  return Object.fromEntries(
    Object.entries(tasks ?? {})
      .filter(([id]) => ids.has(id))
      .map(([id, task]) => [id, { title: preview(task.title, 200), summary: preview(task.summary, 360) }]),
  );
}
const metrics = z.object({
  until: count.max(8640000000000000),
  partial: z.boolean(),
  rows: z.array(row).max(16000),
});
const sharedTrace = metrics.extend({ tasks: taskText.optional() });
export function share(data, includeTaskText = false) {
  const parsed = sharedTrace.parse(data);
  const counters = metrics.parse(parsed);
  return includeTaskText ? { ...counters, tasks: safeTasks(parsed.tasks, counters.rows) } : counters;
}
export function combine(data, input) {
  const { local, displayName: localName, snapshots } = z
    .object({
      local: env,
      displayName: displayName.optional(),
      snapshots: z
        .array(
          z.object({
            env,
            results: z.object({ displayName: displayName.optional(), trace: sharedTrace.optional() }),
          }),
        )
        .max(64),
    })
    .parse(input);
  const combined = {
    ...data,
    local,
    rows: data.rows.map((r) => ({ ...r, env: local })),
    sources: [{ env: local, displayName: localName, until: data.until }],
    tasks: { [local]: safeTasks(taskText.parse(data.tasks ?? {}), data.rows) },
  };
  const seen = new Set();
  for (const item of snapshots) {
    const trace = item.results.trace;
    if (seen.has(item.env)) throw Error('Duplicate environment');
    seen.add(item.env);
    if (item.env === local || !trace) continue;
    if (combined.rows.length + trace.rows.length > 64000)
      throw Error('Combined trace exceeds 64000 sessions');
    combined.sources.push({ env: item.env, displayName: item.results.displayName, until: trace.until });
    combined.rows.push(...trace.rows.map((r) => ({ ...r, env: item.env })));
    combined.tasks[item.env] = safeTasks(trace.tasks, trace.rows);
    combined.partial ||= trace.partial;
  }
  return combined;
}
