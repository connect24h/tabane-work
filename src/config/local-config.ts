import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { WORKER_NAMES, type WorkerName } from '../domain/budget.ts';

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

export const LANGS = ['en', 'ja'] as const;
export type Lang = (typeof LANGS)[number];

const DEFAULT_BOARD_LINK_LABELS: Readonly<Record<Lang, string>> = {
  en: '← Usage dashboard (tabane)',
  ja: '← 使用量ダッシュボード (tabane)',
};

/** Backlog and disk limits that pause new work; 0 or a negative value turns a limit off. */
export interface WorkLimits {
  readonly maxProposedPerProject: number;
  readonly maxProposedTotal: number;
  readonly maxReviewWaitingPerProject: number;
  readonly minFreeDiskGB: number;
}

export const DEFAULT_WORK_LIMITS: WorkLimits = {
  maxProposedPerProject: 5,
  maxProposedTotal: 20,
  maxReviewWaitingPerProject: 3,
  minFreeDiskGB: 15,
};

const limitsSchema = z.strictObject({
  maxProposedPerProject: z.number().int().optional(),
  maxProposedTotal: z.number().int().optional(),
  maxReviewWaitingPerProject: z.number().int().optional(),
  minFreeDiskGB: z.number().finite().optional(),
});

function resolveLimits(raw: z.infer<typeof limitsSchema> | undefined): WorkLimits {
  const pick = (key: keyof WorkLimits): number => Math.max(0, raw?.[key] ?? DEFAULT_WORK_LIMITS[key]);
  return {
    maxProposedPerProject: pick('maxProposedPerProject'),
    maxProposedTotal: pick('maxProposedTotal'),
    maxReviewWaitingPerProject: pick('maxReviewWaitingPerProject'),
    minFreeDiskGB: pick('minFreeDiskGB'),
  };
}

const localConfigSchema = z.object({
  protectedPaths: z.array(z.string().min(1)).default([]),
  defaultDisabledProjects: z.array(z.string().min(1)).default([]),
  manifestsDir: z.string().min(1).optional(),
  timeZone: z.string().min(1).optional(),
  boardOutputPath: z.string().min(1).optional(),
  boardLinks: z.array(boardLinkSchema).max(6).optional(),
  lang: z.enum(LANGS).default('en'),
  agyModel: z.string().trim().min(1).max(100).optional(),
  workerAccounts: z.partialRecord(z.enum(WORKER_NAMES), z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)).optional(),
  limits: limitsSchema.optional(),
});

export interface LocalConfig {
  readonly protectedPaths: readonly string[];
  readonly defaultDisabledProjects: readonly string[];
  readonly manifestsDir: string | null;
  readonly timeZone: string;
  readonly boardOutputPath: string;
  readonly boardLinks: readonly BoardLink[];
  /** Language of the board and of the instructions sent to workers. */
  readonly lang: Lang;
  /** Model passed to agy workers and reviewers; agy's own default applies when unset. */
  readonly agyModel?: string;
  readonly workerAccounts?: Readonly<Partial<Record<WorkerName, string>>>;
  /** Limits that pause auto-scans and new work; disabled limits are 0. */
  readonly limits: WorkLimits;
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

function envProtectedPaths(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.TABANE_WORK_PROTECTED_PATHS;
  if (!raw) return [];
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);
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
  return {
    protectedPaths: [...new Set([...parsed.protectedPaths, ...fromEnv])],
    defaultDisabledProjects: parsed.defaultDisabledProjects,
    manifestsDir: parsed.manifestsDir ?? null,
    timeZone: parsed.timeZone ?? fallbackTz,
    boardOutputPath: parsed.boardOutputPath ?? fallbackBoard,
    boardLinks: parsed.boardLinks ?? [{ label: DEFAULT_BOARD_LINK_LABELS[parsed.lang], href: './' }],
    lang: parsed.lang,
    limits: resolveLimits(parsed.limits),
    ...(parsed.agyModel === undefined ? {} : { agyModel: parsed.agyModel }),
    ...(parsed.workerAccounts === undefined ? {} : { workerAccounts: parsed.workerAccounts }),
  };
}
