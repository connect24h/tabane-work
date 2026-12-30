import { readSync } from 'node:fs';
import type { Server } from 'node:http';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultDbPath, loadLocalConfig } from '../config/local-config.ts';
import { WORKER_NAMES } from '../domain/budget.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import { createSiteApiServer } from '../services/site-api.ts';
import { loadSiteRunConfig } from '../services/site-config.ts';
import { runSite } from '../services/site-runner.ts';
import { siteAttemptIdSchema } from '../store/site-attempts.ts';
import type { SiteRecord } from '../store/sites.ts';
import { WorkDb } from '../store/work-db.ts';
import type { CliRuntime } from './main.ts';
import { handleSiteSync } from './site-sync-cli.ts';

const accountOptionSchema = z.tuple([z.enum(WORKER_NAMES), z.string().min(1)]);

function parseAccounts(options: readonly string[]): Record<string, string> {
  const accounts = new Map<string, string>();
  for (const option of options) {
    const [worker, ...label] = option.split('=');
    const account = accountOptionSchema.safeParse([worker, label.join('=')]);
    if (!account.success) throw new Error('Expected --account <worker>=<label>');
    const [name, value] = account.data;
    if (accounts.has(name)) throw new Error(`Duplicate --account for ${name}`);
    accounts.set(name, value);
  }
  return Object.fromEntries(accounts);
}

function requireOneId(positionals: readonly string[], command: string): string {
  const [id] = positionals;
  if (id === undefined || positionals.length !== 1) throw new Error(`Usage: site ${command} <id>`);
  return id;
}

function addSite(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { positionals, values } = parseArgs({
    args: [...args], allowPositionals: true,
    options: {
      os: { type: 'string' },
      worker: { type: 'string', multiple: true },
      project: { type: 'string', multiple: true },
      account: { type: 'string', multiple: true },
    },
  });
  const id = requireOneId(positionals, 'add');
  const token = db.sites.add({
    id, os: values.os, workers: values.worker ?? [], projects: values.project ?? [],
    accounts: parseAccounts(values.account ?? []),
  }, rt.now?.());
  rt.stdout.write(`${token}\n`);
  return 0;
}

function describeSite(site: SiteRecord): string {
  const accounts = Object.entries(site.accounts).map(([worker, label]) => `${worker}=${label}`);
  const lines = [site.id, site.os, site.status, `workers=${site.workers.join(',')}`];
  if (site.projects.length > 0) lines.push(`projects=${site.projects.join(',')}`);
  if (accounts.length > 0) lines.push(`accounts=${accounts.join(',')}`);
  return terminalSafe(lines.join('  '));
}

function writeJson(rt: CliRuntime, value: unknown): void {
  // Escape terminal controls in JSON without changing the decoded values.
  const json = JSON.stringify(value, null, 2).replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === '\n' ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  rt.stdout.write(`${json}\n`);
}

function listSites(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { json: { type: 'boolean' } } });
  const sites = db.sites.list();
  if (values.json) {
    writeJson(rt, sites);
  } else {
    rt.stdout.write(sites.length ? `${sites.map(describeSite).join('\n')}\n` : 'No sites registered.\n');
  }
  return 0;
}

function listAttempts(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { json: { type: 'boolean' } } });
  const attempts = db.siteAttempts.list();
  if (values.json) {
    writeJson(rt, attempts);
  } else {
    const lines = attempts.map(({ id, taskId, siteId, generation, status, expiresAt }) =>
      terminalSafe(`${id}  task #${taskId}  ${siteId}  generation=${generation}  ${status}  expires=${expiresAt}`));
    rt.stdout.write(lines.length ? `${lines.join('\n')}\n` : 'No site attempts.\n');
  }
  return 0;
}

function releaseAttempt(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { positionals, values } = parseArgs({
    args: [...args], allowPositionals: true, options: { yes: { type: 'boolean' } },
  });
  const id = siteAttemptIdSchema.parse(requireOneId(positionals, 'attempt release'));
  if (!values.yes) {
    const interactive = rt.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      rt.stdout.write('Nothing released. Rerun with --yes to release this attempt.\n');
      return 1;
    }
    const confirm = rt.confirm ?? ((question: string) => confirmOnTerminal(rt, question));
    if (!confirm(`Release attempt ${id} and return its task to ready? [y/N] `)) {
      rt.stdout.write('Nothing released.\n');
      return 1;
    }
  }
  db.siteAttempts.release(id, rt.now?.() ?? new Date());
  rt.stdout.write(`Attempt ${id} released.\n`);
  return 0;
}

