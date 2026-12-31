import { parseArgs } from 'node:util';
import { z } from 'zod';
import { terminalSafe } from '../render/terminal-text.ts';
import { DEFAULT_WINDOW_DAYS } from '../services/inbox.ts';
import { summarizeResults, type ProjectResults } from '../services/results.ts';
import type { WorkDb } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';

const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const positiveDays = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1));

function cleanTitle(title: string): string {
  // Keep the title within 200 UTF-16 code units without cutting a surrogate pair in half.
  return title.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').slice(0, 200).replace(/\p{Cs}$/u, '');
}

function formatTable(projects: readonly ProjectResults[], days: number): string {
  const headers = ['Project', 'Done', 'Failed', 'Rejected', 'Merge', 'Proposals', 'Attention'];
  const rows = projects.map(({ id, done, failed, rejected, waiting }) =>
    [id, done, failed, rejected, waiting.merge, waiting.proposals, waiting.attention].map(String));
  const widths = headers.map((header, col) => Math.max(header.length, ...rows.map((row) => row[col]!.length)));
  const lines = [headers, ...rows].map((row) => row.map((cell, col) =>
    col === 0 ? cell.padEnd(widths[col]!) : cell.padStart(widths[col]!)).join('  '));
  return [`Results (${days}d)`, ...lines].join('\n');
}

export function handleResults(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { 'counts-only': { type: 'boolean' }, json: { type: 'boolean' }, days: { type: 'string' } } });
  const parsed = positiveDays.safeParse(values.days ?? String(DEFAULT_WINDOW_DAYS));
  if (!parsed.success) throw new Error('--days must be a positive integer.');
  const days = parsed.data;
  const now = rt.now?.() ?? new Date();
  const valid = summarizeResults(db.listProjects(), db.listTasks(), { now, days }).filter(({ id }) => {
    if (PROJECT_ID.test(id)) return true;
    rt.stderr.write(`Warning: skipping invalid project ID "${terminalSafe(id)}".\n`);
    return false;
  });
  const projects = valid.slice(0, 100);
  if (valid.length > projects.length) {
    rt.stderr.write(`Warning: omitted ${valid.length - projects.length} projects beyond the 100-project limit.\n`);
  }

  if (values.json) {
    const document = {
      schema: 'tabane-work-results/v1', generatedAt: now.toISOString(), days,
      projects: projects.map((project) => ({
        ...project, recent: values['counts-only'] ? [] : project.recent.map((item) => ({ ...item, title: cleanTitle(item.title) })),
      })),
    };
    rt.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  } else {
    rt.stdout.write(`${formatTable(projects, days)}\n`);
  }
  return 0;
}
