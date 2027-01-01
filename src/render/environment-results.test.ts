import { expect, it } from 'vitest';
import { renderEnvironments } from './environment-results.ts';
const project = {
  id: 'demo',
  done: 2,
  failed: 1,
  rejected: 0,
  waiting: { merge: 1, proposals: 0, attention: 0 },
  recent: [{ title: 'PRIVATE' }],
};
const snapshot = {
  env: 'west',
  results: { generatedAt: '2026-01-02T00:00:00Z', days: 7, projects: [project] },
};
it('renders read-only environment filters and ignores descriptions and action controls', () => {
  const html = renderEnvironments(
    { local: 'east', snapshots: [snapshot, { ...snapshot, env: 'east' }] },
    'ja',
  );
  expect(html).toContain('west');
  expect(html).toContain('east');
  expect(html).toContain('demo');
  expect(html).not.toMatch(/PRIVATE|<form|<script/);
  expect(() =>
    renderEnvironments({ local: 'east', snapshots: [{ ...snapshot, env: '<script>' }] }, 'en'),
  ).toThrow();
});

it('keeps large environment snapshots compact and marks empty snapshots', () => {
  const many = {
    ...snapshot,
    results: {
      ...snapshot.results,
      projects: Array.from({ length: 7 }, (_, i) => ({ ...project, id: 'demo-' + i })),
    },
  };
  const html = renderEnvironments({ local: 'east', snapshots: [many] }, 'ja');
  expect(html).toContain('<details>');
  expect(html).toContain('14');
  expect(renderEnvironments({ local: 'east', snapshots: [] }, 'ja')).toContain('共有された集計はありません');
});

it('shows distinct remote task identities and escaped optional task text', () => {
  const html = renderEnvironments({ local: 'east', displayName: 'Home', snapshots: [{
    ...snapshot, results: { ...snapshot.results, displayName: 'West <lab>',
      trace: { rows: [{ taskId: 7 }, { taskId: 7 }, { taskId: 9 }], tasks: {
        '7': { title: '<script>danger</script>', summary: 'A & B' },
      } },
    },
  }] }, 'en', './stratum.html');
  expect(html).toContain('West &lt;lab&gt; (west)');
  expect(html).toContain('Home (east)');
  expect(html.match(/>west:7<\/a>/g)).toHaveLength(1);
  expect(html).toContain('west:9');
  expect(html).toContain('href="./stratum.html#task-west:7"');
  expect(html).toContain('&lt;script&gt;danger&lt;/script&gt;');
  expect(html).toContain('A &amp; B');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<form');
});

it('checks display and task text bounds and omits Stratum links without configuration', () => {
  const plain = renderEnvironments({ local: 'east', snapshots: [{ ...snapshot,
    results: { ...snapshot.results, trace: { rows: [{ taskId: 1 }] } },
  }] }, 'en');
  expect(plain).toContain('west:1');
  expect(plain).not.toContain('#task-west:1');
  for (const invalid of [
    { local: 'east', displayName: 'x'.repeat(49), snapshots: [] },
    { local: 'east', snapshots: [{ ...snapshot, results: { ...snapshot.results, displayName: 'x'.repeat(49) } }] },
    { local: 'east', snapshots: [{ ...snapshot, results: { ...snapshot.results,
      trace: { rows: [{ taskId: 1 }], tasks: { '1': { title: 'x'.repeat(202), summary: 'ok' } } },
    } }] },
    { local: 'east', snapshots: [{ ...snapshot, results: { ...snapshot.results,
      trace: { rows: [{ taskId: 1 }], tasks: { '1': { title: 'ok', summary: 'x'.repeat(362) } } },
    } }] },
  ]) expect(() => renderEnvironments(invalid, 'en')).toThrow();
});