export function startSiteServe(args: readonly string[], rt: CliRuntime): Server {
  const { values } = parseArgs({ args: [...args], options: { port: { type: 'string' } } });
  const port = values.port === undefined ? 8787 : z.string().regex(/^\d+$/)
    .transform(Number).pipe(z.int().min(0).max(65535)).parse(values.port);
  const cfg = loadLocalConfig();
  const dbPath = rt.dbPath ?? defaultDbPath();
  const server = createSiteApiServer({
    openDb: () => new WorkDb(dbPath, cfg.protectedPaths),
    now: () => rt.now?.() ?? new Date(),
    log: (line) => rt.stderr.write(`${line}\n`),
    minFreeDiskGB: cfg.limits.minFreeDiskGB,
    maxReviewWaitingPerProject: cfg.limits.maxReviewWaitingPerProject,
    timeZone: cfg.timeZone,
    pace: cfg.pace,
    quotaSource: cfg.quotaSource,
    ...(rt.readStatus ? { readStatus: rt.readStatus } : {}),
  });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address === 'object') {
      rt.stdout.write(`tabane-work site serve: listening on http://127.0.0.1:${address.port}\n`);
    }
  });
  return server;
}

export async function handleSiteRun(args: readonly string[], rt: CliRuntime): Promise<number> {
  const { values } = parseArgs({
    args: [...args], options: { once: { type: 'boolean', default: false }, config: { type: 'string' } },
  });
  const config = loadSiteRunConfig(values.config, process.env, loadLocalConfig().protectedPaths);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    return await runSite(config, {
      once: values.once, signal: controller.signal, log: (message) => rt.stderr.write(`${message}\n`),
    });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

function confirmOnTerminal(rt: CliRuntime, question: string): boolean {
  rt.stdout.write(question);
  const byte = Buffer.alloc(1);
  let answer = '';
  while (readSync(0, byte, 0, 1, null) === 1 && byte[0] !== 0x0a) answer += byte.toString('latin1');
  return /^y(?:es)?$/i.test(answer.trim());
}

function removeSite(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { positionals, values } = parseArgs({
    args: [...args], allowPositionals: true, options: { yes: { type: 'boolean' } },
  });
  const id = requireOneId(positionals, 'remove');
  if (!values.yes) {
    if (!db.sites.get(id)) throw new Error(`Site not found: ${id}`);
    const interactive = rt.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      rt.stdout.write('Nothing removed. Rerun with --yes to remove this site.\n');
      return 1;
    }
    const confirm = rt.confirm ?? ((question: string) => confirmOnTerminal(rt, question));
    if (!confirm(`Remove site ${terminalSafe(id)}? [y/N] `)) {
      rt.stdout.write('Nothing removed.\n');
      return 1;
    }
  }
  db.sites.remove(id);
  rt.stdout.write(`Site ${terminalSafe(id)} removed.\n`);
  return 0;
}

export function handleSite(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const [command, ...rest] = args;
  switch (command) {
    case 'add':
      return addSite(rest, db, rt);
    case 'list':
      return listSites(rest, db, rt);
    case 'remove':
      return removeSite(rest, db, rt);
    case 'sync':
      return handleSiteSync(rest, db, rt);
    case 'attempt': {
      const [action, ...options] = rest;
      if (action === 'list') return listAttempts(options, db, rt);
      if (action === 'release') return releaseAttempt(options, db, rt);
      throw new Error('Usage: site attempt list [--json] | site attempt release <attempt-id> [--yes]');
    }
    case 'pause':
    case 'resume':
    case 'rotate-token': {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      const id = requireOneId(positionals, command);
      if (command === 'rotate-token') {
        rt.stdout.write(`${db.sites.rotateToken(id, rt.now?.())}\n`);
      } else {
        const status = command === 'pause' ? 'paused' : 'active';
        db.sites.setStatus(id, status, rt.now?.());
        rt.stdout.write(`Site ${terminalSafe(id)}: ${status}\n`);
      }
      return 0;
    }
    default:
      throw new Error('Usage: site add|list|pause|resume|remove|rotate-token|serve|run|sync|attempt');
  }
}
