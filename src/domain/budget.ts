import { z } from 'zod';

export const WORKER_NAMES = ['claude', 'codex', 'agy'] as const;
export type WorkerName = (typeof WORKER_NAMES)[number];
export type WorkerCaps = Readonly<Partial<Record<WorkerName, number>>>;

export const TASK_KINDS = ['implement', 'research', 'verify', 'audit', 'design', 'review', 'propose'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export function isReadOnlyTaskKind(kind: TaskKind): boolean {
  return kind === 'research' || kind === 'audit' || kind === 'review' || kind === 'propose';
}

export const WRITING_TASK_KINDS = TASK_KINDS.filter((kind) => !isReadOnlyTaskKind(kind));

export const tabaneWindowSchema = z.object({
  source: z.string(),
  window: z.string(),
  resetsAt: z.string().nullable(),
  observedAt: z.string(),
  observingEnv: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).optional().catch(undefined),
  level: z.enum(['ok', 'warning', 'reset', 'stale']),
  usedPercent: z.number().min(0).max(100).nullable(),
  elapsed: z.number().nullable(),
  projectedPercent: z.number().nullable(),
  unusedPercent: z.number().nullable(),
  stale: z.boolean(),
  account: z.number().int().positive().optional(),
  accounts: z.number().int().positive().optional(),
  accountLabel: z.string().min(1).max(32).optional(),
});

export const tabaneStatusSchema = z.object({
  ledgerState: z.enum(['ok', 'empty', 'partial', 'unavailable']).optional(),
  cachedSources: z.array(z.string()).optional(),
  windows: z.array(tabaneWindowSchema),
  failures: z.array(z.string()),
  warning: z.boolean(),
});

export type TabaneWindow = z.infer<typeof tabaneWindowSchema>;
export type TabaneStatusOutput = z.infer<typeof tabaneStatusSchema>;

