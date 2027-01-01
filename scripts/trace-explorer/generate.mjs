import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, renameSync, accessSync, constants, statSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { readTraceTasks } from '../../src/store/work-db.ts';
import { collectTrace, summarizeTrace } from '../../src/services/trace.ts';
import { snapshot, render, share, combine } from './snapshot.mjs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultDbPath } from '../../src/config/local-config.ts';
import { taskEnvironment, verifyEnvironment } from '../../src/config/task-environment.ts';
const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    output: { type: 'string', short: 'o' },
    share: { type: 'string' },
    'share-task-text': { type: 'boolean' },
    environments: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  process.stdout.write(
    'tabane-stratum [--db FILE] [-o stratum.html] [--share metrics.json [--share-task-text]] [--environments export.json]\n',
  );
  process.exit(0);
}
const db = values.db ?? defaultDbPath();
if (values['share-task-text'] && !values.share)
  throw Error('--share-task-text requires --share');
const output = values.output ?? 'stratum.html';
const paths = [db, output, values.share, values.environments].filter(Boolean).map((p) => resolve(p));
if (
  new Set(paths).size !== paths.length ||
  !output.endsWith('.html') ||
  (values.share && !values.share.endsWith('.json'))
)
  throw Error('Use separate database, HTML and JSON paths');
const binary =
  process.env.TABANE_WORK_STRATUM_TRACE ?? fileURLToPath(new URL('./stratum-trace', import.meta.url));
if (!isAbsolute(binary)) throw Error('Set TABANE_WORK_STRATUM_TRACE to an absolute path');
accessSync(binary, constants.X_OK);
const now = Date.now(),
  until = new Date(now).toISOString();
const tasks = readTraceTasks(db, { since: new Date(now - 7 * 86400000).toISOString(), until });
let skipped = false;
const trace = await collectTrace(tasks, {
  binary,
  now,
  deadline: performance.now() + 30000,
  warn: () => {
    skipped = true;
  },
});
if (skipped && !trace.runs.length) throw Error('No logs could be parsed');
const { byHarness, truncated, timedOut } = summarizeTrace(tasks, trace);
function taskInfo(runs) {
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    const ids = [...new Set(runs.map((r) => r.taskId))];
    return database
      .prepare(
        'SELECT id, title, substr(description,1,1200) AS description FROM tasks WHERE id IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(ids));
  } finally {
    database.close();
  }
}
const data = snapshot(trace.runs, now, skipped || timedOut || truncated.length > 0, taskInfo(trace.runs));
function save(path, contents) {
  const tmp = path + '.' + process.pid;
  writeFileSync(tmp, contents, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
let view = data;
if (values.environments) {
  const info = statSync(values.environments);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('Expected a snapshot file up to 32 MiB');
  view = combine(data, verifyEnvironment(JSON.parse(readFileSync(values.environments, 'utf8'))));
} else {
  const environment = taskEnvironment();
  if (environment) view = combine(data, environment);
}
if (values.share) save(values.share, JSON.stringify(share(data, values['share-task-text'])));
save(output, render(view));
process.stdout.write(
  JSON.stringify({ period: { until }, trace: { byHarness, truncated, timedOut: timedOut || skipped } }) +
    '\n',
);
