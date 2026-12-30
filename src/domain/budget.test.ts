import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUDGET_POLICY,
  PACES,
  bindWorkerAccounts,
  budgetPolicyForPace,
  evaluateBudget,
  selectCrossReviewer,
  selectWorker,
  type TabaneStatusOutput,
  type TabaneWindow,
} from './budget.ts';

const NOW = new Date('2026-12-05T02:36:00.000Z');

function sampleStatus(overrides?: Partial<TabaneStatusOutput>): TabaneStatusOutput {
  return {
    windows: [
      {
        source: 'agy',
        window: '5h',
        resetsAt: '2026-12-05T05:35:15.000Z',
        observedAt: '2026-12-05T02:36:00.000Z',
        level: 'ok',
        usedPercent: 19.3,
        elapsed: 0.4,
        projectedPercent: 48,
        unusedPercent: 52,
        stale: false,
      },
      {
        source: 'agy',
        window: '7d',
        resetsAt: '2026-12-08T05:58:47.000Z',
        observedAt: '2026-12-05T02:36:00.000Z',
        level: 'ok',
        usedPercent: 18.2,
        elapsed: 0.55,
        projectedPercent: 33,
        unusedPercent: 67,
        stale: false,
      },
      {
        source: 'claude',
        window: '7d',
        resetsAt: '2026-12-09T17:00:00.000Z',
        observedAt: '2026-12-05T02:36:00.000Z',
        level: 'ok',
        usedPercent: 6,
        elapsed: 0.34,
        projectedPercent: 17.5,
        unusedPercent: 82.5,
        stale: false,
      },
      {
        source: 'codex',
        window: '7d',
        resetsAt: '2026-12-10T08:30:42.000Z',
        observedAt: '2026-12-05T02:28:00.000Z',
        level: 'ok',
        usedPercent: 9,
        elapsed: 0.25,
        projectedPercent: 36,
        unusedPercent: 64,
        stale: false,
      },
    ],
    failures: [],
    warning: false,
    ...overrides,
  };
}

function claudeWindow(overrides: Partial<TabaneWindow>): TabaneWindow {
  const weekly = sampleStatus().windows.find((window) => window.source === 'claude')!;
  return { ...weekly, ...overrides };
}

it('uses one agy model family at a time and honors an explicit model', () => {
  const gemini = claudeWindow({ source: 'agy', usedPercent: 10 });
  const other = { ...gemini, window: '3p-7d', usedPercent: 99 };
  const status = sampleStatus({ windows: [gemini, other] });
  expect(evaluateBudget(bindWorkerAccounts(status), NOW).workers.agy.usedPercent).toBe(10);
  expect(evaluateBudget(bindWorkerAccounts(status, {}, 'claude-test'), NOW).workers.agy.blocked).toBe(true);
  expect(evaluateBudget(bindWorkerAccounts(sampleStatus({ windows: [other] })), NOW).workers.agy.usedPercent).toBe(99);
});

it('holds an unbound multi-account worker and evaluates only the confirmed local account', () => {
  const status = sampleStatus({ windows: [
    claudeWindow({ accountLabel: 'primary', usedPercent: 99, accounts: 2 }),
    claudeWindow({ accountLabel: 'secondary', usedPercent: 0, accounts: 2 }),
  ] });
  const missingBinding = bindWorkerAccounts(status);
  expect(missingBinding.failures[0]).toContain('workerAccounts');
  expect(evaluateBudget(missingBinding, NOW).workers.claude.blocked).toBe(true);
  expect(evaluateBudget(bindWorkerAccounts(status, { claude: 'primary' }), NOW).workers.claude.blocked).toBe(true);
  expect(evaluateBudget(bindWorkerAccounts(status, { claude: 'secondary' }), NOW).workers.claude.blocked).toBe(false);
});

