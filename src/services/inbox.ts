import type { TaskRecord } from '../store/work-db.ts';

export const INBOX_GROUPS = ['merge', 'approval', 'issues'] as const;
export type InboxGroup = typeof INBOX_GROUPS[number];
export const DEFAULT_WINDOW_DAYS = 7;

export function inWindow(at: string, now: Date, days: number): boolean {
  const age = now.getTime() - Date.parse(at);
  return age >= 0 && age <= days * 24 * 60 * 60 * 1000;
}

export function inboxGroup(task: TaskRecord, now: Date, days = DEFAULT_WINDOW_DAYS): InboxGroup | null {
  if (task.status === 'proposed') return 'approval';
  if (task.status === 'review') {
    if (task.reviewStatus === 'passed') return 'merge';
    if (task.reviewStatus === 'error' || task.reviewStatus === 'needs_fix') return 'issues';
  }
  return task.status === 'failed' && inWindow(task.finishedAt ?? task.updatedAt, now, days) ? 'issues' : null;
}

function inboxItem(task: TaskRecord, now: Date) {
  const group = inboxGroup(task, now);
  if (group === null) return null;
  const { id, projectId, title, status, reviewStatus, risk, category, priority, goalId } = task;
  const waitingSince = status === 'failed' ? task.finishedAt ?? task.updatedAt : task.updatedAt;
  const ageMinutes = Math.max(0, Math.floor((now.getTime() - Date.parse(waitingSince)) / 60_000));
  const notes = status === 'failed' ? task.verificationSummary || task.resultSummary
    : group === 'issues' || reviewStatus === 'needs_fix' ? task.reviewNotes : null;
  const reason = notes?.split(/\r\n|\r|\n/, 1)[0] || null;
  const action = group === 'merge' ? 'done' : status === 'review' ? 'reject' : 'approve';
  return {
    id, projectId, title, group, status, reviewStatus, risk, category, priority, goalId, waitingSince, ageMinutes, reason,
    // `task reject` fails without a reason, so the command shows where to put it.
    command: `tabane-work task ${action} ${id}${action === 'reject' ? ' -- <reason>' : ''}`,
  };
}

export type InboxItem = NonNullable<ReturnType<typeof inboxItem>>;

export function listInbox(tasks: readonly TaskRecord[], now: Date): readonly InboxItem[] {
  return tasks.map((task) => inboxItem(task, now)).filter((item) => item !== null).sort((a, b) =>
    INBOX_GROUPS.indexOf(a.group) - INBOX_GROUPS.indexOf(b.group)
    || a.waitingSince.localeCompare(b.waitingSince) || a.id - b.id);
}
