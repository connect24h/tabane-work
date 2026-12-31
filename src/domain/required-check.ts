import { z } from 'zod';
import type { ProjectRecord } from '../store/work-db.ts';

export const requiredCheckSchema = z.enum(['test', 'lint', 'both']);
export type RequiredCheck = z.infer<typeof requiredCheckSchema>;

/** The task can select existing project checks, never supply executable text. */
export function checkBlocker(project: ProjectRecord, check: RequiredCheck): string | null {
  if (project.siteOnly) return 'required checks need a local project';
  if (project.autonomy.edit_worktree !== 'auto') return 'required checks need edit_worktree: auto';
  if (project.autonomy.run_tests !== 'auto') return 'required checks need run_tests: auto';
  if (check !== 'lint' && !project.testCommand?.trim()) return 'required test command is missing';
  if (check !== 'test' && !project.lintCommand?.trim()) return 'required lint command is missing';
  return null;
}