describe('evaluateBudget', () => {
  it.each<{ scenario: string; invalid: Partial<TabaneWindow> }>([
    { scenario: 'malformed', invalid: { observedAt: 'invalid' } },
    { scenario: 'an impossible calendar date', invalid: { resetsAt: '2027-02-29T02:36:00.000Z' } },
    { scenario: 'in the future', invalid: { observedAt: '2026-12-05T02:36:00.001Z' } },
    { scenario: 'older than six hours', invalid: { observedAt: '2026-12-04T20:35:59.999Z' } },
    { scenario: 'with a malformed reset time', invalid: { resetsAt: '2026-12-09' } },
    { scenario: 'marked stale', invalid: { stale: true } },
    { scenario: 'at stale level', invalid: { level: 'stale' } },
    { scenario: 'missing a usage percentage', invalid: { usedPercent: null } },
    { scenario: 'at reset level', invalid: { level: 'reset', usedPercent: 0 } },
    { scenario: 'at its reset time', invalid: { resetsAt: NOW.toISOString() } },
    { scenario: 'past its reset time', invalid: { resetsAt: '2026-12-05T02:35:59.999Z' } },
  ])('stops a worker whose only observation is $scenario', ({ invalid }) => {
    const budget = evaluateBudget(sampleStatus({ windows: [claudeWindow(invalid)] }), NOW);

    expect(budget.workers.claude).toMatchObject({
      available: false, blocked: true, usedPercent: null, slack: 0, recommendedConcurrency: 0,
      reason: 'no active rate-limit observation in tabane status',
    });
    expect(budget).toMatchObject({ mode: 'stop', totalSlack: 0, totalConcurrency: 0, rankedWorkers: [] });
    expect(selectWorker(budget, 'implement')).toBeNull();
  });

  it('uses only 5h headroom when the weekly observation is stale', () => {
    const windows = [claudeWindow({ stale: true }), claudeWindow({ window: '5h', usedPercent: 84 })];
    const budget = evaluateBudget(sampleStatus({ windows }), NOW);

    expect(budget.workers.claude).toMatchObject({
      available: true, blocked: false, usedPercent: null, fiveHourUsedPercent: 84, slack: 0.6,
    });
    expect(budget.mode).toBe('conserve');
  });

  it('retains account count without choosing an account when all its observations are invalid', () => {
    const windows = [
      claudeWindow({ window: '5h', account: 1, accounts: 2, usedPercent: null }),
      claudeWindow({ window: '5h', account: 2, accounts: 2, level: 'reset' }),
    ];

    expect(evaluateBudget(sampleStatus({ windows }), NOW).workers.claude).toMatchObject({
      available: false, blocked: true, accountCount: 2, activeAccountLabel: null,
      usedPercent: null, fiveHourUsedPercent: null,
    });
  });

  it('selects the active weekly account with most headroom and pairs its labelled 5h window', () => {
    const windows = [
      claudeWindow({ account: 1, accounts: 2, accountLabel: 'personal', usedPercent: 72 }),
      claudeWindow({ account: 2, accounts: 2, accountLabel: 'work', usedPercent: 24 }),
      claudeWindow({ window: '5h', account: 1, accounts: 2, accountLabel: 'work', usedPercent: 36 }),
      claudeWindow({ window: '5h', account: 2, accounts: 2, accountLabel: 'personal', usedPercent: 11 }),
    ];

    expect(evaluateBudget(sampleStatus({ windows }), NOW).workers.claude).toMatchObject({
      usedPercent: 24, fiveHourUsedPercent: 36, accountCount: 2, activeAccountLabel: 'work',
    });
  });

  it('prefers known active observations and reports the selected account number without labels', () => {
    const windows = [
      claudeWindow({ account: 1, accounts: 5, usedPercent: 1, stale: true }),
      claudeWindow({ account: 2, accounts: 5, usedPercent: 2, level: 'reset' }),
      claudeWindow({ account: 3, accounts: 5, usedPercent: null }),
      claudeWindow({ account: 4, accounts: 5, usedPercent: 3, level: 'stale' }),
      claudeWindow({ account: 5, accounts: 5, usedPercent: 24 }),
      claudeWindow({ window: '5h', account: 1, accounts: 2, usedPercent: 90 }),
      claudeWindow({ window: '5h', account: 2, accounts: 2, usedPercent: 15 }),
    ];

    expect(evaluateBudget(sampleStatus({ windows }), NOW).workers.claude).toMatchObject({
      blocked: false, usedPercent: 24, fiveHourUsedPercent: 15, accountCount: 5, activeAccountLabel: '#5/5',
    });
  });

  it('selects the best active 5h account when weekly observations are absent', () => {
    const windows = [
      claudeWindow({ window: '5h', usedPercent: 2, resetsAt: NOW.toISOString() }),
      claudeWindow({ window: '5h', usedPercent: 58 }),
      claudeWindow({ window: '5h', usedPercent: 18 }),
    ];
    const { claude, codex } = evaluateBudget(sampleStatus({ windows }), NOW).workers;

    expect(claude).toMatchObject({
      usedPercent: null, fiveHourUsedPercent: 18, accountCount: 3, activeAccountLabel: '#3/3',
    });
    expect(codex).toMatchObject({ accountCount: 0, activeAccountLabel: null });
  });

  it('should compute slack against the 95% burn curve and enter accelerate mode when usage is far behind target', () => {
    const budget = evaluateBudget(sampleStatus(), NOW, DEFAULT_BUDGET_POLICY);

    expect(budget.mode).toBe('accelerate');
    expect(budget.workers.claude.blocked).toBe(false);
    expect(budget.workers.codex.blocked).toBe(false);
    expect(budget.workers.agy.blocked).toBe(false);
    expect(budget.workers.claude.slack).toBeGreaterThan(25);
    expect(budget.workers.agy.slack).toBeGreaterThan(30);
    expect(budget.workers.claude.recommendedConcurrency).toBeGreaterThanOrEqual(2);
  });

  it('should hard-stop any CLI that reaches 95% weekly usage', () => {
    const status = sampleStatus({
      windows: [
        {
          source: 'claude',
          window: '7d',
          resetsAt: '2026-12-09T17:00:00.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'warning',
          usedPercent: 95,
          elapsed: 0.5,
          projectedPercent: 100,
          unusedPercent: 0,
          stale: false,
        },
        {
          source: 'codex',
          window: '7d',
          resetsAt: '2026-12-10T08:30:42.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'warning',
          usedPercent: 96,
          elapsed: 0.6,
          projectedPercent: 100,
          unusedPercent: 0,
          stale: false,
        },
        {
          source: 'agy',
          window: '7d',
          resetsAt: '2026-12-08T05:58:47.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'warning',
          usedPercent: 95.1,
          elapsed: 0.7,
          projectedPercent: 100,
          unusedPercent: 0,
          stale: false,
        },
      ],
    });

    const budget = evaluateBudget(status, NOW);

    expect(budget.mode).toBe('stop');
    expect(budget.workers.claude.blocked).toBe(true);
    expect(budget.workers.codex.blocked).toBe(true);
    expect(budget.workers.agy.blocked).toBe(true);
    expect(selectWorker(budget, 'implement')).toBeNull();
  });

  it('should block agy when its 5h window hits 90% even if 7d has room', () => {
    const status = sampleStatus({
      windows: [
        {
          source: 'agy',
          window: '5h',
          resetsAt: '2026-12-05T04:00:00.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'warning',
          usedPercent: 90,
          elapsed: 0.7,
          projectedPercent: 100,
          unusedPercent: 0,
          stale: false,
        },
        {
          source: 'agy',
          window: '7d',
          resetsAt: '2026-12-08T05:58:47.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'ok',
          usedPercent: 20,
          elapsed: 0.5,
          projectedPercent: 40,
          unusedPercent: 60,
          stale: false,
        },
      ],
    });

    const budget = evaluateBudget(status, NOW);

    expect(budget.workers.agy.blocked).toBe(true);
    expect(budget.workers.agy.reason).toContain('5h');
    expect(budget.workers.agy.recommendedConcurrency).toBe(0);
  });

  it('should raise target to 95% during the final 24 hours before weekly reset', () => {
    const status = sampleStatus({
      windows: [
        {
          source: 'codex',
          window: '7d',
          resetsAt: '2026-12-05T14:36:00.000Z', // 12h left
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'ok',
          usedPercent: 75,
          elapsed: 0.92,
          projectedPercent: 81,
          unusedPercent: 19,
          stale: false,
        },
      ],
    });

    const budget = evaluateBudget(status, NOW);

    expect(budget.workers.codex.targetPercent).toBe(95);
    expect(budget.workers.codex.slack).toBe(20);
  });

  it('should boost agy priority when 5h window is nearing reset with unused quota', () => {
    const status = sampleStatus({
      windows: [
        {
          source: 'agy',
          window: '5h',
          resetsAt: '2026-12-05T03:10:00.000Z', // 34 min left
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'ok',
          usedPercent: 30,
          elapsed: 0.89,
          projectedPercent: 34,
          unusedPercent: 66,
          stale: false,
        },
        {
          source: 'agy',
          window: '7d',
          resetsAt: '2026-12-08T05:58:47.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'ok',
          usedPercent: 45,
          elapsed: 0.5,
          projectedPercent: 90,
          unusedPercent: 10,
          stale: false,
        },
        {
          source: 'claude',
          window: '7d',
          resetsAt: '2026-12-09T17:00:00.000Z',
          observedAt: '2026-12-05T02:36:00.000Z',
          level: 'ok',
          usedPercent: 40,
          elapsed: 0.5,
          projectedPercent: 80,
          unusedPercent: 20,
          stale: false,
        },
      ],
    });

    const budget = evaluateBudget(status, NOW);

    expect(budget.workers.agy.fiveHourUrgency).toBe(true);
    expect(selectWorker(budget, 'research', 'agy')?.worker).toBe('agy');
    expect(selectWorker(budget, 'research')?.worker).not.toBe('agy');
  });

  it('should prefer Codex for implementation when other CLIs have more slack', () => {
    const budget = evaluateBudget(sampleStatus(), NOW);
    const { agy, claude, codex } = budget.workers;

    expect(codex.slack).toBeGreaterThan(0);
    expect(codex.slack).toBeLessThan(claude.slack);
    expect(codex.slack).toBeLessThan(agy.slack);
    expect(selectWorker(budget, 'implement')?.worker).toBe('codex');
  });

  it.each([
    { scenario: 'is blocked', usedPercent: 95, elapsed: 0.95, blocked: true, slack: 0, worker: 'claude' },
    { scenario: 'is near its weekly cap', usedPercent: 90, elapsed: 0.95, blocked: false, slack: 5, worker: 'claude' },
    { scenario: 'has no slack', usedPercent: 40, elapsed: 0.25, blocked: false, slack: 0, worker: 'claude' },
  ])('selects $worker for implementation when Codex $scenario', ({ usedPercent, elapsed, blocked, slack, worker }) => {
    const status = sampleStatus();
    const windows = status.windows
      .filter((window) => window.source !== 'agy')
      .map((window) => window.source === 'codex' ? { ...window, usedPercent, elapsed } : window);
    const budget = evaluateBudget({ ...status, windows }, NOW);

    expect(budget.workers.codex).toMatchObject({ blocked, slack });
    expect(selectWorker(budget, 'implement')?.worker ?? null).toBe(worker);
  });

  describe('implement excludes agy', () => {
    const urgentAgyStatus = (codexUsedPercent: number, claudeUsedPercent: number): TabaneStatusOutput => {
      const status = sampleStatus();
      const windows = status.windows.map((window) => {
        if (window.source === 'agy' && window.window === '5h') {
          return { ...window, resetsAt: '2026-12-05T03:10:00.000Z', usedPercent: 30, elapsed: 0.89 };
        }
        if (window.source === 'codex') return { ...window, usedPercent: codexUsedPercent, elapsed: 0.95 };
        if (window.source === 'claude') return { ...window, usedPercent: claudeUsedPercent, elapsed: 0.95 };
        return window;
      });
      return { ...status, windows };
    };

    it('chooses Codex even when the preferred agy worker has an urgent window', () => {
      const budget = evaluateBudget(urgentAgyStatus(40, 40), NOW);

      expect(budget.workers.agy.fiveHourUrgency).toBe(true);
      expect(selectWorker(budget, 'implement', 'agy')?.worker).toBe('codex');
    });

    it('should return null for implementation when only agy is available', () => {
      const budget = evaluateBudget(urgentAgyStatus(95, 95), NOW);

      expect(budget.workers.agy.blocked).toBe(false);
      expect(selectWorker(budget, 'implement', 'agy')).toBeNull();
    });

    it.each(['research', 'verify', 'audit', 'review', 'propose'] as const)(
      'should route %s to agy only when the task names it',
      (kind) => {
        const budget = evaluateBudget(urgentAgyStatus(95, 95), NOW);

        expect(selectWorker(budget, kind)).toBeNull();
        expect(selectWorker(budget, kind, 'codex')).toBeNull();
        expect(selectWorker(budget, kind, 'agy')?.worker).toBe('agy');
      },
    );
  });
});

