import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { PACES, WORKER_NAMES, type Pace, type WorkerCaps, type WorkerName } from '../domain/budget.ts';

function isBoardHref(href: string): boolean {
  // Browsers interpret backslashes as slashes in HTTP(S) URLs.
  if (href.startsWith('//') || /[\s\p{Cc}\\]/u.test(href)) return false;
  return href.startsWith('/') || href.startsWith('./') || href.startsWith('../') ||
    (href.startsWith('https://') && URL.canParse(href));
}

const boardLinkSchema = z.object({
  label: z.string().min(1).max(40),
  href: z.string().min(1).max(256).refine(isBoardHref, 'Expected a relative path or HTTPS URL'),
});

export type BoardLink = Readonly<z.infer<typeof boardLinkSchema>>;

const boardModeSchema = z.enum(['results', 'actions']);
export type BoardMode = z.infer<typeof boardModeSchema>;

/** The page and the action endpoint share one origin, so the endpoint is a plain path. */
const actionPathSchema = z.string().max(200).regex(/^(?:\/[A-Za-z0-9._~-]+)+$/, 'Expected an absolute path such as /tabane/work-api');
const originSchema = z.string().max(200).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === value && (url.protocol === 'https:' || url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}, 'Expected an origin such as https://example.com');

const boardActionsSchema = z.object({
  url: actionPathSchema,
  origin: originSchema,
  returnUrl: z.string().min(1).max(256).refine(isBoardHref, 'Expected a relative path or HTTPS URL'),
  // A port below 1024 keeps unprivileged local users from taking it over while the service is down.
  port: z.number().int().min(1).max(65535).default(8787),
  /** File holding the value the reverse proxy sends in X-Tabane-Work-Proxy-Key; requests without it are refused. */
  proxyKeyFile: z.string().min(1).max(4096).optional(),
  publishCommand: z.array(z.string().min(1).max(4096)).min(1).max(32).optional(),
});

export type BoardActionsConfig = Readonly<z.infer<typeof boardActionsSchema>>;

export const LANGS = ['en', 'ja'] as const;
export type Lang = (typeof LANGS)[number];

const DEFAULT_BOARD_LINK_LABELS: Readonly<Record<Lang, string>> = {
  en: '← Usage dashboard (tabane)',
  ja: '← 使用量ダッシュボード (tabane)',
};

/** Backlog, disk and memory limits that pause new work; 0 or a negative value turns a limit off. */
export interface WorkLimits {
  readonly maxProposedPerProject: number;
  readonly maxProposedTotal: number;
  readonly maxReviewWaitingPerProject: number;
  readonly minFreeDiskGB: number;
  readonly minFreeMemoryMB: number;
}

export const DEFAULT_WORK_LIMITS: WorkLimits = {
  maxProposedPerProject: 5,
  maxProposedTotal: 20,
  maxReviewWaitingPerProject: 3,
  minFreeDiskGB: 15,
  minFreeMemoryMB: 1024,
};

const limitsSchema = z.strictObject({
  maxProposedPerProject: z.number().int().optional(),
  maxProposedTotal: z.number().int().optional(),
  maxReviewWaitingPerProject: z.number().int().optional(),
  minFreeDiskGB: z.number().finite().optional(),
  minFreeMemoryMB: z.number().finite().optional(),
});

function resolveLimits(raw: z.infer<typeof limitsSchema> | undefined): WorkLimits {
  const pick = (key: keyof WorkLimits): number => Math.max(0, raw?.[key] ?? DEFAULT_WORK_LIMITS[key]);
  return {
    maxProposedPerProject: pick('maxProposedPerProject'),
    maxProposedTotal: pick('maxProposedTotal'),
    maxReviewWaitingPerProject: pick('maxReviewWaitingPerProject'),
    minFreeDiskGB: pick('minFreeDiskGB'),
    minFreeMemoryMB: pick('minFreeMemoryMB'),
  };
}

const quotaSourceSchema = z.enum(['local', 'ledger']);
export type QuotaSource = z.infer<typeof quotaSourceSchema>;

const weeklyCapSchema = z.number().int().min(10).max(95);

const localConfigSchema = z.object({
  protectedPaths: z.array(z.string().min(1)).default([]),
  defaultDisabledProjects: z.array(z.string().min(1)).default([]),
  manifestsDir: z.string().min(1).optional(),
  timeZone: z.string().min(1).optional(),
  boardOutputPath: z.string().min(1).optional(),
  boardLinks: z.array(boardLinkSchema).max(6).optional(),
  boardActions: boardActionsSchema.optional(),
  boardMode: boardModeSchema.default('actions'),
  lang: z.enum(LANGS).default('en'),
  agyModel: z.string().trim().min(1).max(100).optional(),
  workerAccounts: z.partialRecord(z.enum(WORKER_NAMES), z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)).optional(),
  limits: limitsSchema.optional(),
  pace: z.enum(PACES).optional(),
  quotaSource: quotaSourceSchema.default('local'),
  weeklyUsageCapPercent: weeklyCapSchema.optional(),
  weeklyUsageCapPercentByWorker: z.partialRecord(z.enum(WORKER_NAMES), weeklyCapSchema).optional(),
  autoApprove: z.boolean().default(false),
  workers: z.array(z.enum(WORKER_NAMES)).min(1)
    .refine((list) => new Set(list).size === list.length, 'Expected each worker once').optional(),
  preferredWorker: z.enum(WORKER_NAMES).optional(),
  interactiveCap: z.boolean().default(true),
}).refine((config) => !config.preferredWorker || !config.workers || config.workers.includes(config.preferredWorker), {
  message: 'preferredWorker must be one of workers', path: ['preferredWorker'],
});

