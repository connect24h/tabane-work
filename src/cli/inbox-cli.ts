import { parseArgs } from 'node:util';
import { terminalSafe } from '../render/terminal-text.ts';
import { INBOX_GROUPS, listInbox, type InboxItem } from '../services/inbox.ts';
import type { WorkDb } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';

const HEADINGS = { merge: 'Reviewed, merge before marking done', approval: 'Awaiting approval', issues: 'Review issues and recent failures' };

function describeItem(item: InboxItem): string {
  const { id, projectId, title, ageMinutes, category, risk, priority, goalId, group, reason, command } = item;
  const age = ageMinutes >= 1440 ? `${Math.floor(ageMinutes / 1440)}d`
    : ageMinutes >= 60 ? `${Math.floor(ageMinutes / 60)}h` : `${ageMinutes}m`;
  const details = group === 'approval' ? ` ${category}/${risk} prio:${priority} goal:${goalId === null ? 'none' : `#${goalId}`}` : '';
  return terminalSafe(`#${id} ${projectId} ${title}${details} · ${age}${reason ? ` · ${reason}` : ''} · ${command}`);
}

export function handleInbox(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { json: { type: 'boolean' } } });
  const items = listInbox(db.listTasks(), (rt.now ?? (() => new Date()))());
  if (values.json) {
    const safeItems = items.map((item) => ({ ...item, projectId: terminalSafe(item.projectId),
      title: terminalSafe(item.title), reason: item.reason === null ? null : terminalSafe(item.reason) }));
    rt.stdout.write(`${JSON.stringify(safeItems, null, 2)}\n`);
  } else {
    const lines = INBOX_GROUPS.flatMap((group) => {
      const grouped = items.filter((item) => item.group === group);
      return grouped.length ? [HEADINGS[group], ...grouped.map(describeItem)] : [];
    });
    rt.stdout.write(`${lines.length ? lines.join('\n') : 'No decisions waiting.'}\n`);
  }
  return 0;
}
