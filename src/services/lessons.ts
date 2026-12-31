import type { Lang } from '../config/local-config.ts';
import type { TaskRecord } from '../store/work-db.ts';

type Outcome = Pick<TaskRecord,
  'id' | 'projectId' | 'kind' | 'status' | 'verificationSummary' | 'reviewStatus' | 'reviewRounds' | 'finishedAt' | 'updatedAt'>;

interface LessonOptions {
  readonly taskId: number;
  readonly now: Date;
  readonly lang: Lang;
  readonly canRunTests: boolean;
}

const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const ADVICE = {
  en: {
    dependencies: 'Check that dependency declarations match the lockfile before editing.',
    verification: 'Run the permitted project checks on the final diff and investigate any failures before handing it over.',
    review: 'Compare the final diff with the request and check that tests cover boundary cases.',
  },
  ja: {
    dependencies: '着手前に依存関係の宣言とロックファイルが一致しているか確認してください。',
    verification: '最終差分に対して許可された検証を実行し、失敗の原因を調べてから提出してください。',
    review: '依頼内容と最終差分を照合し、境界条件をテストでカバーしているか確認してください。',
  },
} as const;

function verificationFailure(task: Outcome): 'dependencies' | 'verification' | null {
  if (task.status !== 'failed') return null;
  // The verifier owns the first heading. Everything after it can contain arbitrary worker output.
  const summary = task.verificationSummary ?? '';
  if (summary.startsWith('dependency preparation failed (')) return 'dependencies';
  if (/^(?:configured verification|lint) failed \(/.test(summary)) return 'verification';
  return null;
}

/** Only fixed, localized advice may cross the boundary from project history into a new prompt. */
export function implementationLessons(
  history: readonly Outcome[],
  projectId: string,
  options: LessonOptions,
): readonly string[] {
  const repeats = { dependencies: new Set<number>(), verification: new Set<number>(), review: new Set<number>() };
  const now = options.now.getTime();
  const recent = (date: string | null) => {
    const age = now - Date.parse(date ?? '');
    return age >= 0 && age <= WINDOW_MS;
  };
  for (const task of history) {
    if (task.id === options.taskId || task.projectId !== projectId || task.kind !== 'implement') continue;
    const kind = verificationFailure(task);
    if (kind && recent(task.finishedAt)) repeats[kind].add(task.id);
    // Rework clears finishedAt and later reviews replace the verdict, but reviewRounds persists.
    if ((task.reviewStatus === 'needs_fix' || task.reviewRounds > 0) && recent(task.updatedAt)) repeats.review.add(task.id);
  }
  const advice = ADVICE[options.lang];
  const lines: string[] = [];
  if (repeats.dependencies.size >= 2) lines.push(advice.dependencies);
  if (options.canRunTests && repeats.verification.size >= 2) lines.push(advice.verification);
  if (repeats.review.size >= 2) lines.push(advice.review);
  return lines;
}
