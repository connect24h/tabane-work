import type { z } from 'zod';
import {
  siteClaimReplySchema, siteClaimSchema, siteHeartbeatSchema, siteProgressSchema, siteResultSchema,
  type SiteClaim,
} from '../store/site-attempts.ts';
import { BYTES_PER_GB, measureFreeDisk } from './limits.ts';
import type { SiteRunConfig } from './site-config.ts';

const REQUEST_TIMEOUT_MS = 10_000;

export type AttemptResult = Omit<z.input<typeof siteResultSchema>, 'generation'>;

export class SiteRequestError extends Error {
  readonly status: number | undefined;

  constructor(path: string, status?: number) {
    super(status === undefined
      ? `Site API request failed (${path}).`
      : `Site API returned HTTP ${status} (${path}).`);
    this.status = status;
  }

  get retryable(): boolean {
    const { status } = this;
    return status === undefined || status === 408 || status === 429 || (status >= 500 && status < 600);
  }
}

interface SiteRequest {
  readonly path: string;
  readonly body: object;
  readonly signal: AbortSignal;
  readonly statuses: readonly number[];
}

async function post(config: SiteRunConfig, request: SiteRequest): Promise<Response> {
  const { path, body, signal, statuses } = request;
  let response: Response;
  try {
    response = await fetch(new URL(path, config.baseUrl), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json', authorization: `Bearer ${config.token}`, 'x-tabane-site': config.siteId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    throw new SiteRequestError(path);
  }
  if (!statuses.includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new SiteRequestError(path, response.status);
  }
  return response;
}

async function parseClaim(response: Response): Promise<SiteClaim | null> {
  if (response.status === 204) return null;
  const body = await response.text().catch(() => { throw new SiteRequestError('/v1/claim'); });
  try {
    const json: unknown = JSON.parse(body);
    const parsed = siteClaimReplySchema.safeParse(json);
    if (parsed.success) return parsed.data;
  } catch {
    // The response can contain untrusted text, including echoed credentials.
  }
  throw new Error('Invalid site claim response.');
}

export function createSiteClient(config: SiteRunConfig) {
  return {
    async heartbeat(signal: AbortSignal): Promise<void> {
      const reading = measureFreeDisk(config.workDir);
      const freeDiskGb = 'freeBytes' in reading ? reading.freeBytes / BYTES_PER_GB : null;
      await post(config, {
        path: '/v1/heartbeat', body: siteHeartbeatSchema.parse({ freeDiskGb, worker: config.worker }),
        signal, statuses: [204],
      });
    },
    async claim(signal: AbortSignal): Promise<SiteClaim | null> {
      const claim = await parseClaim(await post(config, {
        path: '/v1/claim', body: siteClaimSchema.parse({ worker: config.worker }), signal, statuses: [200, 204],
      }));
      const assigned = claim?.task.assignedWorker;
      if (assigned != null && assigned !== config.worker) throw new Error('Site task is assigned to a different worker.');
      return claim;
    },
    async progress(attempt: SiteClaim['attempt'], note: string, signal: AbortSignal): Promise<void> {
      await post(config, {
        path: `/v1/attempts/${attempt.id}/progress`,
        body: siteProgressSchema.parse({ generation: attempt.generation, note }), signal, statuses: [204],
      });
    },
    async result(attempt: SiteClaim['attempt'], result: AttemptResult, signal: AbortSignal): Promise<void> {
      await post(config, {
        path: `/v1/attempts/${attempt.id}/result`,
        body: siteResultSchema.parse({ ...result, generation: attempt.generation }), signal, statuses: [204],
      });
    },
  };
}
