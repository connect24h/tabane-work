import type { Lang } from '../config/local-config.ts';
import { ALLOCATION_BUCKETS, countRecentStarts } from '../services/allocation.ts';
import type { GoalRecord } from '../store/goals.ts';
import type { ProjectRecord, TaskRecord, TaskStart } from '../store/work-db.ts';

const DAY_MS = 86_400_000;

interface GoalMessages {
  readonly goalsHeading: string;
  readonly goalHeaders: readonly string[];
  readonly allocationHeading: string;
  readonly allocationHeaders: readonly string[];
  readonly due: (date: string, days: number) => string;
}

const MESSAGES: Record<Lang, GoalMessages> = {
  en: {
    goalsHeading: 'Goals',
    goalHeaders: ['Project', 'Goal', 'Metric', 'Progress', 'Linked tasks', 'Due'],
    allocationHeading: 'Allocation (starts in the last 7 days)',
    allocationHeaders: ['Project', 'Feature', 'Maintenance', 'Cost'],
    due: (date, days) => {
      const span = (n: number): string => `${n} ${n === 1 ? 'day' : 'days'}`;
      return `${date} (${days > 0 ? `in ${span(days)}` : days < 0 ? `${span(-days)} overdue` : 'today'})`;
    },
  },
  ja: {
    goalsHeading: '目的',
    goalHeaders: ['プロジェクト', '目的', '指標', '進み具合', '結び付いたタスク', '期限'],
    allocationHeading: '配分（直近7日の着手）',
    allocationHeaders: ['プロジェクト', '機能', '保守', '費用削減'],
    due: (date, days) => `${date}（${days > 0 ? `あと${days}日` : days < 0 ? `${-days}日超過` : '今日'}）`,
  },
};

export interface GoalSectionInput {
  readonly goals: readonly GoalRecord[];
  readonly projects: readonly ProjectRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly recentStarts: readonly TaskStart[];
  readonly generatedAt: Date;
  readonly timeZone: string;
  readonly lang: Lang;
}

type Escape = (text: string) => string;

/** Whole days from today in the board time zone to the due date, both read as UTC calendar dates. */
function daysUntil(dueDate: string, now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(now);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const today = Date.UTC(part('year'), part('month') - 1, part('day'));
  return Math.round((Date.parse(`${dueDate}T00:00:00Z`) - today) / DAY_MS);
}

function progress(goal: GoalRecord): string {
  const value = (n: number | null): string => (n === null ? '–' : String(n));
  return `${value(goal.baseline)} → ${value(goal.current)} / ${value(goal.target)}`;
}

function goalRow(goal: GoalRecord, input: GoalSectionInput, escape: Escape): string {
  const linked = input.tasks.filter((task) => task.goalId === goal.id && task.status !== 'rejected');
  const done = linked.filter((task) => task.status === 'done').length;
  const due = goal.dueDate === null
    ? '–'
    : MESSAGES[input.lang].due(goal.dueDate, daysUntil(goal.dueDate, input.generatedAt, input.timeZone));
  return `<tr><td><strong>${escape(goal.projectId)}</strong></td><td>${escape(goal.title)}</td>`
    + `<td>${escape(goal.metric)}</td><td class="nowrap">${escape(progress(goal))}</td>`
    + `<td class="nowrap n">${done}/${linked.length}</td><td class="nowrap">${escape(due)}</td></tr>`;
}

function allocationRow(project: ProjectRecord, input: GoalSectionInput, escape: Escape): string {
  const allocation = project.allocation;
  if (!allocation) return '';
  const counts = countRecentStarts(input.recentStarts, project.id);
  const total = ALLOCATION_BUCKETS.reduce((sum, bucket) => sum + counts[bucket], 0);
  const cells = ALLOCATION_BUCKETS.map((bucket) => {
    const share = total === 0 ? 0 : Math.round((counts[bucket] * 100) / total);
    return `<td class="nowrap">${allocation[bucket]}% · ${counts[bucket]} (${share}%)</td>`;
  });
  return `<tr><td><strong>${escape(project.id)}</strong></td>${cells.join('')}</tr>`;
}

interface TableHead {
  readonly title: string;
  readonly headers: readonly string[];
}

function table(id: string, { title, headers }: TableHead, rows: readonly string[]): string {
  return `
  <section aria-labelledby="${id}">
    <h2 id="${id}">${title} <span class="count">${rows.length}</span></h2>
    <div class="scroll-x" role="region" aria-labelledby="${id}" tabindex="0">
      <table>
      <thead><tr>${headers.map((header) => `<th>${header}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody>
      </table>
    </div>
  </section>`;
}

/** Active goals and project allocations; sections without rows are left out. */
export function renderGoalSections(input: GoalSectionInput, escape: Escape): string {
  const t = MESSAGES[input.lang];
  const goals = input.goals.map((goal) => goalRow(goal, input, escape));
  const allocations = input.projects.map((project) => allocationRow(project, input, escape)).filter(Boolean);
  return [
    goals.length > 0 ? table('goals-heading', { title: t.goalsHeading, headers: t.goalHeaders }, goals) : '',
    allocations.length > 0 ? table('allocation-heading', { title: t.allocationHeading, headers: t.allocationHeaders }, allocations) : '',
  ].join('');
}
