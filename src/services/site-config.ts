import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { assertSafeRepoPath } from '../domain/autonomy.ts';
import { siteIdSchema, siteTokenSchema } from '../store/sites.ts';

export const SITE_TOKEN_ENV = 'TABANE_WORK_SITE_TOKEN';

const baseUrlSchema = z.url().transform((value) => new URL(value)).refine((url) => {
  const httpLoopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  return (url.protocol === 'https:' || httpLoopback) && url.pathname === '/'
    && !url.username && !url.password && !url.search && !url.hash;
}).transform((url) => url.origin);

const projectIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/)
  .refine((id) => !id.includes('..') && !id.endsWith('.') && !id.endsWith('.lock'));
const pathSchema = z.string().min(1).regex(/^[^\p{Cc}]+$/u);
const projectSchema = z.strictObject({
  repoPath: pathSchema,
  testCommand: z.tuple([pathSchema], z.string().refine((arg) => !arg.includes('\0'))),
});
const configSchema = z.strictObject({
  baseUrl: baseUrlSchema,
  siteId: siteIdSchema,
  worker: z.enum(['codex', 'claude']),
  tokenFile: pathSchema.optional(),
  workDir: pathSchema.optional(),
  projects: z.record(projectIdSchema, projectSchema).refine((projects) => Object.keys(projects).length > 0),
});

export type SiteProject = z.infer<typeof projectSchema>;
export type SiteRunConfig = Omit<z.infer<typeof configSchema>, 'tokenFile' | 'projects' | 'workDir'> & {
  readonly token: string;
  /** Where checkouts are created and free disk is measured; the system temp directory when unset. */
  readonly workDir: string;
  readonly projects: ReadonlyMap<string, SiteProject>;
};

export function defaultSiteConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'tabane-work', 'site.json');
}

function readConfig(path: string): z.infer<typeof configSchema> {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Could not read the site runner JSON config.');
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error('Invalid site runner config. Expected baseUrl, siteId, worker and projects, with optional tokenFile and workDir.');
  }
  return parsed.data;
}

function readTokenFile(path: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 1024) throw new Error();
      return readFileSync(fd, 'utf8').trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Site token file must be a readable regular file with mode 0600.');
  }
}

export function loadSiteRunConfig(
  path: string = defaultSiteConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
  protectedPaths: readonly string[] = [],
): SiteRunConfig {
  const { tokenFile, workDir, projects, ...config } = readConfig(path);
  const directory = dirname(resolve(path));
  const token = siteTokenSchema.safeParse(tokenFile === undefined
    ? env[SITE_TOKEN_ENV] : readTokenFile(resolve(directory, tokenFile)));
  if (!token.success) throw new Error('Missing or invalid site token. Set TABANE_WORK_SITE_TOKEN or tokenFile.');

  const mappings = new Map<string, SiteProject>();
  for (const [id, project] of Object.entries(projects)) {
    try {
      mappings.set(id, { ...project, repoPath: assertSafeRepoPath(resolve(directory, project.repoPath), protectedPaths) });
    } catch {
      throw new Error('Invalid or protected site project repository path.');
    }
  }
  return {
    ...config, token: token.data, projects: mappings,
    workDir: workDir === undefined ? tmpdir() : existingDirectory(resolve(directory, workDir)),
  };
}

function existingDirectory(path: string): string {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Site workDir must be an existing directory.');
  }
  return path;
}
