import { z } from 'zod';
import type { Lang } from '../config/local-config.ts';

const env = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const count = z.int().nonnegative();
const displayName = z.string().min(1).max(48).regex(/^[^\p{Cc}]+$/u);
const taskText = z.object({ title: z.string().max(201), summary: z.string().max(361) });
const trace = z.object({
  rows: z.array(z.object({ taskId: count })).max(16000),
  tasks: z.record(z.string().regex(/^(0|[1-9][0-9]*)$/), taskText).optional(),
});
const identity = z.object({ local: env, displayName: displayName.optional() });
const project = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  done: count,
  failed: count,
  rejected: count,
  waiting: z.object({ merge: count, proposals: count, attention: count }),
});
const document = z.object({
  local: env,
  displayName: displayName.optional(),
  snapshots: z
    .array(
      z.object({
        env,
        results: z.object({
          generatedAt: z.iso.datetime({ offset: true }),
          days: count,
          projects: z.array(project).max(100),
          displayName: displayName.optional(),
          trace: trace.optional(),
        }),
      }),
    )
    .max(64),
});

export function environmentIdentity(input: unknown): { local: string; displayName?: string } {
  const { local, displayName } = identity.parse(input);
  return { local, ...(displayName ? { displayName } : {}) };
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function environmentLabel(envId: string, name?: string): string {
  return name ? `${escapeHtml(name)} (${envId})` : envId;
}

export function stratumTaskLink(links: readonly { href: string }[]): string | undefined {
  return links.find(({ href }) => /(?:^|\/)stratum\.html$/.test(href))?.href;
}

export function taskIdentity(envId: string, taskId: number, stratumHref?: string): string {
  const id = `${envId}:${taskId}`;
  return stratumHref
    ? `<a href="${escapeHtml(stratumHref)}#task-${id}">${id}</a>`
    : id;
}

function renderTasks(envId: string, results: z.infer<typeof document>['snapshots'][number]['results'], lang: Lang, stratumHref?: string): string {
  const ids = [...new Set(results.trace?.rows.map(({ taskId }) => taskId) ?? [])].sort((a, b) => a - b);
  if (!ids.length) return '';
  const items = ids.map((id) => {
    const detail = results.trace?.tasks?.[String(id)];
    return `<li>${taskIdentity(envId, id, stratumHref)}${detail ? ` <strong>${escapeHtml(detail.title)}</strong><span class="sub">${escapeHtml(detail.summary)}</span>` : ''}</li>`;
  }).join('');
  return `<details class="env-tasks"><summary>${lang === 'ja' ? '履歴にあるタスク' : 'Tasks in history'} (${ids.length})</summary><ul>${items}</ul></details>`;
}

type Snapshot = z.infer<typeof document>['snapshots'][number];

/** Validated shared results, for callers that lay the environments out themselves. */
export function environmentSnapshots(input: unknown): z.infer<typeof document> {
  const parsed = document.safeParse(input);
  if (!parsed.success) throw new Error('Invalid work-results export');
  return parsed.data;
}

/** One row per project and one column per environment, so a reader sees where each project is developed. */
function renderProjectMatrix(snapshots: readonly Snapshot[], local: string, localName: string | undefined, ja: boolean): string {
  // The local environment comes first, then the others in the order they were shared.
  const ordered = [...snapshots].sort((a, b) => Number(b.env === local) - Number(a.env === local));
  const ids = [...new Set(ordered.flatMap(({ results }) => results.projects.map((p) => p.id)))];
  if (!ids.length) return '';
  const head = ordered
    .map(({ env, results }) => `<th scope="col">${environmentLabel(env, env === local ? localName : results.displayName)}${
      env === local ? ` <span class="badge good">${ja ? 'この環境' : 'this environment'}</span>` : ''}</th>`)
    .join('');
  const rows = ids.map((id) => {
    const cells = ordered.map(({ results }) => {
      const project = results.projects.find((p) => p.id === id);
      if (!project) return '<td class="none">—</td>';
      return `<td>${project.done}${project.failed ? ` <span class="badge bad">${ja ? '失敗' : 'failed'} ${project.failed}</span>` : ''}</td>`;
    });
    const count = ordered.filter(({ results }) => results.projects.some((p) => p.id === id)).length;
    return `<tr><th scope="row">${escapeHtml(id)}</th>${cells.join('')}<td>${count}</td></tr>`;
  });
  return `<h3 id="env-matrix-heading">${ja ? 'プロジェクトと開発環境' : 'Projects and their environments'}</h3>
    <p>${ja
      ? '数字は各環境の集計期間に完了したタスクの件数です。— はその環境で扱っていないプロジェクトです。'
      : 'Numbers are tasks done in each environment\'s period. — marks a project the environment does not work on.'}</p>
    <div class="board-scroll env-matrix" role="region" aria-labelledby="env-matrix-heading" tabindex="0"><table><thead><tr><th scope="col">${
      ja ? 'プロジェクト' : 'Project'}</th>${head}<th scope="col">${ja ? '環境数' : 'Environments'}</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

/** Render only validated names, dates and counts. No actions are available on imported tasks. */
export function renderEnvironments(input: unknown, lang: Lang, stratumHref?: string): string {
  const parsed = document.safeParse(input);
  if (!parsed.success) throw new Error('Invalid work-results export');
  const { local, displayName: localName, snapshots } = parsed.data;
  if (new Set(snapshots.map((s) => s.env)).size !== snapshots.length)
    throw new Error('Duplicate environment');
  const ja = lang === 'ja';
  if (!snapshots.length)
    return `<section class="meta">${environmentLabel(local, localName)} · ${ja ? '共有された集計はありません。' : 'No shared results yet.'}</section>`;
  const headers = ja
    ? ['プロジェクト', '完了', '失敗', '却下', 'マージ待ち', '提案', '要確認']
    : ['Project', 'Done', 'Failed', 'Rejected', 'Merge', 'Proposals', 'Attention'];
  const cards = snapshots.map(({ env, results }, index) => {
    const rows = results.projects
      .map(
        (p) =>
          `<tr><th scope="row">${escapeHtml(p.id)}</th>${[
            p.done,
            p.failed,
            p.rejected,
            p.waiting.merge,
            p.waiting.proposals,
            p.waiting.attention,
          ]
            .map((n) => `<td>${n}</td>`)
            .join('')}</tr>`,
      )
      .join('');
    const done = results.projects.reduce((n, p) => n + p.done, 0);
    const failed = results.projects.reduce((n, p) => n + p.failed, 0);
    const updated = new Date(results.generatedAt).toISOString().slice(0, 16).replace('T', ' ');
    return `<article class="env-${index}"><details${results.projects.length > 4 || snapshots.length > 4 ? '' : ' open'}>
      <summary><strong>${environmentLabel(env, env === local ? localName : results.displayName)}</strong> · ${results.days}${ja ? '日間' : ' days'}
      <span class="badge good">${headers[1]} ${done}</span> <span class="badge ${failed ? 'bad' : 'off'}">${headers[2]} ${failed}</span>
      <small>${updated} UTC</small></summary>
      <div class="board-scroll" tabindex="0"><table><thead><tr>${headers
        .map((h) => `<th scope="col">${h}</th>`)
        .join('')}</tr></thead><tbody>${rows}</tbody></table></div>${renderTasks(env, results, lang, stratumHref)}</details></article>`;
  });
  const choices = snapshots
    .map(({ env, results }, i) => `<input type="radio" name="env" id="env-${i}"><label for="env-${i}">${environmentLabel(env, env === local ? localName : results.displayName)}</label>`)
    .join('');
  const rules = snapshots
    .map((_, i) => `#env-${i}:checked ~ .env-grid article:not(.env-${i}){display:none}`)
    .join('');
  return `<section class="environments"><h2>${ja ? '環境別の作業結果' : 'Results by environment'}</h2>
    <p>${ja ? '以下の集計は閲覧専用です。操作対象はこの環境に限ります。' : 'Read-only summaries. Actions only affect the local environment.'} ${environmentLabel(local, localName)}</p>
    ${renderProjectMatrix(snapshots, local, localName, ja)}
    <style>${rules}</style><input type="radio" name="env" id="env-all" checked><label for="env-all">${ja ? '全環境' : 'All'}</label>
    ${choices}<div class="env-grid">${cards.join('')}</div></section>`;
}
