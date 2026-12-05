import { z } from 'zod';

export const WORKER_NAMES = ['claude', 'codex', 'agy'] as const;
export type WorkerName = (typeof WORKER_NAMES)[number];

export const TASK_KINDS = ['implement', 'research', 'verify', 'audit', 'design', 'review', 'propose'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const tabaneWindowSchema = z.object({
  source: z.string(),
  window: z.string(),
  resetsAt: z.string().nullable(),
  observedAt: z.string(),
  level: z.enum(['ok', 'warning', 'reset', 'stale']),
  usedPercent: z.number().nullable(),
  elapsed: z.number().nullable(),
  projectedPercent: z.number().nullable(),
  unusedPercent: z.number().nullable(),
  stale: z.boolean(),
});

export const tabaneStatusSchema = z.object({
  windows: z.array(tabaneWindowSchema),
  failures: z.array(z.string()),
  warning: z.boolean(),
});

export type TabaneWindow = z.infer<typeof tabaneWindowSchema>;
export type TabaneStatusOutput = z.infer<typeof tabaneStatusSchema>;

export interface BudgetPolicy {
  readonly weeklyTargetPercent: number;
  readonly weeklyHardStop: number;
  readonly fiveHourTargetPercent: number;
  readonly fiveHourHardStop: number;
  readonly baseBufferPercent: number;
  readonly finalDayHours: number;
  readonly fiveHourUrgencyMinutes: number;
  readonly maxConcurrencyPerWorker: number;
}

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  weeklyTargetPercent: 95,
  weeklyHardStop: 95,
  fiveHourTargetPercent: 85,
  fiveHourHardStop: 90,
  baseBufferPercent: 8,
  finalDayHours: 24,
  fiveHourUrgencyMinutes: 60,
  maxConcurrencyPerWorker: 3,
};

export interface WorkerBudget {
  readonly worker: WorkerName;
  readonly available: boolean;
  readonly blocked: boolean;
  readonly reason: string;
  readonly usedPercent: number | null;
  readonly targetPercent: number;
  readonly slack: number;
  readonly elapsed: number | null;
  readonly hoursUntilReset: number | null;
  readonly fiveHourUsedPercent: number | null;
  readonly fiveHourMinutesLeft: number | null;
  readonly fiveHourUrgency: boolean;
  readonly recommendedConcurrency: number;
}

export type PacingMode = 'accelerate' | 'steady' | 'conserve' | 'stop';

export interface BudgetSummary {
  readonly evaluatedAt: string;
  readonly mode: PacingMode;
  readonly totalSlack: number;
  readonly totalConcurrency: number;
  readonly workers: Readonly<Record<WorkerName, WorkerBudget>>;
  readonly rankedWorkers: readonly WorkerName[];
  readonly failures: readonly string[];
}

const ROLE_AFFINITY: Readonly<Record<TaskKind, Readonly<Record<WorkerName, number>>>> = {
  implement: { codex: 1.0, claude: 0.8, agy: 0.65 },
  research: { agy: 1.0, claude: 0.8, codex: 0.6 },
  verify: { agy: 1.0, codex: 0.85, claude: 0.75 },
  audit: { agy: 1.0, claude: 0.85, codex: 0.7 },
  design: { claude: 1.0, agy: 0.8, codex: 0.7 },
  review: { claude: 1.0, agy: 0.9, codex: 0.75 },
  propose: { claude: 0.95, agy: 0.95, codex: 0.75 },
};

const NEAR_CAP_USED_PERCENT = 90;
const ROLE_AFFINITY_WEIGHT = 25;
// Keep the implementation role fit ahead of differences in slack for Codex with quota to spare.
const CODEX_IMPLEMENT_AFFINITY_WEIGHT = 125;
// agy is a research/verification/review role, so implementation goes only to Codex or Claude.
const IMPLEMENT_EXCLUDED_WORKERS: ReadonlySet<WorkerName> = new Set<WorkerName>(['agy']);

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function hoursUntil(resetsAt: string | null, now: Date): number | null {
  if (resetsAt === null) return null;
  const ms = Date.parse(resetsAt) - now.getTime();
  return Number.isFinite(ms) ? Math.max(0, ms / 3_600_000) : null;
}