export interface BudgetPolicy {
  readonly weeklyTargetPercent: number;
  readonly weeklyHardStop: number;
  readonly weeklyHardStopByWorker?: WorkerCaps;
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

/**
 * External pace setting for automatic dispatch.
 * - normal: the default policy.
 * - turbo: the default pacing, but weekly usage is capped at 90% to leave 10% of each weekly quota.
 * - conserve: the default policy; dispatch starts no new tasks or automatic scans.
 */
export const PACES = ['normal', 'turbo', 'conserve'] as const;
export type Pace = (typeof PACES)[number];

export const TURBO_BUDGET_POLICY: BudgetPolicy = {
  ...DEFAULT_BUDGET_POLICY,
  weeklyTargetPercent: 90,
  weeklyHardStop: 90,
};

export function budgetPolicyForPace(
  pace: Pace,
  weeklyUsageCapPercent: number | null = null,
  weeklyUsageCapPercentByWorker: WorkerCaps | null = null,
): BudgetPolicy {
  const policy = pace === 'turbo' ? TURBO_BUDGET_POLICY : DEFAULT_BUDGET_POLICY;
  // Caps only stop new work; the pacing target stays the same.
  const fallback = weeklyUsageCapPercent === null ? policy : {
    ...policy, weeklyHardStop: Math.min(policy.weeklyHardStop, weeklyUsageCapPercent),
  };
  if (weeklyUsageCapPercentByWorker === null) return fallback;

  const weeklyHardStopByWorker: Partial<Record<WorkerName, number>> = {};
  for (const worker of WORKER_NAMES) {
    const cap = weeklyUsageCapPercentByWorker[worker];
    if (cap !== undefined) weeklyHardStopByWorker[worker] = Math.min(policy.weeklyHardStop, cap);
  }
  return { ...fallback, weeklyHardStopByWorker };
}

export interface WorkerBudget {
  readonly worker: WorkerName;
  readonly available: boolean;
  readonly blocked: boolean;
  readonly reason: string;
  readonly accountCount: number;
  readonly activeAccountLabel: string | null;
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
const CODEX_IMPLEMENT_AFFINITY_WEIGHT = 125;
// agy has little capacity, so it never implements. Claude implements inside its Bash sandbox,
// and the Codex affinity weight keeps it behind Codex unless Codex has no room.
const IMPLEMENT_EXCLUDED_WORKERS: ReadonlySet<WorkerName> = new Set<WorkerName>(['agy']);

// agy is reserved for Japanese-language checks. No task kind marks those, so agy is never picked
// automatically (reviews, scans, research); it runs only when a task names it as its worker.
const EXPLICIT_ONLY_WORKERS: ReadonlySet<WorkerName> = new Set<WorkerName>(['agy']);

export function isWorkerEligibleForKind(worker: WorkerName, kind: TaskKind): boolean {
  return kind !== 'implement' || !IMPLEMENT_EXCLUDED_WORKERS.has(worker);
}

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
  return Math.min(1, policy.maxConcurrencyPerWorker);
}

const LOW_USAGE_CONCURRENCY_FLOOR = 2;

/**
 * Early in a period the paced target is low, so slack alone would run one task at a time.
 * A worker whose known weekly usage is under half of its hard stop gets at least two slots.
 */
function lowUsageConcurrencyFloor(worker: WorkerName, usedPercent: number | null, policy: BudgetPolicy): number {
  const hardStop = policy.weeklyHardStopByWorker?.[worker] ?? policy.weeklyHardStop;
  if (usedPercent === null || usedPercent >= hardStop / 2) return 0;
  return Math.min(LOW_USAGE_CONCURRENCY_FLOOR, policy.maxConcurrencyPerWorker);
}

const QUOTA_FRESHNESS_MS = 6 * 60 * 60 * 1_000;
const quotaTimestampSchema = z.iso.datetime({ offset: true });

function parseQuotaTimestamp(value: string): number {
  return quotaTimestampSchema.safeParse(value).success ? Date.parse(value) : Number.NaN;
}

export function hasFreshQuotaTimestamps(window: TabaneWindow, now: number): boolean {
  const age = now - parseQuotaTimestamp(window.observedAt);
  return age >= 0 && age <= QUOTA_FRESHNESS_MS &&
    (window.resetsAt === null || Number.isFinite(parseQuotaTimestamp(window.resetsAt)));
}

export function isActiveQuotaWindow(window: TabaneWindow, now: number): window is TabaneWindow & { usedPercent: number } {
  return hasFreshQuotaTimestamps(window, now) && window.usedPercent !== null && !window.stale && window.level !== 'stale' && window.level !== 'reset' &&
    (window.resetsAt === null || Date.parse(window.resetsAt) > now);
}

function agyFamily(readings: TabaneWindow[], model?: string): TabaneWindow[] {
  const thirdParty = readings.filter((entry) => entry.window === '3p-5h' || entry.window === '3p-7d');
  const gemini = readings.filter((entry) => !entry.window.startsWith('3p-'));
  if (model && /claude|gpt/i.test(model)) return thirdParty;
  if (model || gemini.some((entry) => entry.window === '5h' || entry.window === '7d')) return gemini;
  return thirdParty.length ? thirdParty : gemini;
}

/** Restricts scheduling to an account the locally signed-in worker is known to use. */
export function bindWorkerAccounts(
  status: TabaneStatusOutput,
  accounts: Readonly<Partial<Record<WorkerName, string>>> = {},
  agyModel?: string,
): TabaneStatusOutput {
  const failures = [...status.failures];
  const windows = WORKER_NAMES.flatMap((worker) => {
    const readings = status.windows.filter((window) => window.source === worker);
    const name = accounts[worker];
    if (name !== undefined) {
      const matching = readings.filter(({ accountLabel }) => accountLabel === name);
      if (matching.length === 0) failures.push(`${worker}: no observations for the configured worker account`);
      return worker === 'agy' ? agyFamily(matching, agyModel) : matching;
    }
    if (countAccounts(readings) > 1 || readings.some(({ accounts }) => (accounts ?? 1) > 1)) {
      failures.push(`${worker}: set workerAccounts before dispatching with multiple accounts`);
      return [];
    }
    return worker === 'agy' ? agyFamily(readings, agyModel) : readings;
  });
  return { ...status, windows, failures };
}

function countAccounts(windows: readonly TabaneWindow[]): number {
  const labels = new Set(windows.flatMap((window) => window.accountLabel ?? []));
  const count = (name: string) => new Set(
    windows.filter((window) => window.window === name).map((window) => window.accountLabel ?? window.account ?? window),
  ).size;
  return Math.max(labels.size, count('7d'), count('5h'), count('3p-7d'), count('3p-5h'));
}

function bestWindow(windows: readonly TabaneWindow[], now: Date): TabaneWindow | undefined {
  return windows.filter((w) => isActiveQuotaWindow(w, now.getTime()))
    .toSorted((a, b) => a.usedPercent - b.usedPercent)[0];
}

function selectAccountWindows(windows: readonly TabaneWindow[], now: Date) {
  const weeklyWindows = windows.filter((w) => w.window === '7d' || (w.source === 'agy' && w.window === '3p-7d'));
  const shortWindows = windows.filter((w) => w.window === '5h' || (w.source === 'agy' && w.window === '3p-5h'));
  const weekly = bestWindow(weeklyWindows, now);
  // tabane numbers accounts independently in each window. Labels can identify the same account across windows.
  const matchingShort = shortWindows.filter((w) => w.accountLabel !== undefined && w.accountLabel === weekly?.accountLabel);
  const fiveHour = bestWindow(matchingShort.length > 0 ? matchingShort : shortWindows, now);
  const accountCount = countAccounts(windows);
  const selected = weekly ?? fiveHour;
  const selectedGroup = weekly ? weeklyWindows : shortWindows;
  const ordinal = selected?.account ?? (selected ? selectedGroup.indexOf(selected) + 1 : 0);
  const total = selected?.accounts ?? accountCount;
  const activeAccountLabel = selected?.accountLabel ?? (selected && total > 1 ? `#${ordinal}/${total}` : null);
  return { weekly, fiveHour, accountCount, activeAccountLabel };
}

function describeWorkerQuota(windows: readonly TabaneWindow[], now: Date, policy: BudgetPolicy) {
  const { weekly, fiveHour, accountCount, activeAccountLabel } = selectAccountWindows(windows, now);
  const available = weekly !== undefined || fiveHour !== undefined;
  const hoursLeft = hoursUntil(weekly?.resetsAt ?? null, now);
  const fiveHourHoursLeft = hoursUntil(fiveHour?.resetsAt ?? null, now);
  return {
    available,
    accountCount,
    activeAccountLabel,
    usedPercent: weekly?.usedPercent ?? null,
    targetPercent: available ? computeWeeklyTarget(weekly?.elapsed ?? null, hoursLeft, policy) : policy.weeklyTargetPercent,
    elapsed: weekly?.elapsed ?? null,
    hoursUntilReset: hoursLeft === null ? null : round1(hoursLeft),
    fiveHourUsedPercent: fiveHour?.usedPercent ?? null,
    fiveHourMinutesLeft: fiveHourHoursLeft === null ? null : Math.round(fiveHourHoursLeft * 60),
  };
}

function blockedReason(worker: WorkerName, quota: ReturnType<typeof describeWorkerQuota>, policy: BudgetPolicy): string | null {
  if (!quota.available) return 'no active rate-limit observation in tabane status';
  const { usedPercent, fiveHourUsedPercent } = quota;
  const hardStop = policy.weeklyHardStopByWorker?.[worker] ?? policy.weeklyHardStop;
  if (usedPercent !== null && usedPercent >= hardStop) {
    return `weekly usage ${usedPercent}% reached hard stop (${hardStop}%)`;
  }
  if (fiveHourUsedPercent !== null && fiveHourUsedPercent >= policy.fiveHourHardStop) {
    return `5h usage ${fiveHourUsedPercent}% reached hard stop (${policy.fiveHourHardStop}%)`;
  }
  return null;
}

function evaluateWorker(
  worker: WorkerName,
  windows: readonly TabaneWindow[],
  { now, policy }: { readonly now: Date; readonly policy: BudgetPolicy },
): WorkerBudget {
  const quota = describeWorkerQuota(windows.filter((w) => w.source === worker), now, policy);
  const reason = blockedReason(worker, quota, policy);

  if (reason !== null) {
    return {
      worker,
      ...quota,
      blocked: true,
      reason,
      slack: 0,
      fiveHourUrgency: false,
      recommendedConcurrency: 0,
    };
  }

  const { usedPercent, targetPercent, fiveHourUsedPercent, fiveHourMinutesLeft } = quota;
  const weeklySlack = usedPercent === null ? 0 : Math.max(0, round1(targetPercent - usedPercent));
  const fiveHourRoom =
    fiveHourUsedPercent === null ? null : Math.max(0, round1(policy.fiveHourTargetPercent - fiveHourUsedPercent));
  const fiveHourUrgency =
    fiveHourMinutesLeft !== null &&
    fiveHourMinutesLeft <= policy.fiveHourUrgencyMinutes &&
    (fiveHourRoom ?? 0) >= 15;
  const effectiveSlack = fiveHourRoom === null ? weeklySlack : Math.max(weeklySlack, round1(fiveHourRoom * 0.6));
  const paced = computeConcurrency(effectiveSlack, fiveHourUrgency, policy);
  const floor = lowUsageConcurrencyFloor(worker, usedPercent, policy);
  const pacingReason = fiveHourUrgency
    ? `5h window resets in ${fiveHourMinutesLeft}m with ${fiveHourRoom}% room`
    : usedPercent === null
      ? `slack ${effectiveSlack}% from 5h window`
      : `slack ${effectiveSlack}% toward ${targetPercent}% target`;

  return {
    worker,
    ...quota,
    blocked: false,
    reason: floor > paced
      ? `${pacingReason}; weekly usage under half of the hard stop keeps concurrency at ${floor}`
      : pacingReason,
    slack: effectiveSlack,
    fiveHourUrgency,
    recommendedConcurrency: Math.max(paced, floor),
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
  const entries = WORKER_NAMES.map((name) => [name, evaluateWorker(name, status.windows, { now, policy })] as const);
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
    (w) => !excludeWorkers?.has(w.worker) && isWorkerEligibleForKind(w.worker, kind) &&
      (!EXPLICIT_ONLY_WORKERS.has(w.worker) || preferred === w.worker) &&
      !w.blocked && (w.slack > 0 || w.fiveHourUrgency || (w.usedPercent ?? 0) < NEAR_CAP_USED_PERCENT),
  );
  if (candidates.length === 0) return null;

  const scored = candidates
    .map((candidate) => {
      const affinity = ROLE_AFFINITY[kind][candidate.worker];
      const usedPercent = candidate.usedPercent ?? 0;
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
