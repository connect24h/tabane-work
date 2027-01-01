import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { WORKER_NAMES } from '../domain/budget.ts';

export const SITES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*' AND instr(id, char(0)) = 0
  ),
  os TEXT NOT NULL CHECK (os IN ('linux', 'wsl', 'macos')),
  workers_json TEXT NOT NULL CHECK (json_type(workers_json) = 'array' AND json_array_length(workers_json) > 0),
  accounts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(accounts_json) = 'object'),
  projects_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(projects_json) = 'array'),
  free_disk_gb REAL,
  last_seen_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const siteIdSchema = z.string().regex(/^[a-z0-9-]{1,32}$/, 'Site ID must be 1–32 lowercase letters, digits or hyphens');
/**
 * Project IDs a site can serve. Each one becomes the branch `tw/base/<project>`, so the ID must also be a valid
 * git ref component. Site registration and the site runner config share this check.
 */
export const siteProjectIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/)
  .refine((id) => !id.includes('..') && !id.endsWith('.') && !id.endsWith('.lock'));
const siteStatusSchema = z.enum(['active', 'paused']);
const workerSchema = z.enum(WORKER_NAMES);
const siteDetailsSchema = z.object({
  id: siteIdSchema,
  os: z.enum(['linux', 'wsl', 'macos']),
  workers: z.array(workerSchema).min(1).readonly(),
  accounts: z.partialRecord(workerSchema, z.string().min(1)).readonly(),
  projects: z.array(z.string()).readonly(),
});
const addSiteSchema = siteDetailsSchema.extend({
  accounts: siteDetailsSchema.shape.accounts.default({}),
  projects: siteDetailsSchema.shape.projects.default([]),
});
const siteRecordSchema = siteDetailsSchema.extend({
  freeDiskGb: z.number().nullable(),
  lastSeenAt: z.string().nullable(),
  status: siteStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const siteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const tokenHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export type SiteRecord = Readonly<z.infer<typeof siteRecordSchema>>;

const SITE_COLUMNS = `id, os, workers_json, accounts_json, projects_json, free_disk_gb,
  last_seen_at, status, created_at, updated_at`;

function parseJson(value: unknown): unknown {
  return JSON.parse(z.string().parse(value));
}

function mapSite(row: Record<string, unknown>): SiteRecord {
  return siteRecordSchema.parse({
    id: row.id,
    os: row.os,
    workers: parseJson(row.workers_json),
    accounts: parseJson(row.accounts_json),
    projects: parseJson(row.projects_json),
    freeDiskGb: row.free_disk_gb,
    lastSeenAt: row.last_seen_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function assertUsableProjectIds(projects: readonly string[]): void {
  const unusable = projects.filter((id) => !siteProjectIdSchema.safeParse(id).success);
  if (unusable.length === 0) return;
  throw new Error(`Project ID cannot be used on a site: ${unusable.map((id) => JSON.stringify(id)).join(', ')}. `
    + 'Use 1–63 letters, digits, dots, underscores or hyphens, starting with a letter or digit, '
    + 'without "..", a trailing "." or a trailing ".lock".');
}

export class SiteStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  add(input: unknown, now: Date = new Date()): string {
    const site = addSiteSchema.parse(input);
    assertUsableProjectIds(site.projects);
    const projects = JSON.stringify(site.projects);
    const token = randomBytes(32).toString('base64url');
    const timestamp = now.toISOString();
    // The project check and insert share a single SQLite statement.
    const result = this.db.prepare(`
      INSERT INTO sites (id, os, workers_json, accounts_json, projects_json, token_hash, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) AS requested
        WHERE NOT EXISTS (SELECT 1 FROM projects WHERE id = requested.value)
      )
      ON CONFLICT(id) DO NOTHING
    `).run(site.id, site.os, JSON.stringify(site.workers), JSON.stringify(site.accounts),
      projects, hashToken(token).toString('hex'), timestamp, timestamp, projects);
    if (result.changes === 0) {
      if (this.db.prepare('SELECT 1 FROM sites WHERE id = ?').get(site.id)) {
        throw new Error(`Site already exists: ${site.id}`);
      }
      throw new Error('Unknown project in site configuration');
    }
    return token;
  }

  get(id: string): SiteRecord | null {
    const row = this.db.prepare(`SELECT ${SITE_COLUMNS} FROM sites WHERE id = ?`).get(siteIdSchema.parse(id));
    return row ? mapSite(row) : null;
  }

  list(): readonly SiteRecord[] {
    return this.db.prepare(`SELECT ${SITE_COLUMNS} FROM sites ORDER BY id`).all().map(mapSite);
  }

  setStatus(id: string, status: z.infer<typeof siteStatusSchema>, now: Date = new Date()): void {
    const siteId = siteIdSchema.parse(id);
    const result = this.db.prepare('UPDATE sites SET status = ?, updated_at = ? WHERE id = ?')
      .run(siteStatusSchema.parse(status), now.toISOString(), siteId);
    if (result.changes === 0) throw new Error(`Site not found: ${siteId}`);
  }

  remove(id: string): void {
    const siteId = siteIdSchema.parse(id);
    const result = this.db.prepare(`
      DELETE FROM sites WHERE id = ? AND NOT EXISTS (
        SELECT 1 FROM site_attempts WHERE site_id = sites.id AND status = 'running'
      )
    `).run(siteId);
    if (result.changes !== 0) return;
    if (!this.db.prepare('SELECT 1 FROM sites WHERE id = ?').get(siteId)) {
      throw new Error(`Site not found: ${siteId}`);
    }
    throw new Error(`Site ${siteId} has running attempts. Run "site attempt release <attempt-id>" for each one first.`);
  }

  rotateToken(id: string, now: Date = new Date()): string {
    const siteId = siteIdSchema.parse(id);
    const token = randomBytes(32).toString('base64url');
    const result = this.db.prepare('UPDATE sites SET token_hash = ?, updated_at = ? WHERE id = ?')
      .run(hashToken(token).toString('hex'), now.toISOString(), siteId);
    if (result.changes === 0) throw new Error(`Site not found: ${siteId}`);
    return token;
  }

  verifySiteToken(id: string, token: string): boolean {
    if (!siteIdSchema.safeParse(id).success || !siteTokenSchema.safeParse(token).success) return false;
    const row = this.db.prepare('SELECT token_hash FROM sites WHERE id = ? AND status = ?').get(id, 'active');
    const stored = tokenHashSchema.safeParse(row?.token_hash);
    return stored.success && timingSafeEqual(hashToken(token), Buffer.from(stored.data, 'hex'));
  }
}