function computeWeeklyTarget(
  elapsed: number | null,
  hoursLeft: number | null,
  policy: BudgetPolicy,
): number {
  if (hoursLeft !== null && hoursLeft <= policy.finalDayHours) {
    return policy.weeklyTargetPercent;
  }
  const safeElapsed = elapsed === null ? 0.5 : Math.max(0, Math.min(1, elapsed));
  const raw = policy.weeklyTargetPercent * safeElapsed + policy.baseBufferPercent;
  return round1(Math.min(policy.weeklyTargetPercent, Math.max(policy.baseBufferPercent, raw)));
}

function computeConcurrency(slack: number, urgent: boolean, policy: BudgetPolicy): number {
  if (slack <= 0 && !urgent) return 0;
  const effective = slack + (urgent ? 20 : 0);
  if (effective >= 40) return Math.min(3, policy.maxConcurrencyPerWorker);
  if (effective >= 18) return Math.min(2, policy.maxConcurrencyPerWorker);
  return 1;
}

function evaluateWorker(
  worker: WorkerName,
  windows: readonly TabaneWindow[],
  now: Date,
  policy: BudgetPolicy,
): WorkerBudget {
  const weekly = windows.find((w) => w.source === worker && w.window === '7d');
  const fiveHour = windows.find((w) => w.source === worker && w.window === '5h');

  if (!weekly && !fiveHour) {
    return {
      worker,
      available: false,
      blocked: true,
      reason: 'no rate-limit observation in tabane status',
      usedPercent: null,
      targetPercent: policy.weeklyTargetPercent,
      slack: 0,
      elapsed: null,
      hoursUntilReset: null,
      fiveHourUsedPercent: null,
      fiveHourMinutesLeft: null,
      fiveHourUrgency: false,
      recommendedConcurrency: 0,
    };
  }

  const used = weekly?.usedPercent ?? 0;
  const hoursLeft = hoursUntil(weekly?.resetsAt ?? null, now);
  const target = computeWeeklyTarget(weekly?.elapsed ?? null, hoursLeft, policy);

  const fiveHourUsed = fiveHour?.usedPercent ?? null;
  const fiveHourHoursLeft = hoursUntil(fiveHour?.resetsAt ?? null, now);
  const fiveHourMinutesLeft = fiveHourHoursLeft === null ? null : Math.round(fiveHourHoursLeft * 60);

  if (used >= policy.weeklyHardStop) {
    return {
      worker,
      available: true,
      blocked: true,
      reason: `weekly usage ${used}% reached hard stop (${policy.weeklyHardStop}%)`,
      usedPercent: used,
      targetPercent: target,
      slack: 0,
      elapsed: weekly?.elapsed ?? null,
      hoursUntilReset: hoursLeft === null ? null : round1(hoursLeft),
      fiveHourUsedPercent: fiveHourUsed,
      fiveHourMinutesLeft,
      fiveHourUrgency: false,
      recommendedConcurrency: 0,
    };
  }

  if (fiveHourUsed !== null && fiveHourUsed >= policy.fiveHourHardStop) {
    return {
      worker,
      available: true,
      blocked: true,
      reason: `5h usage ${fiveHourUsed}% reached hard stop (${policy.fiveHourHardStop}%)`,
      usedPercent: used,
      targetPercent: target,
      slack: 0,
      elapsed: weekly?.elapsed ?? null,
      hoursUntilReset: hoursLeft === null ? null : round1(hoursLeft),
      fiveHourUsedPercent: fiveHourUsed,
      fiveHourMinutesLeft,
      fiveHourUrgency: false,
      recommendedConcurrency: 0,
    };
  }

  const weeklySlack = Math.max(0, round1(target - used));
  const fiveHourRoom =
    fiveHourUsed === null ? null : Math.max(0, round1(policy.fiveHourTargetPercent - fiveHourUsed));
  const fiveHourUrgency =
    fiveHourMinutesLeft !== null &&
    fiveHourMinutesLeft <= policy.fiveHourUrgencyMinutes &&
    (fiveHourRoom ?? 0) >= 15;
  const effectiveSlack = fiveHourRoom === null ? weeklySlack : Math.max(weeklySlack, round1(fiveHourRoom * 0.6));
  const concurrency = computeConcurrency(effectiveSlack, fiveHourUrgency, policy);

  return {
    worker,
    available: true,
    blocked: false,
    reason: fiveHourUrgency
      ? `5h window resets in ${fiveHourMinutesLeft}m with ${fiveHourRoom}% room`
      : `slack ${effectiveSlack}% toward ${target}% target`,
    usedPercent: used,
    targetPercent: target,
    slack: effectiveSlack,
    elapsed: weekly?.elapsed ?? null,
    hoursUntilReset: hoursLeft === null ? null : round1(hoursLeft),
    fiveHourUsedPercent: fiveHourUsed,
    fiveHourMinutesLeft,
    fiveHourUrgency,
    recommendedConcurrency: concurrency,
  };
}