export const PACE_ENV = 'TABANE_WORK_PACE';
export type PaceSource = 'default' | 'config' | 'env';

export interface LocalConfig {
  readonly protectedPaths: readonly string[];
  readonly defaultDisabledProjects: readonly string[];
  readonly manifestsDir: string | null;
  readonly timeZone: string;
  readonly boardOutputPath: string;
  readonly boardLinks: readonly BoardLink[];
  /** Approve and reject buttons on the board, served by `tabane-work serve`; null hides them. */
  readonly boardActions: BoardActionsConfig | null;
  readonly boardMode: BoardMode;
  /** Language of the board and of the instructions sent to workers. */
  readonly lang: Lang;
  /** Model passed to agy workers and reviewers; agy's own default applies when unset. */
  readonly agyModel?: string;
  readonly workerAccounts?: Readonly<Partial<Record<WorkerName, string>>>;
  /** Limits that pause auto-scans and new work; disabled limits are 0. */
  readonly limits: WorkLimits;
  /** Pace of automatic dispatch; TABANE_WORK_PACE overrides the config file. */
  readonly pace: Pace;
  readonly paceSource: PaceSource;
  readonly quotaSource: QuotaSource;
  /** Optional weekly hard stop for workers without an override. */
  readonly weeklyUsageCapPercent: number | null;
  readonly weeklyUsageCapPercentByWorker: WorkerCaps | null;
  /** Approve every proposal of an enabled project at each dispatch, without waiting for a person. */
  readonly autoApprove: boolean;
  /** Workers that dispatch may use; null allows all. */
  readonly workers: readonly WorkerName[] | null;
  /** Worker tried first for tasks without their own preferred worker, and for scans. */
  readonly preferredWorker: WorkerName | null;
  /** Limit a worker that is open in a terminal to one automatic task at a time. */
  readonly interactiveCap: boolean;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TABANE_WORK_CONFIG) return env.TABANE_WORK_CONFIG;
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'tabane-work', 'config.json');
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TABANE_WORK_STATE_DIR) return env.TABANE_WORK_STATE_DIR;
  const xdg = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(xdg, 'tabane');
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TABANE_WORK_DB ?? join(defaultStateDir(env), 'work.db');
}

function envProtectedPaths(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.TABANE_WORK_PROTECTED_PATHS;
  if (!raw) return [];
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function resolvePace(configured: Pace | undefined, env: NodeJS.ProcessEnv): { pace: Pace; paceSource: PaceSource } {
  const raw = env[PACE_ENV];
  // An empty value means unset, like the other TABANE_WORK_* variables.
  if (raw) {
    if (!(PACES as readonly string[]).includes(raw)) {
      throw new Error(`Invalid ${PACE_ENV} "${raw}": expected one of ${PACES.join(', ')}`);
    }
    return { pace: raw as Pace, paceSource: 'env' };
  }
  return configured === undefined ? { pace: 'normal', paceSource: 'default' } : { pace: configured, paceSource: 'config' };
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function loadLocalConfig(
  configPath: string = defaultConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): LocalConfig {
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const fallbackBoard = join(defaultStateDir(env), 'work.html');
  const fromEnv = envProtectedPaths(env);

  const parsed = localConfigSchema.parse(existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf-8')) : {});
  if (parsed.timeZone !== undefined && !isTimeZone(parsed.timeZone)) {
    throw new Error(`Invalid timeZone "${parsed.timeZone}" in ${configPath}: expected an IANA time zone such as "Asia/Tokyo"`);
  }
  const pace = resolvePace(parsed.pace, env);
  return {
    protectedPaths: [...new Set([...parsed.protectedPaths, ...fromEnv])],
    defaultDisabledProjects: parsed.defaultDisabledProjects,
    manifestsDir: parsed.manifestsDir ?? null,
    timeZone: parsed.timeZone ?? fallbackTz,
    boardOutputPath: parsed.boardOutputPath ?? fallbackBoard,
    boardLinks: parsed.boardLinks ?? [{ label: DEFAULT_BOARD_LINK_LABELS[parsed.lang], href: './' }],
    boardActions: parsed.boardActions ?? null,
    boardMode: parsed.boardMode,
    lang: parsed.lang,
    limits: resolveLimits(parsed.limits),
    ...(parsed.agyModel === undefined ? {} : { agyModel: parsed.agyModel }),
    ...(parsed.workerAccounts === undefined ? {} : { workerAccounts: parsed.workerAccounts }),
    ...pace,
    quotaSource: parsed.quotaSource,
    weeklyUsageCapPercent: parsed.weeklyUsageCapPercent ?? null,
    weeklyUsageCapPercentByWorker: parsed.weeklyUsageCapPercentByWorker ?? null,
    autoApprove: parsed.autoApprove,
    workers: parsed.workers ?? null,
    preferredWorker: parsed.preferredWorker ?? null,
    interactiveCap: parsed.interactiveCap,
  };
}
