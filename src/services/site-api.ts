import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { DEFAULT_WORK_LIMITS, type QuotaSource } from '../config/local-config.ts';
import {
  bindWorkerAccounts, budgetPolicyForPace, evaluateBudget, tabaneStatusSchema,
  type Pace, type TabaneStatusOutput, type WorkerName,
} from '../domain/budget.ts';
import {
  siteAttemptIdSchema, siteClaimSchema, siteHeartbeatSchema, siteProgressSchema, siteResultSchema,
  type SiteClaimPolicy, type SiteCredentials, type SiteOperation, type SiteOperationReply,
} from '../store/site-attempts.ts';
import { siteIdSchema, type SiteRecord } from '../store/sites.ts';
import type { WorkDb } from '../store/work-db.ts';
import { readTabaneStatus } from './tabane-status.ts';

const MAX_BODY_BYTES = 64 * 1024;
const ATTEMPT_PATH = /^\/v1\/attempts\/([^/]+)\/(progress|result)$/;
const ERRORS = {
  400: 'Invalid JSON request.',
  401: 'Unauthorized.',
  404: 'Not found.',
  405: 'Only POST is accepted.',
  409: 'Attempt is no longer current and running.',
  413: 'Request body exceeds 64 KiB.',
  415: 'Expected application/json.',
  500: 'Internal server error.',
} as const;

class HttpError extends Error {
  readonly status: keyof typeof ERRORS;

  constructor(status: keyof typeof ERRORS) {
    super(ERRORS[status]);
    this.status = status;
  }
}

type Route = { readonly action: 'claim' | 'heartbeat' }
  | { readonly action: 'progress' | 'result'; readonly id: string };

interface SiteApiOptions {
  readonly openDb: () => WorkDb;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  readonly readStatus?: () => TabaneStatusOutput;
  readonly minFreeDiskGB?: number;
  readonly maxReviewWaitingPerProject?: number | undefined;
  readonly timeZone?: string;
  readonly pace?: Pace;
  readonly quotaSource?: QuotaSource;
}

function routeRequest(req: IncomingMessage): Route {
  if (req.method !== 'POST') throw new HttpError(405);
  if (req.url === '/v1/heartbeat') return { action: 'heartbeat' };
  if (req.url === '/v1/claim') return { action: 'claim' };
  const match = ATTEMPT_PATH.exec(req.url ?? '');
  const id = siteAttemptIdSchema.safeParse(match?.[1]);
  const action = match?.[2];
  if (!id.success || (action !== 'progress' && action !== 'result')) throw new HttpError(404);
  return { action, id: id.data };
}

function credentials(req: IncomingMessage): SiteCredentials {
  const id = siteIdSchema.safeParse(req.headers['x-tabane-site']);
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization ?? '')?.[1];
  return { id: id.success ? id.data : '', token: token ?? '' };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      reject(new HttpError(413));
      return;
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
      else reject(new HttpError(413));
    });
    req.on('end', () => {
      if (bytes <= MAX_BODY_BYTES) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readOperation(req: IncomingMessage, route: Route): Promise<SiteOperation> {
  const contentType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw new HttpError(415);
  const body = await readBody(req);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new HttpError(400);
  }
  switch (route.action) {
    case 'claim':
      return { action: route.action, ...siteClaimSchema.parse(json) };
    case 'heartbeat':
      return { action: route.action, ...siteHeartbeatSchema.parse(json) };
    case 'progress':
      return { action: route.action, id: route.id, ...siteProgressSchema.parse(json) };
    case 'result': {
      const { generation, ...result } = siteResultSchema.parse(json);
      return { action: route.action, id: route.id, generation, result };
    }
  }
}

function respond(res: ServerResponse, status: number, body?: object): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(body ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    ...(status === 405 ? { allow: 'POST' } : {}),
    ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
  });
  res.end(body ? JSON.stringify(body) : undefined);
}

function respondToOperation(res: ServerResponse, reply: SiteOperationReply): void {
  switch (reply.kind) {
    case 'claimed':
      respond(res, 200, reply.claim);
      return;
    case 'ok':
    case 'empty':
      respond(res, 204);
      return;
    case 'unauthorized':
      throw new HttpError(401);
    case 'not-found':
      throw new HttpError(404);
    case 'conflict':
      throw new HttpError(409);
  }
}

function readClaimStatus(options: SiteApiOptions): TabaneStatusOutput | undefined {
  try {
    const status = options.readStatus?.() ?? readTabaneStatus({ quotaSource: options.quotaSource ?? 'local' });
    return tabaneStatusSchema.parse(status);
  } catch {
    options.log?.('tabane-work site serve: could not read quota status');
    return undefined;
  }
}

function claimPolicy(site: SiteRecord | null, options: SiteApiOptions, requestedWorker?: WorkerName): SiteClaimPolicy {
  const hasLabel = site?.workers.some((worker) =>
    (requestedWorker === undefined || requestedWorker === worker) && site.accounts[worker] !== undefined);
  // Load the shared snapshot before taking the SQLite write lock.
  const status = hasLabel ? readClaimStatus(options) : undefined;
  const policy = budgetPolicyForPace(options.pace ?? 'normal');
  return {
    minFreeDiskGB: options.minFreeDiskGB ?? DEFAULT_WORK_LIMITS.minFreeDiskGB,
    maxReviewWaitingPerProject: options.maxReviewWaitingPerProject ?? DEFAULT_WORK_LIMITS.maxReviewWaitingPerProject,
    timeZone: options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    // Each worker/label binds to the same account across sites. Budget blocks without an active
    // 7d or 5h observation, or at either window's hard stop. Pacing slack doesn't gate claims.
    hasQuota: (worker, label, now) => status !== undefined &&
      !evaluateBudget(bindWorkerAccounts(status, { [worker]: label }), now, policy).workers[worker].blocked,
  };
}

export function createSiteApiServer(options: SiteApiOptions): Server {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = now();
    const db = options.openDb();
    try {
      db.siteAttempts.expire(startedAt);
      const route = routeRequest(req);
      const auth = credentials(req);
      if (!db.sites.verifySiteToken(auth.id, auth.token)) {
        db.siteAttempts.audit({ siteId: auth.id || null, action: 'auth_failed' }, startedAt);
        throw new HttpError(401);
      }

      let operation: SiteOperation;
      try {
        operation = await readOperation(req, route);
      } catch (error) {
        if (route.action !== 'heartbeat') {
          db.siteAttempts.audit({ siteId: auth.id, action: `${route.action}_invalid` }, now());
        }
        if (error instanceof z.ZodError) throw new HttpError(400);
        throw error;
      }
      if (operation.action === 'claim') {
        operation = { ...operation, policy: claimPolicy(db.sites.get(auth.id), options, operation.worker) };
      }
      respondToOperation(res, db.siteAttempts.operate(auth, operation, now()));
    } finally {
      db.close();
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      req.resume();
      if (res.headersSent || res.destroyed) return;
      if (error instanceof HttpError) respond(res, error.status, { error: error.message });
      else {
        log('tabane-work site serve: request failed');
        respond(res, 500, { error: ERRORS[500] });
      }
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return server;
}