function classifyMode(workers: readonly WorkerBudget[]): PacingMode {
  const active = workers.filter((w) => !w.blocked);
  if (active.length === 0) return 'stop';
  const maxSlack = Math.max(...active.map((w) => w.slack));
  const anyUrgent = active.some((w) => w.fiveHourUrgency);
  if (maxSlack >= 25 || anyUrgent) return 'accelerate';
  if (maxSlack >= 8) return 'steady';
  return 'conserve';
}

export function evaluateBudget(
  status: TabaneStatusOutput,
  now: Date = new Date(),
  policy: BudgetPolicy = DEFAULT_BUDGET_POLICY,
): BudgetSummary {
  const entries = WORKER_NAMES.map((name) => [name, evaluateWorker(name, status.windows, now, policy)] as const);
  const workers = Object.fromEntries(entries) as Record<WorkerName, WorkerBudget>;
  const list = WORKER_NAMES.map((name) => workers[name]);

  const rankedWorkers = list
    .filter((w) => !w.blocked)
    .toSorted((a, b) => {
      const scoreA = a.slack + (a.fiveHourUrgency ? 30 : 0);
      const scoreB = b.slack + (b.fiveHourUrgency ? 30 : 0);
      return scoreB - scoreA || a.worker.localeCompare(b.worker);
    })
    .map((w) => w.worker);

  const totalSlack = round1(list.reduce((sum, w) => sum + w.slack, 0));
  const totalConcurrency = list.reduce((sum, w) => sum + w.recommendedConcurrency, 0);

  return {
    evaluatedAt: now.toISOString(),
    mode: classifyMode(list),
    totalSlack,
    totalConcurrency,
    workers,
    rankedWorkers,
    failures: status.failures,
  };
}

export interface WorkerSelection {
  readonly worker: WorkerName;
  readonly score: number;
  readonly reason: string;
}

export function selectWorker(
  budget: BudgetSummary,
  kind: TaskKind,
  preferred?: WorkerName | null,
  excludeWorkers?: ReadonlySet<WorkerName>,
): WorkerSelection | null {
  const candidates = WORKER_NAMES.map((name) => budget.workers[name]).filter(
    (w) => !excludeWorkers?.has(w.worker) && !(kind === 'implement' && IMPLEMENT_EXCLUDED_WORKERS.has(w.worker)) &&
      !w.blocked && (w.slack > 0 || w.fiveHourUrgency || (w.usedPercent ?? 100) < NEAR_CAP_USED_PERCENT),
  );
  if (candidates.length === 0) return null;

  const scored = candidates
    .map((candidate) => {
      const affinity = ROLE_AFFINITY[kind][candidate.worker];
      const usedPercent = candidate.usedPercent ?? 100;
      const prioritizeCodex = kind === 'implement' && candidate.worker === 'codex' &&
        candidate.slack > 0 && usedPercent < NEAR_CAP_USED_PERCENT;
      const affinityWeight = prioritizeCodex ? CODEX_IMPLEMENT_AFFINITY_WEIGHT : ROLE_AFFINITY_WEIGHT;
      const preferredBoost = preferred === candidate.worker ? 12 : 0;
      const urgencyBoost = candidate.fiveHourUrgency ? 28 : 0;
      const slackFactor = candidate.slack * 0.9 + (100 - usedPercent) * 0.2;
      const score = round1(affinity * affinityWeight + slackFactor + preferredBoost + urgencyBoost);
      return {
        worker: candidate.worker,
        score,
        reason: `${candidate.reason} (affinity ${affinity}, score ${score})`,
      };
    })
    .toSorted((a, b) => b.score - a.score || a.worker.localeCompare(b.worker));

  return scored[0] ?? null;
}

export function selectCrossReviewer(budget: BudgetSummary, authorWorker: WorkerName): WorkerSelection | null {
  return selectWorker(budget, 'review', null, new Set([authorWorker]));
}
