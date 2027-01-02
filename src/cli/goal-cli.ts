import { parseArgs } from 'node:util';
import { z } from 'zod';
import { terminalSafe } from '../render/terminal-text.ts';
import { GOAL_STATUSES, type GoalChanges, type GoalRecord, type GoalStatus } from '../store/goals.ts';
import type { WorkDb } from '../store/work-db.ts';

interface Output {
  readonly stdout: { write(chunk: string): void };
}

const VALUE_OPTIONS = {
  baseline: { type: 'string' },
  target: { type: 'string' },
  current: { type: 'string' },
  due: { type: 'string' },
} as const;

const TEXT_OPTIONS = {
  title: { type: 'string' },
  metric: { type: 'string' },
} as const;

/** Parses a CLI number such as 12, -1, .5 or 1e-3; `none` clears the value. Pass negatives as --current=-1. */
function parseValue(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'none') return null;
  const value = Number(raw);
  if (!/^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(raw) || !Number.isFinite(value)) {
    throw new Error(`Invalid number "${raw}". Use a decimal number or none`);
  }
  return value;
}

/** A positive whole id written in decimal digits, or null when it is not one. */
function positiveId(raw: string | undefined): number | null {
  const id = Number(raw);
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(id) && id >= 1 ? id : null;
}

/** Parses a goal id given on the command line; `none` means no goal. */
export function parseGoalId(raw: string | undefined): number | null {
  if (raw === 'none') return null;
  const id = positiveId(raw);
  if (id === null) throw new Error(`Invalid goal id "${raw ?? ''}"`);
  return id;
}

function parseId(positionals: readonly string[], usage: string): number {
  const id = positionals.length === 1 ? positiveId(positionals[0]) : null;
  if (id === null) throw new Error(usage);
  return id;
}

const goalTextSchema = z.string().trim().min(1).max(200);
const dueSchema = z.union([z.iso.date(), z.literal('none')]);

function changesFrom(values: Partial<Record<keyof typeof VALUE_OPTIONS | keyof typeof TEXT_OPTIONS, string>>): GoalChanges {
  for (const key of ['title', 'metric'] as const) {
    if (values[key] !== undefined && !goalTextSchema.safeParse(values[key]).success) {
      throw new Error(`--${key} must be 1 to 200 characters`);
    }
  }
  if (values.due !== undefined && !dueSchema.safeParse(values.due).success) {
    throw new Error('--due must be a valid calendar date (YYYY-MM-DD) or none');
  }
  const pick = <T>(key: string, value: T | undefined): Record<string, T> => (value === undefined ? {} : { [key]: value });
  return {
    ...pick('title', values.title),
    ...pick('metric', values.metric),
    ...pick('baseline', parseValue(values.baseline)),
    ...pick('target', parseValue(values.target)),
    ...pick('current', parseValue(values.current)),
    ...pick('dueDate', values.due === 'none' ? null : values.due),
  };
}

function describeGoal(goal: GoalRecord): string {
  const value = (n: number | null): string => (n === null ? '-' : String(n));
  return [
    `#${String(goal.id).padEnd(4)} ${terminalSafe(goal.projectId).padEnd(14)} ${goal.status.padEnd(8)} ${terminalSafe(goal.title)}`,
    `| ${terminalSafe(goal.metric)}: ${value(goal.baseline)} -> ${value(goal.target)} (now ${value(goal.current)})`,
    goal.dueDate ? `due ${goal.dueDate}` : '',
  ].filter(Boolean).join(' ');
}

function write(rt: Output, data: unknown, json: boolean, text: string): void {
  rt.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
}

function handleAdd(args: readonly string[], db: WorkDb, rt: Output): number {
  const { values } = parseArgs({
    args: [...args],
    options: { project: { type: 'string' }, ...TEXT_OPTIONS, ...VALUE_OPTIONS, json: { type: 'boolean', default: false } },
  });
  if (!values.project || values.title === undefined || values.metric === undefined) {
    throw new Error('Usage: goal add --project <id> --title <title> --metric <metric> [--baseline N] [--target N] [--current N] [--due YYYY-MM-DD]');
  }
  const { title, metric, ...rest } = changesFrom(values);
  const goal = db.goals.add(values.project, { title: title!, metric: metric!, ...rest });
  write(rt, goal, values.json, `Goal #${goal.id} (${terminalSafe(goal.projectId)}): ${terminalSafe(goal.title)}`);
  return 0;
}

function handleList(args: readonly string[], db: WorkDb, rt: Output): number {
  const { values } = parseArgs({
    args: [...args],
    options: { project: { type: 'string' }, status: { type: 'string', default: 'active' }, json: { type: 'boolean', default: false } },
  });
  const statuses: readonly string[] = [...GOAL_STATUSES, 'all'];
  if (!statuses.includes(values.status)) {
    throw new Error(`Invalid value "${values.status}". Expected one of: ${statuses.join(', ')}`);
  }
  const goals = db.goals.list({
    ...(values.project ? { projectId: values.project } : {}),
    status: values.status as GoalStatus | 'all',
  });
  write(rt, goals, values.json, goals.length === 0 ? 'No matching goals.' : goals.map(describeGoal).join('\n'));
  return 0;
}

function handleUpdate(args: readonly string[], db: WorkDb, rt: Output): number {
  const { values, positionals } = parseArgs({
    args: [...args], allowPositionals: true,
    options: { ...TEXT_OPTIONS, ...VALUE_OPTIONS, json: { type: 'boolean', default: false } },
  });
  const id = parseId(positionals, 'Usage: goal update <id> [--title T] [--metric M] [--baseline N|none] [--target N|none] [--current N|none] [--due YYYY-MM-DD|none]');
  const goal = db.goals.update(id, changesFrom(values));
  write(rt, goal, values.json, describeGoal(goal));
  return 0;
}

function handleClose(args: readonly string[], db: WorkDb, rt: Output): number {
  const usage = 'Usage: goal close <id> achieved|dropped';
  const id = parseId(args.slice(0, 1), usage);
  const status = args[1];
  if (args.length !== 2 || (status !== 'achieved' && status !== 'dropped')) throw new Error(usage);
  const goal = db.goals.close(id, status);
  rt.stdout.write(`Goal #${goal.id} -> ${goal.status}\n`);
  return 0;
}

/** `task link <id> <goal-id|none>`: links a task to an active goal of its project, or unlinks it. */
export function handleTaskLink(args: readonly string[], db: WorkDb, rt: Output): number {
  const usage = 'Usage: task link <id> <goal-id|none>';
  if (args.length !== 2) throw new Error(usage);
  const updated = db.linkTaskToGoal(parseId(args.slice(0, 1), usage), parseGoalId(args[1]));
  rt.stdout.write(`Task #${updated.id} -> ${updated.goalId === null ? 'no goal' : `goal #${updated.goalId}`}\n`);
  return 0;
}

/** `goal add|list|update|close`: a project's outcomes that tasks can be linked to. */
export function handleGoal(args: readonly string[], db: WorkDb, rt: Output): number {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  if (sub === 'add') return handleAdd(rest, db, rt);
  if (sub === 'list') return handleList(rest, db, rt);
  if (sub === 'update') return handleUpdate(rest, db, rt);
  if (sub === 'close') return handleClose(rest, db, rt);
  throw new Error(`Unknown goal subcommand: ${sub}`);
}
