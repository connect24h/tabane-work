import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultStateDir } from '../config/local-config.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import { syncSites, type SiteSyncReport } from '../services/site-sync.ts';
import type { WorkDb } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';

function describe(report: SiteSyncReport): string {
  const lines = [
    ...report.bases.map((id) => `base published: ${id}`),
    ...report.harvested.map(({ taskId, outcome }) => `task #${taskId} -> ${outcome}`),
    ...report.deleted.map((branch) => `branch deleted: ${branch}`),
    ...report.errors.map((error) => `error: ${error}`),
  ];
  return lines.length > 0 ? lines.map(terminalSafe).join('\n') : 'Nothing to sync.';
}

/** `site sync`: publish base branches, apply site results and delete finished work branches. */
export function handleSiteSync(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' } }, allowPositionals: false });
  const now = (rt.now ?? (() => new Date()))();
  const report = syncSites(db, { checkoutRoot: join(defaultStateDir(), 'site-checkouts'), now });
  rt.stdout.write(`${values.json ? JSON.stringify(report) : describe(report)}\n`);
  return report.errors.length > 0 ? 1 : 0;
}