it('should choose a cross-reviewer outside the author and unavailable workers', () => {
  const budget = evaluateBudget(sampleStatus(), NOW);
  const reviewerOf = (author: 'claude' | 'codex' | 'agy') => selectCrossReviewer(budget, author)?.worker;
  expect(['claude', 'codex']).toContain(reviewerOf('agy'));
  expect(reviewerOf('claude')).toBe('codex');
  expect(reviewerOf('codex')).toBe('claude');
  expect(selectWorker(budget, 'review', 'claude', new Set(['claude', 'codex']))).toBeNull();
  expect(selectWorker(budget, 'review', 'agy', new Set(['claude', 'codex']))?.worker).toBe('agy');
  expect(selectWorker(budget, 'review', null, new Set(['claude', 'codex', 'agy']))).toBeNull();
});

describe('low weekly usage concurrency floor', () => {
  const FLOOR_NOTE = 'weekly usage under half of the hard stop keeps concurrency at 2';
  const capped = budgetPolicyForPace('normal', 85);
  const evaluate = (windows: TabaneWindow[], policy = capped) =>
    evaluateBudget(sampleStatus({ windows }), NOW, policy).workers;

  it('runs two tasks early in the period when usage is far below the cap', () => {
    const { claude } = evaluate([claudeWindow({ usedPercent: 3, elapsed: 0.02 })]);

    expect(claude).toMatchObject({ blocked: false, targetPercent: 9.9, slack: 6.9, recommendedConcurrency: 2 });
    expect(claude.reason).toBe(`slack 6.9% toward 9.9% target; ${FLOOR_NOTE}`);
  });

  it('applies the floor with no slack', () => {
    const { claude } = evaluate([claudeWindow({ usedPercent: 20, elapsed: 0.02 })]);

    expect(claude).toMatchObject({ blocked: false, slack: 0, recommendedConcurrency: 2 });
    expect(claude.reason).toContain(FLOOR_NOTE);
  });

  it.each([
    { scenario: 'usage is at least half of the global cap', usedPercent: 45, elapsed: 0.5, slack: 10.5, expected: 1 },
    { scenario: 'usage is exactly half of the global cap', usedPercent: 42.5, elapsed: 0.02, slack: 0, expected: 0 },
    { scenario: 'slack already allows more', usedPercent: 3, elapsed: 0.5, slack: 52.5, expected: 3 },
  ])('keeps the paced concurrency when $scenario', ({ usedPercent, elapsed, slack, expected }) => {
    const { claude } = evaluate([claudeWindow({ usedPercent, elapsed })]);

    expect(claude).toMatchObject({ blocked: false, slack, recommendedConcurrency: expected });
    expect(claude.reason).not.toContain(FLOOR_NOTE);
  });

  it('measures the floor against the cap of the worker', () => {
    const windows = [
      claudeWindow({ source: 'agy', usedPercent: 30, elapsed: 0.4 }),
      claudeWindow({ source: 'codex', usedPercent: 30, elapsed: 0.4 }),
    ];
    const { agy, codex } = evaluate(windows, budgetPolicyForPace('normal', 85, { agy: 50 }));

    expect(agy).toMatchObject({ blocked: false, slack: 16, recommendedConcurrency: 1 });
    expect(agy.reason).not.toContain(FLOOR_NOTE);
    expect(codex).toMatchObject({ blocked: false, slack: 16, recommendedConcurrency: 2 });
    expect(codex.reason).toContain(FLOOR_NOTE);
  });

  it('keeps the paced concurrency when weekly usage is unknown', () => {
    const { claude } = evaluate([claudeWindow({ window: '5h', usedPercent: 84 })]);

    expect(claude).toMatchObject({ blocked: false, usedPercent: null, slack: 0.6, recommendedConcurrency: 1 });
    expect(claude.reason).toBe('slack 0.6% from 5h window');
  });

  it('gives a stopped worker no slots', () => {
    const windows = [claudeWindow({ usedPercent: 3, elapsed: 0.02 }), claudeWindow({ window: '5h', usedPercent: 90 })];

    expect(evaluate(windows).claude).toMatchObject({ blocked: true, recommendedConcurrency: 0 });
  });

  it('stays within maxConcurrencyPerWorker', () => {
    const { claude } = evaluate(
      [claudeWindow({ usedPercent: 3, elapsed: 0.02 })], { ...capped, maxConcurrencyPerWorker: 1 },
    );

    expect(claude).toMatchObject({ blocked: false, recommendedConcurrency: 1 });
    expect(claude.reason).not.toContain(FLOOR_NOTE);
  });

  it.each([
    { scenario: 'below the floor threshold', usedPercent: 3, elapsed: 0.02, slack: 6.9 },
    { scenario: 'above the floor threshold', usedPercent: 45, elapsed: 0.5, slack: 10.5 },
  ])('recommends no slots with small slack $scenario when maxConcurrencyPerWorker is 0', ({ usedPercent, elapsed, slack }) => {
    const { claude } = evaluate([claudeWindow({ usedPercent, elapsed })], { ...capped, maxConcurrencyPerWorker: 0 });

    expect(claude).toMatchObject({ blocked: false, slack, recommendedConcurrency: 0 });
    expect(claude.reason).not.toContain(FLOOR_NOTE);
  });
});

