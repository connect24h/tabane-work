import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const localConfigSchema = z.object({
  protectedPaths: z.array(z.string().min(1)).default([]),
  defaultDisabledProjects: z.array(z.string().min(1)).default([]),
  manifestsDir: z.string().min(1).optional(),
  timeZone: z.string().min(1).optional(),
  boardOutputPath: z.string().min(1).optional(),
});

export interface LocalConfig {
  readonly protectedPaths: readonly string[];
  readonly defaultDisabledProjects: readonly string[];
  readonly manifestsDir: string | null;
  readonly timeZone: string;
  readonly boardOutputPath: string;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TABANE_WORK_CONFIG) return env.TABANE_WORK_CONFIG;
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'tabane-work', 'config.json');
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TABANE_WORK_STATE_DIR) return env.TABANE_WORK_STATE_DIR;
  const xdg = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(xdg, 'tabane');
}

function envProtectedPaths(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.TABANE_WORK_PROTECTED_PATHS;
  if (!raw) return [];
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function loadLocalConfig(
  configPath: string = defaultConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): LocalConfig {
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const fallbackBoard = join(defaultStateDir(env), 'work.html');
  const fromEnv = envProtectedPaths(env);

  if (!existsSync(configPath)) {
    return {
      protectedPaths: fromEnv,
      defaultDisabledProjects: [],
      manifestsDir: null,
      timeZone: fallbackTz,
      boardOutputPath: fallbackBoard,
    };
  }

  const parsed = localConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf-8')));
  return {
    protectedPaths: [...new Set([...parsed.protectedPaths, ...fromEnv])],
    defaultDisabledProjects: parsed.defaultDisabledProjects,
    manifestsDir: parsed.manifestsDir ?? null,
    timeZone: parsed.timeZone ?? fallbackTz,
    boardOutputPath: parsed.boardOutputPath ?? fallbackBoard,
  };
}
