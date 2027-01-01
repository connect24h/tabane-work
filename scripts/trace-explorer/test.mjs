import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, render, combine, share } from './snapshot.mjs';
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

test('keeps overlapping task numbers separate and never republishes imported rows', () => {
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

test('keeps environment names and task text scoped to their fixed IDs', () => {
  const local = snapshot([run], 1234, false, [{ id: 12, title: 'East title', description: 'East summary' }]);
  const remote = share(snapshot([run], 1200, false, [{ id: 12, title: 'West title', description: 'West summary' }]), true);
  const all = combine(local, {
    local: 'east', displayName: 'Home',
    snapshots: [{ env: 'west', results: { displayName: 'Office', trace: remote } }],
  });
  assert.deepEqual(all.sources.map(({ env, displayName }) => ({ env, displayName })), [
    { env: 'east', displayName: 'Home' }, { env: 'west', displayName: 'Office' },
  ]);
  assert.equal(all.tasks.east[12].title, 'East title');
  assert.equal(all.tasks.west[12].title, 'West title');
  assert.doesNotMatch(JSON.stringify(share(local)), /East title|East summary/);
  assert.equal(share(local, true).tasks[12].summary, 'East summary');
});

test('bounds and sanitizes imported task text and rejects unsafe environment names', () => {
  const local = snapshot([run], 1234, false);
  const remote = { ...share(local), tasks: {
    12: { title: '<img> ' + 'x '.repeat(240), summary: 'safe\nkey=PRIVATE\n\nPRIVATE' },
  } };
  const all = combine(local, { local: 'east', snapshots: [
    { env: 'west', results: { displayName: 'Office </script><img>', trace: remote } },
  ] });
  assert.equal(all.tasks.west[12].title.length, 201);
  assert.equal(all.tasks.west[12].summary, 'safe');
  assert.doesNotMatch(render(all), /<\/script><img>/);
  assert.throws(() => combine(local, { local: 'east', displayName: 'bad\nname', snapshots: [] }));
  assert.throws(() => combine(local, { local: 'east', snapshots: [
    { env: 'west', results: { displayName: 'x'.repeat(49), trace: remote } },
  ] }));
  assert.throws(() => combine(local, { local: 'east', snapshots: [
    { env: 'west', results: { trace: { ...remote, tasks: { nope: remote.tasks[12] } } } },
  ] }));
});
