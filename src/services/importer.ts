import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseProjectManifestYaml } from '../domain/autonomy.ts';
import type { ProjectRecord, WorkDb } from '../store/work-db.ts';

export interface ImportOptions {
  readonly disabledIds?: ReadonlySet<string>;
  readonly protectedPaths?: readonly string[];
}

export function importPlatformManifests(
  db: WorkDb,
  manifestsDir: string,
  options: ImportOptions = {},
): readonly ProjectRecord[] {
  if (!existsSync(manifestsDir)) {
    throw new Error(`Manifests directory not found: ${manifestsDir}`);
  }
  const disabledIds = options.disabledIds ?? new Set<string>();
  const protectedPaths = options.protectedPaths ?? [];
  const files = readdirSync(manifestsDir)
    .filter((file) => file.endsWith('.yaml') || file.endsWith('.yml'))
    .sort();

  const imported: ProjectRecord[] = [];
  for (const file of files) {
    const fullPath = join(manifestsDir, file);
    const manifest = parseProjectManifestYaml(readFileSync(fullPath, 'utf-8'), protectedPaths);
    const existing = db.getProject(manifest.id);
    const enabled = existing ? existing.enabled : !disabledIds.has(manifest.id);
    const record = db.upsertProject({
      id: manifest.id,
      repoPath: manifest.repoPath,
      defaultBranch: manifest.defaultBranch,
      priority: existing?.priority ?? manifest.priority,
      concurrency: manifest.concurrency,
      testCommand: (existing?.repoPath === manifest.repoPath ? existing.testCommand : null) ?? manifest.testCommand,
      lintCommand: (existing?.repoPath === manifest.repoPath ? existing.lintCommand : null) ?? manifest.lintCommand,
      slackChannel: manifest.slackChannel,
      quietHours: manifest.quietHours,
      autonomy: manifest.autonomy,
      enabled,
      sourceManifest: fullPath,
    });
    imported.push(record);
  }
  return imported;
}
