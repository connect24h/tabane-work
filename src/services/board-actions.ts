import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Lang } from '../config/local-config.ts';
import { ensurePrivateDirectory } from '../store/private-state.ts';
import type { WorkDb } from '../store/work-db.ts';

export const BOARD_ACTIONS = ['approve', 'reject'] as const;
export type BoardAction = (typeof BOARD_ACTIONS)[number];

const KEY_FILE = 'board-actions.key';
const MAX_BODY_BYTES = 8 * 1024;
const MAX_REASON_LENGTH = 500;
const ACTION_PATH = /^\/tasks\/([1-9]\d{0,8})\/(approve|reject)$/;

/** Binds a board button to one task and one action, so a token cannot be replayed on another. */
export function boardActionToken(secret: Buffer, taskId: number, action: BoardAction): string {
  return createHmac('sha256', secret).update(`tabane-work board action v1\0${action}\0${taskId}`).digest('base64url');
}

/**
 * Reads the key that signs board buttons, creating it on first use. The board writer and the
 * server run as separate processes, so the key is published with link(2), which fails rather
 * than replace a key that the other process created first.
 */
export function loadBoardActionsSecret(stateDir: string): Buffer {
  ensurePrivateDirectory(stateDir);
  const path = join(stateDir, KEY_FILE);
  const temporary = join(stateDir, `.${KEY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(temporary, `${randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  const info = lstatSync(path);
  const uid = process.getuid?.();
  if (!info.isFile() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(`Unsafe permissions on ${path}: expected a regular file owned by the current user with mode 0600.`);
  }
  const text = readFileSync(path, 'utf-8').trim();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`The board action key ${path} is malformed.`);
  return Buffer.from(text, 'hex');
}

export interface BoardActionsOptions {
  /** Opens the task database for one request; the server closes it afterwards. */
  readonly openDb: () => WorkDb;
  readonly secret: Buffer;
  /** The only Origin header accepted, such as `https://example.com`. */
  readonly allowedOrigin: string;
  /** Where the browser returns after an action: the board page. */
  readonly returnUrl: string;
  readonly lang: Lang;
  /**
   * Value the reverse proxy adds as X-Tabane-Work-Proxy-Key. Set it when other local users or
   * processes could reach the port, so that only requests through the authenticating proxy count.
   */
  readonly proxyKey?: string | null;
  /** Rebuilds and publishes the board so the result shows at once. */
  readonly refresh: () => void;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

const MESSAGES = {
  en: {
    back: 'Back to the board',
    method: 'Only POST is accepted.',
    notFound: 'Not found.',
    forbidden: 'The request did not come from the board. Reload the board and try again.',
    contentType: 'Expected a form submission.',
    tooLarge: 'The form is too large.',
    noTask: 'The task does not exist.',
    handled: 'The task no longer awaits approval. Someone may have handled it already.',
    needsCli: 'Medium- and high-risk proposals are approved in a terminal: run tabane-work task approve <id> and read the full worker prompt first.',
    failed: 'The action failed. See the server log.',
    defaultReason: 'rejected on the board',
  },
  ja: {
    back: 'ボードに戻る',
    method: 'POST だけを受け付けます。',
    notFound: '見つかりません。',
    forbidden: 'ボードからの送信ではありません。ボードを読み込み直してから押してください。',
    contentType: 'フォームの送信ではありません。',
    tooLarge: 'フォームが大きすぎます。',
    noTask: 'タスクがありません。',
    handled: 'このタスクはもう承認待ちではありません。ほかで処理された可能性があります。',
    needsCli: '中リスクや高リスクの提案は端末で承認してください。tabane-work task approve <id> で、ワーカーに渡す指示の全文を確かめてからです。',
    failed: '処理に失敗しました。サーバーのログを確認してください。',
    defaultReason: 'ボードで却下',
  },
} as const satisfies Record<Lang, Record<string, string>>;

type MessageKey = keyof (typeof MESSAGES)['en'];

class HttpError extends Error {
  readonly status: number;
  readonly key: MessageKey;

  constructor(status: number, key: MessageKey) {
    super(key);
    this.status = status;
    this.key = key;
  }
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const COMMON_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
} as const;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_BODY_BYTES) {
      reject(new HttpError(413, 'tooLarge'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    // Past the limit the rest is drained and dropped, so the client still receives the 413.
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(new HttpError(413, 'tooLarge'));
      else resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
  });
}

/** A failed publish command's error carries its arguments and output; keep the log line short. */
function shortMessage(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/[\p{Cc}]+/gu, ' ');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Keeps the reason on one line and readable in the terminal and on the board. */
function cleanReason(raw: string | null, fallback: string): string {
  const text = (raw ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, (match) => (/[\t\n\r]/.test(match) ? ' ' : '')).replace(/\s+/g, ' ').trim();
  return text === '' ? fallback : [...text].slice(0, MAX_REASON_LENGTH).join('');
}

export function createBoardActionsServer(options: BoardActionsOptions): Server {
  const t = MESSAGES[options.lang];
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));

  function page(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, {
      ...COMMON_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      ...(status === 405 ? { allow: 'POST' } : {}),
    });
    res.end(`<!doctype html><html lang="${options.lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>tabane-work</title><p>${escapeHtml(message)}</p><p><a href="${escapeHtml(options.returnUrl)}">${escapeHtml(t.back)}</a></p></html>`);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') throw new HttpError(405, 'method');
    const match = ACTION_PATH.exec(req.url ?? '');
    if (!match) throw new HttpError(404, 'notFound');
    const taskId = Number(match[1]);
    const action = match[2] as BoardAction;

    const proxyKey = req.headers['x-tabane-work-proxy-key'];
    if (options.proxyKey && (typeof proxyKey !== 'string' || !sameToken(proxyKey, options.proxyKey))) {
      throw new HttpError(403, 'forbidden');
    }
    // Browsers send Origin on every form POST. The Sec-Fetch headers, when present, must describe a
    // same-origin page navigation: the board's form, not a script calling fetch from another app on the origin.
    const fetchSite = req.headers['sec-fetch-site'];
    const fetchMode = req.headers['sec-fetch-mode'];
    if (req.headers.origin !== options.allowedOrigin ||
      (fetchSite !== undefined && fetchSite !== 'same-origin') ||
      (fetchMode !== undefined && fetchMode !== 'navigate')) {
      throw new HttpError(403, 'forbidden');
    }
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') throw new HttpError(415, 'contentType');
    const fields = new URLSearchParams(await readBody(req));
    if (!sameToken(fields.get('token') ?? '', boardActionToken(options.secret, taskId, action))) {
      throw new HttpError(403, 'forbidden');
    }

    const now = (options.now ?? (() => new Date()))();
    const db = options.openDb();
    try {
      const task = db.getTask(taskId);
      if (!task) throw new HttpError(404, 'noTask');
      if (task.status !== 'proposed') throw new HttpError(409, 'handled');
      if (action === 'approve' && task.risk !== 'low') throw new HttpError(403, 'needsCli');
      if (action === 'approve') {
        db.approveTask(taskId, now);
      } else {
        db.rejectTask(taskId, cleanReason(fields.get('reason'), t.defaultReason), now, 'proposed');
      }
    } finally {
      db.close();
    }
    log(`tabane-work serve: ${action} task #${taskId}`);

    try {
      options.refresh();
    } catch (error) {
      log(`tabane-work serve: board rebuild failed: ${shortMessage(error)}`);
    }
    res.writeHead(303, { ...COMMON_HEADERS, location: options.returnUrl, 'content-length': '0' });
    res.end();
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return;
      if (error instanceof HttpError) {
        page(res, error.status, t[error.key]);
        return;
      }
      log(`tabane-work serve: ${shortMessage(error)}`);
      page(res, 500, t.failed);
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return server;
}