describe('budgetPolicyForPace', () => {
  it('keeps the default policy for normal and conserve', () => {
    expect(PACES).toEqual(['normal', 'turbo', 'conserve']);
    expect(budgetPolicyForPace('normal')).toBe(DEFAULT_BUDGET_POLICY);
    expect(budgetPolicyForPace('conserve')).toBe(DEFAULT_BUDGET_POLICY);
  });

  it('caps the weekly target and hard stop at 90% for turbo and leaves the rest unchanged', () => {
    expect(budgetPolicyForPace('turbo')).toEqual({
      ...DEFAULT_BUDGET_POLICY, weeklyTargetPercent: 90, weeklyHardStop: 90,
    });
  });

  it.each([
    ['normal', 50, 50], ['conserve', 10, 10], ['turbo', 50, 50], ['turbo', 95, 90],
  ] as const)('applies a %s pace with a %i percent config cap as %i percent', (pace, cap, expected) => {
    expect(budgetPolicyForPace(pace, cap)).toEqual({
      ...budgetPolicyForPace(pace), weeklyHardStop: expected,
    });
  });

  it('uses worker caps before the global cap and preserves the pace target and ceiling', () => {
    const windows = ['claude', 'codex', 'agy'].map((source) => claudeWindow({
      source, usedPercent: source === 'agy' ? 90 : 50, resetsAt: '2026-12-05T20:00:00.000Z',
    }));
    const status = sampleStatus({ windows });
    const global = evaluateBudget(status, NOW, budgetPolicyForPace('turbo', 50)).workers;
    expect(global.claude).toMatchObject({ blocked: true, targetPercent: 90 });

    const policy = budgetPolicyForPace('turbo', 50, { claude: 85, agy: 95 });
    const workers = evaluateBudget(status, NOW, policy).workers;
    expect(workers.claude).toMatchObject({ blocked: false, targetPercent: 90, slack: 40 });
    expect(workers.codex).toEqual(global.codex);
    expect(workers.agy).toMatchObject({ blocked: true, reason: 'weekly usage 90% reached hard stop (90%)' });
  });

  it('falls back to the pace for unlisted workers without a global cap', () => {
    const policy = budgetPolicyForPace('normal', null, { agy: 10 });
    const status = sampleStatus();
    const workers = evaluateBudget(status, NOW, policy).workers;
    expect(workers.agy.reason).toBe('weekly usage 18.2% reached hard stop (10%)');
    expect(workers.codex).toEqual(evaluateBudget(status, NOW).workers.codex);
  });

  it('stops a worker at 90% weekly usage only under turbo', () => {
    // Within the final day the target equals weeklyTargetPercent.
    const status = sampleStatus({ windows: [claudeWindow({ usedPercent: 92, resetsAt: '2026-12-05T20:00:00.000Z' })] });
    const normal = evaluateBudget(status, NOW, budgetPolicyForPace('normal')).workers.claude;
    const turbo = evaluateBudget(status, NOW, budgetPolicyForPace('turbo')).workers.claude;

    expect(normal).toMatchObject({ blocked: false, targetPercent: 95, slack: 3 });
    expect(turbo).toMatchObject({ blocked: true, targetPercent: 90, reason: 'weekly usage 92% reached hard stop (90%)' });
  });
});
