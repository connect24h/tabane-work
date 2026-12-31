import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, render } from './snapshot.mjs';
const run = {
  taskId: 12,
  review: null,
  harness: 'claude',
  startedAt: 100,
  durationMs: 2000,
  events: 6,
  toolCalls: 2,
  toolErrors: 1,
  tokens: 200,
  anomalies: { error_burst: 1, secret: 'PRIVATE' },
  title: 'PRIVATE',
};
test('only allowlisted counters reach the browser', () => {
  const data = snapshot([run, { ...run, review: 2, harness: 'codex', taskId: 13 }], 1234, false);
  const html = render(data);
  assert.ok(!html.includes('PRIVATE'));
  assert.equal(data.rows.length, 2);
  assert.ok(html.includes('Stratum'));
  assert.equal(data.rows[1].review, 2);
  assert.throws(() => snapshot([{ ...run, tokens: -1 }], 1234, false));
});

test('ships one bounded task summary per visible ID and escapes embedded markup', () => {
  const tasks = [
    {
      id: 12,
      title: 'Fix </script><img>',
      description: 'Clean up temporary files. ' + 'a '.repeat(300),
      private: 'PRIVATE',
    },
    { id: 45, title: 'PRIVATE', description: 'PRIVATE' },
  ];
  const data = snapshot([run, run], 1234, false, tasks);
  assert.deepEqual(Object.keys(data.tasks), ['12']);
  assert.equal(data.tasks[12].title, tasks[0].title);
  assert.ok(data.tasks[12].summary.startsWith('Clean up'));
  assert.ok(data.tasks[12].summary.length <= 361);
  assert.doesNotMatch(render(data), /PRIVATE|<\/script><img>/);
});

test('excludes private addresses, paths, credentials and code from summaries', () => {
  const data = snapshot([run], 1234, false, [
    {
      id: 12,
      title: 'Fix /tmp/PRIVATE/file',
      description: 'Update docs.\nkey=PRIVATE\nAuthorization: Bearer PRIVATE\n\nPRIVATE',
    },
  ]);
  assert.doesNotMatch(render(data), /PRIVATE/);
  assert.match(data.tasks[12].summary, /Update docs/);
});

test('keeps overlapping task numbers separate and never republishes imported rows', async () => {
  const { combine, share } = await import('./snapshot.mjs');
  const local = snapshot([run], 1234, false, [{ id: 12, title: 'local title', description: 'local text' }]);
  const remote = { until: 1200, partial: true, rows: [run], tasks: local.tasks };
  const all = combine(local, {
    local: 'east',
    snapshots: [
      { env: 'east', results: { trace: remote } },
      { env: 'west', results: { trace: remote } },
      { env: 'old', results: {} },
    ],
  });
  assert.deepEqual(
    all.rows.map((r) => r.env),
    ['east', 'west'],
  );
  assert.equal(all.partial, true);
  assert.equal(share(local).rows.length, 1);
  assert.doesNotMatch(JSON.stringify(share(local)), /local title|local text|PRIVATE/);
  assert.throws(() =>
    combine(local, { local: 'east', snapshots: [{ env: '<script>', results: { trace: remote } }] }),
  );
});
