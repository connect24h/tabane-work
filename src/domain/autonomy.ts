import { existsSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const AUTONOMY_LEVELS = ['auto', 'approval', 'deny'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const TASK_RISKS = ['low', 'medium', 'high'] as const;
export type TaskRisk = (typeof TASK_RISKS)[number];

export const TASK_CATEGORIES = [
  'feature',
  'bugfix',
  'test',
  'lint',
  'typecheck',
  'docs',
  'refactor-safe',
  'refactor',
  'security',
  'dependency',
  'architecture',
  'ops',
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

const LOW_RISK_AUTO_CATEGORIES: ReadonlySet<TaskCategory> = new Set([
  'test',
  'lint',
  'typecheck',
  'docs',
  'refactor-safe',
]);

// Generic OS system paths are always refused; machine-specific exclusions live in local config.
export const SYSTEM_PROTECTED_PREFIXES: readonly string[] = [
  '/etc',
  '/boot',
  '/usr',
  '/sys',
  '/proc',
];

const levelSchema = z.enum(AUTONOMY_LEVELS);

export const autonomySchema = z.object({
  edit_worktree: levelSchema.default('auto'),
  run_tests: levelSchema.default('auto'),
  local_commit: levelSchema.default('auto'),
  push_branch: levelSchema.default('approval'),
  open_pr: levelSchema.default('approval'),
  merge_pr: levelSchema.default('deny'),
  deploy: levelSchema.default('deny'),
  run_migration: levelSchema.default('deny'),
  delete_external_resource: levelSchema.default('deny'),
  send_external_message: levelSchema.default('deny'),
  auto_promote_low_risk: levelSchema.default('auto'),
});

export type ProjectAutonomy = z.infer<typeof autonomySchema>;

export const DEFAULT_AUTONOMY: ProjectAutonomy = autonomySchema.parse({});

export const quietHoursSchema = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});

export type QuietHours = z.infer<typeof quietHoursSchema>;

const manifestSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/),
  repo_path: z.string().min(1),
  default_branch: z.string().min(1).default('main'),
  priority: z.number().int().min(1).max(100).default(50),
  concurrency: z.number().int().min(1).max(5).default(1),
  slack_channel: z.string().optional(),
  test_command: z.string().optional(),
  lint_command: z.string().optional(),
  quiet_hours: quietHoursSchema.optional(),
  autonomy: autonomySchema.partial().optional(),
});

export interface ProjectManifest {
  readonly id: string;
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly priority: number;
  readonly concurrency: number;
  readonly slackChannel: string | null;
  readonly testCommand: string | null;
  readonly lintCommand: string | null;
  readonly quietHours: QuietHours | null;
  readonly autonomy: ProjectAutonomy;
}

export function assertSafeRepoPath(
  repoPath: string,
  extraProtected: readonly string[] = [],
): string {
  const normalized = canonicalPath(repoPath);
  if (normalized === '/') {
    throw new Error('Refusing protected path: /');
  }
  const prefixes = [...SYSTEM_PROTECTED_PREFIXES, ...extraProtected].map(canonicalPath);
  for (const prefix of prefixes) {
    if (normalized === prefix || normalized.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep)) {
      throw new Error(`Refusing protected path: ${normalized}`);
    }
  }
  return normalized;
}

function canonicalPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

export function parseProjectManifestYaml(
  content: string,
  extraProtected: readonly string[] = [],
): ProjectManifest {
  const raw = parseYaml(content);
  const parsed = manifestSchema.parse(raw);
  const repoPath = assertSafeRepoPath(parsed.repo_path, extraProtected);
  return {
    id: parsed.id,
    repoPath,
    defaultBranch: parsed.default_branch,
    priority: parsed.priority,
    concurrency: parsed.concurrency,
    slackChannel: parsed.slack_channel ?? null,
    testCommand: parsed.test_command ?? null,
    lintCommand: parsed.lint_command ?? null,
    quietHours: parsed.quiet_hours ?? null,
    autonomy: autonomySchema.parse(parsed.autonomy ?? {}),
  };
}

export function shouldAutoPromote(
  task: { readonly risk: TaskRisk; readonly category: TaskCategory },
  autonomy: ProjectAutonomy,
): boolean {
  if (autonomy.auto_promote_low_risk !== 'auto') return false;
  if (task.risk !== 'low') return false;
  return LOW_RISK_AUTO_CATEGORIES.has(task.category);
}

function toMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  return (h === 24 ? 0 : h) * 60 + m;
}

export function isInQuietHours(
  now: Date,
  quietHours: QuietHours | null,
  timeZone: string = 'UTC',
): boolean {
  if (!quietHours) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const current = hour * 60 + minute;
  const start = toMinutes(quietHours.start);
  const end = toMinutes(quietHours.end);
  if (start === end) return false;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}
