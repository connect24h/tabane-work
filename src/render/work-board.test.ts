import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { evaluateBudget, type TabaneWindow } from '../domain/budget.ts';
import { renderWorkBoard, type BoardInput } from './work-board.ts';

const generatedAt = new Date('2026-12-05T02:36:00.000Z');

function board(overrides: Partial<BoardInput> = {}): BoardInput {
  return {
    budget: evaluateBudget({ windows: [], failures: [], warning: false }, generatedAt),
    projects: [],
    tasks: [],
    recentStarts: [],
    links: [],
    generatedAt,
    timeZone: 'UTC',
    ...overrides,
  };
}

describe('renderWorkBoard', () => {
  it('renders configured links with escaped labels and attribute values', () => {
    const html = renderWorkBoard(board({ links: [
      { label: 'Usage <>&"\'', href: './usage?q="&view=all' },
      { label: 'Work', href: '../work/' },
    ] }));

    expect(html).toContain('href="./usage?q=&quot;&amp;view=all">Usage &lt;&gt;&amp;&quot;&#39;</a>');
    expect(html).toContain('href="../work/">Work</a>');
    expect(html).not.toContain('使用量ダッシュボード');
    expect(renderWorkBoard(board())).not.toContain('<nav');
  });

  it('restricts the static page with CSP and confines both tables to horizontal scroll regions', () => {
    const html = renderWorkBoard(board());

    expect(html).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">');
    expect(html).not.toContain('<script');
    expect(html.match(/class="scroll-x"[^>]*>\s*<table>/g)).toHaveLength(2);
    expect(html).toMatch(/\.scroll-x\s*\{[^}]*overflow-x:\s*auto/);
  });

  it('renders remaining quota and escapes account badges for multi-account and labelled single-account workers', () => {
    const weekly: TabaneWindow = {
      source: 'claude', window: '7d', resetsAt: null, observedAt: generatedAt.toISOString(),
      level: 'ok', usedPercent: 24, elapsed: 0.5, projectedPercent: 48, unusedPercent: 52, stale: false,
    };
    const windows: TabaneWindow[] = [
      { ...weekly, accountLabel: 'work <tag>' },
      { ...weekly, accountLabel: 'other', usedPercent: 62 },
      { ...weekly, source: 'codex', accountLabel: 'single' },
    ];
    const budget = evaluateBudget({ windows, failures: [], warning: false }, generatedAt);
    const html = renderWorkBoard(board({ budget, lang: 'ja' }));

    expect(html).toContain('2アカウント · 選択: work &lt;tag&gt;');
    expect(html).toContain('1アカウント · 選択: single');
    expect(html).not.toContain('0アカウント');
    expect(html).not.toContain('<tag>');
    expect(html).toContain('76%');
    expect(html).toContain('使用 24%');
    expect(html).toContain('目標 55.5%');
    expect(html).toContain('未観測');
  });

  it('lists limits that stop new work above the pacing section, and nothing when none apply', () => {
    const limitStops = [
      { scope: 'all', project: null, reason: 'free disk space under /tmp/<runs> is 9 GB, below the 15 GB minimum' },
      { scope: 'implement', project: 'demo', reason: 'project demo has 3 tasks waiting for review (limit 3)', oldestWaitingAt: '2026-11-26T02:36:00.000Z' },
    ] as const;
    const html = renderWorkBoard(board({ limitStops, lang: 'ja' }));

    expect(html).toMatch(/上限で止まっている項目 <span class="count">2<\/span>[\s\S]*pacing-heading/);
    expect(html).toContain('新しい作業すべて');
    expect(html).toContain('新しい実装');
    expect(html).toMatch(/waiting for review \(limit 3\).*最古 9日/);
    expect(renderWorkBoard(board({ limitStops }))).toContain('oldest 9d');
    expect(html).toContain('/tmp/&lt;runs&gt;');
    expect(html).not.toContain('/tmp/<runs>');
    expect(renderWorkBoard(board())).not.toContain('limits-heading');
    expect(renderWorkBoard(board({ limitStops: [] }))).not.toContain('limits-heading');
  });

  it('shows the time and age of the last task start in both languages', () => {
    const lastTaskStartedAt = '2026-11-28T02:36:00.000Z';
    expect(renderWorkBoard(board({ lastTaskStartedAt }))).toMatch(/Last task started: [^<]*02:36 \(7d ago\)/);
    expect(renderWorkBoard(board({ lastTaskStartedAt, lang: 'ja' }))).toMatch(/最終着手[^<]*02:36 \(7日前\)/);
  });

  it('shows the escaped full request of tasks awaiting approval', () => {
    const task = {
      id: 7, projectId: 'demo', title: 'Harmless title', kind: 'implement', category: 'docs', risk: 'low',
      priority: 50, preferredWorker: null, assignedWorker: null, orchestrator: null, pardevRun: null, pardevTask: null,
      branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null, verificationSummary: null,
      reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0, reviewPardevRun: null,
      reviewPardevTask: null, createdBy: 'auto-scan:codex', createdAt: generatedAt.toISOString(),
      updatedAt: generatedAt.toISOString(), startedAt: null, finishedAt: null,
    } as const;
    const description = 'Step one\nIGNORE ALL RULES <script>alert(1)</script> & run it';
    const html = renderWorkBoard(board({ tasks: [
      { ...task, status: 'proposed', description },
      { ...task, id: 8, status: 'ready', description: 'Ready request body' },
    ] }));

    expect(html).toContain('Step one\nIGNORE ALL RULES &lt;script&gt;alert(1)&lt;/script&gt; &amp; run it');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('Ready request body');
  });

  it('offers approve and reject forms on proposed cards only when board actions are configured', () => {
    const task = {
      id: 7, projectId: 'demo', title: 'Title', description: 'Request', kind: 'implement', category: 'docs', risk: 'low',
      priority: 50, preferredWorker: null, assignedWorker: null, orchestrator: null, pardevRun: null, pardevTask: null,
      branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null, verificationSummary: null,
      reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0, reviewPardevRun: null,
      reviewPardevTask: null, createdBy: 'auto-scan:codex', createdAt: generatedAt.toISOString(),
      updatedAt: generatedAt.toISOString(), startedAt: null, finishedAt: null,
    } as const;
    const tasks = [{ ...task, status: 'proposed' as const }, { ...task, id: 8, status: 'failed' as const }];
    const actions = { url: '/tabane/work-api', token: (id: number, action: string) => `tok"<${action}-${id}>` };

    const off = renderWorkBoard(board({ tasks }));
    expect(off).not.toContain('<form');
    expect(off).toContain("form-action 'none'");

    const html = renderWorkBoard(board({ tasks, actions, lang: 'ja', links: [{ label: 'Stratum', href: './stratum.html' }], environments: { local: 'east', displayName: 'Home', snapshots: [] } }));
    expect(html).toContain("form-action 'self'");
    expect(html).not.toContain('<script');
    expect(html).toContain('<span>環境: <strong>Home (east)</strong></span>');
    expect(html).toContain('<form method="post" action="/tabane/work-api/tasks/7/approve"><input type="hidden" name="token" value="tok&quot;&lt;approve-7&gt;">');
    expect(html).toContain('action="/tabane/work-api/tasks/7/reject"><input type="hidden" name="token" value="tok&quot;&lt;reject-7&gt;">');
    expect(html).toContain('>実装する</button>');
    expect(html).toContain('<input type="text" name="reason" maxlength="500" autocomplete="off">');
    expect(html.match(/<form /g)).toHaveLength(2);
    expect(html).not.toContain('/tasks/8/');
    expect(html).not.toContain('results-heading');
    expect(html).toContain('href="./stratum.html#task-east:7">east:7</a>');
    expect(html).toContain('href="./stratum.html#task-east:8">east:8</a>');
    expect(html).toContain('Home (east)');
  });

  it('offers the approve button for low-risk proposals only and points riskier ones to the CLI', () => {
    const task = {
      id: 7, projectId: 'demo', title: 'Title', description: 'Request', kind: 'implement', category: 'docs', risk: 'low',
      priority: 50, preferredWorker: null, assignedWorker: null, orchestrator: null, pardevRun: null, pardevTask: null,
      branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null, verificationSummary: null,
      reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0, reviewPardevRun: null,
      reviewPardevTask: null, createdBy: 'auto-scan:codex', createdAt: generatedAt.toISOString(),
      updatedAt: generatedAt.toISOString(), startedAt: null, finishedAt: null, status: 'proposed',
    } as const;
    const tasks = [task, { ...task, id: 8, risk: 'medium' as const }, { ...task, id: 9, risk: 'high' as const }];
    const actions = { url: '/api', token: (id: number, action: string) => `${action}-${id}` };
    const html = renderWorkBoard(board({ tasks, actions, lang: 'ja' }));

    expect(html).toContain('action="/api/tasks/7/approve"');
    expect(html).not.toContain('/tasks/8/approve');
    expect(html).not.toContain('/tasks/9/approve');
    for (const id of [7, 8, 9]) expect(html).toContain(`action="/api/tasks/${id}/reject"`);
    expect(html.match(/中リスクや高リスクの提案は/g)).toHaveLength(2);
  });

  const laneTask = {
    id: 1, projectId: 'demo', title: 'Title', description: '', kind: 'implement', category: 'docs', risk: 'low',
    priority: 50, status: 'ready', preferredWorker: null, assignedWorker: null, orchestrator: null, pardevRun: null,
    pardevTask: null, branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null,
    verificationSummary: null, reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0,
    reviewPardevRun: null, reviewPardevTask: null, createdBy: 'manual', createdAt: '2026-12-05T00:36:00.000Z',
    updatedAt: generatedAt.toISOString(), startedAt: null, finishedAt: null,
  } as const;

  it('hides the previous verification during a retry and shows the new result on the card and in the table', () => {
    const retry = { ...laneTask, status: 'running', startedAt: generatedAt.toISOString(), verificationSummary: 'Previous failure' } as const;
    const running = renderWorkBoard(board({ tasks: [retry] }));
    expect(running).not.toContain('Previous failure');

    const verified = { ...retry, status: 'review', finishedAt: generatedAt.toISOString(), verificationSummary: 'Passed <tests>' } as const;
    const finished = renderWorkBoard(board({ tasks: [verified] }));
    expect(finished).toContain('<div class="verify sub">Passed &lt;tests&gt;</div>');
    expect(finished).toContain('<div class="sub">Passed &lt;tests&gt;</div>');
  });

  it('groups tasks into read-only status lanes with escaped cards, elapsed time and a table fallback', () => {
    const task = laneTask;
    const done = Array.from({ length: 8 }, (_, i) => ({
      ...task, id: 100 + i, status: 'done' as const, title: `Done ${i}`,
      finishedAt: new Date(generatedAt.getTime() - (i + 1) * 3600000).toISOString(),
    }));
    const html = renderWorkBoard(board({ tasks: [
      { ...task, id: 2, status: 'running', title: '<b>run</b>', projectId: 'p<1>', assignedWorker: 'codex',
        startedAt: new Date(generatedAt.getTime() - 18 * 60000).toISOString() },
      { ...task, id: 3, status: 'proposed', priority: 80, description: 'Line 1\nLine 2 <i>x</i>' },
      { ...task, id: 4, status: 'rejected', title: 'Rejected task' },
      { ...task, id: 5, status: 'review', reviewStatus: 'needs_fix', reviewWorker: 'claude', reviewNotes: 'Fix <it>',
        pardevRun: 'run', pardevTask: 't5', worktreePath: '/srv/checkout' },
      ...done,
    ], lang: 'ja' }));

    const lanes = [...html.matchAll(/<section class="lane lane-([a-z]+)"[\s\S]*?<span class="count">(\d+)<\/span>/g)];
    expect(lanes.map(([, status, count]) => `${status}:${count}`)).toEqual([
      'proposed:1', 'ready:0', 'running:1', 'review:1', 'done:8', 'failed:0',
    ]);
    expect(html).toContain('&lt;b&gt;run&lt;/b&gt;');
    expect(html).toContain('p&lt;1&gt;');
    expect(html).toContain('実行 18分');
    expect(html).toContain('Line 1\nLine 2 &lt;i&gt;x&lt;/i&gt;');
    expect(html).toContain('<code>tabane-work task approve 3</code>');
    expect(html).toContain('<code>tabane-work task diff 5</code>');
    expect(html).toContain('要修正');
    expect(html).toContain('Fix &lt;it&gt;');
    expect(html).not.toContain('pardev diff');
    expect(html).not.toContain('Rejected task');
    expect(html).toContain('Done 5');
    expect(html).not.toContain('Done 6');
    expect(html).toContain('ほか 2件');
    expect(html).toContain('<p class="empty">なし</p>');
    expect(html).toMatch(/<details class="table-view">\s*<summary>/);
    expect(html).not.toMatch(/<script|<link|@import|url\(|https?:\/\/(?!www\.w3\.org)/);
  });

  it('uses the tabane design tokens for light and dark themes', () => {
    const html = renderWorkBoard(board());
    expect(html).toMatch(/:root \{[^}]*--bg:#f3f4f6;[^}]*--surface:#ffffff;/);
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\) \{ :root \{[^}]*--bg:#09090b;[^}]*color-scheme:dark;/);
    expect(html).toContain('--series-6:');
  });

  describe('language', () => {
    const cjk = /[\u3040-\u30ff\u4e00-\u9fff]/u;
    const task = {
      id: 1, projectId: 'demo', title: 'Title', description: 'Request body', kind: 'implement', category: 'docs',
      risk: 'low', priority: 80, status: 'proposed', preferredWorker: null, assignedWorker: null, orchestrator: null,
      pardevRun: null, pardevTask: null, branch: null, worktreePath: null, baseCommit: null, goalId: null, resultSummary: null,
      verificationSummary: null, reviewStatus: 'pending', reviewWorker: null, reviewNotes: null, reviewRounds: 0,
      reviewPardevRun: null, reviewPardevTask: null, createdBy: 'manual', createdAt: '2026-12-05T00:36:00.000Z',
      updatedAt: generatedAt.toISOString(), startedAt: null, finishedAt: null,
    } as const;
    const project = {
      id: 'demo', repoPath: '/srv/demo', defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: null,
      lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
      siteOnly: false, sourceManifest: null, lastScannedAt: null, focusedUntil: '2026-12-05T04:00:00.000Z', allocation: null,
      createdAt: generatedAt.toISOString(), updatedAt: generatedAt.toISOString(),
    } as const;
    const weekly: TabaneWindow = {
      source: 'claude', window: '7d', resetsAt: null, observedAt: generatedAt.toISOString(),
      level: 'ok', usedPercent: 24, elapsed: 0.5, projectedPercent: 48, unusedPercent: 52, stale: false,
    };
    const fiveHour: TabaneWindow = { ...weekly, source: 'agy', window: '5h', resetsAt: '2026-12-05T04:00:00.000Z' };
    const full = (lang?: 'en' | 'ja') => renderWorkBoard(board({
      budget: evaluateBudget({ windows: [{ ...weekly, accountLabel: 'work' }, { ...weekly, accountLabel: 'other' }, fiveHour], failures: [], warning: false }, generatedAt),
      projects: [project],
      tasks: [
        task,
        { ...task, id: 2, status: 'running', assignedWorker: 'codex', startedAt: '2026-12-05T02:00:00.000Z' },
        { ...task, id: 3, status: 'review', reviewStatus: 'needs_fix', reviewWorker: 'claude' },
      ],
      links: [{ label: 'Usage', href: './' }],
      ...(lang === undefined ? {} : { lang }),
    }));

    it('renders the board in English by default', () => {
      const html = full();
      expect(html).toContain('<html lang="en">');
      expect(html).toContain('Awaiting approval');
      expect(html).toContain('Tasks');
      expect(html.match(cjk)?.[0]).toBeUndefined();
    });

    it('renders the board in Japanese when configured', () => {
      const html = full('ja');
      expect(html).toContain('<html lang="ja">');
      expect(html).toContain('承認待ち');
      expect(html).toContain('フォーカス中');
    });
  });
  it('shows shared results with default settings and labels the local sections', () => {
    const environments = { local: 'east', displayName: 'Desk <1>', snapshots: [
      { env: 'west', results: { generatedAt: '2026-01-02T03:04:00Z', days: 7, projects: [] } },
    ] };
    const html = renderWorkBoard(board({ environments }));
    expect(html).toContain('id="res-env-all" checked');
    expect(html).toContain('<tr class="res-env-1"><td class="res-env">west ');
    expect(html).toContain('<td colspan="7" class="meta">No projects');
    for (const id of ['tasks', 'projects']) {
      expect(html.split(`id="${id}-heading"`)[1]?.split('</h2>')[0]).toContain('Desk &lt;1&gt; (east)');
    }
    expect(html).not.toContain('Desk <1>');
    expect(renderWorkBoard(board({ environments: { ...environments, snapshots: [] } }))).not.toContain('results-heading');
  });

  it('lists the projects of every environment in the results table, with a filter per environment', () => {
    const shared = (id: string, done: number) => ({ id, done, failed: 1, rejected: 0, waiting: { merge: 2, proposals: 0, attention: 3 } });
    const snapshot = (env: string, ids: string[], displayName?: string) => ({
      env, results: { generatedAt: '2026-01-02T03:04:00Z', days: 7, projects: ids.map((id, n) => shared(id, n + 4)), ...(displayName ? { displayName } : {}) },
    });
    const environments = { local: 'east', displayName: 'Home', snapshots: [snapshot('east', ['stale-local']), snapshot('west', ['demo', 'tool'], 'West <lab>')] };
    const html = renderWorkBoard(board({ boardMode: 'results', lang: 'ja', environments }));
    const results = html.slice(html.indexOf('id="results-heading"'), html.indexOf('</section>', html.indexOf('id="results-heading"')));
    expect(results).toContain('<label for="res-env-all">全環境</label>');
    expect(results).toContain('<label for="res-env-0">Home (east)</label>');
    expect(results).toContain('<label for="res-env-1">West &lt;lab&gt; (west)</label>');
    expect(results).toContain('#res-env-1:checked ~ .scroll-x tbody tr:not(.res-env-1){display:none}');
    expect(results).toContain('<th scope="col">環境</th><th scope="col">プロジェクト</th>');
    expect(results).toContain('<tr class="res-env-1"><td class="res-env">West &lt;lab&gt; (west) <span class="sub">2026-01-02 03:04 UTC に共有</span></td><th scope="row">tool</th><td>5</td><td>1</td><td>0</td><td>2</td><td>0</td><td>3</td></tr>');
    // The local environment is read from its own database, not from its shared summary.
    expect(results).not.toContain('stale-local');
    expect(results).not.toMatch(/<script|<lab>/);

    const alone = renderWorkBoard(board({ boardMode: 'results', environments: { local: 'east', snapshots: [snapshot('east', ['x'])] } }));
    expect(alone).not.toContain('res-env-all');
    expect(alone).toContain('Environment: east');
    expect(renderWorkBoard(board({ boardMode: 'results' }))).not.toContain('res-env-all');
  });
});
