import type { BoardLink } from '../config/local-config.ts';
import type { BudgetSummary, WorkerBudget } from '../domain/budget.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';

export interface BoardInput {
  readonly budget: BudgetSummary;
  readonly projects: readonly ProjectRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly generatedAt: Date;
  readonly timeZone: string;
  readonly links: readonly BoardLink[];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

function renderBoardLinks(links: readonly BoardLink[]): string {
  if (links.length === 0) return '';
  const anchors = links.map(({ href, label }) => `<a class="pill" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`);
  return `<nav aria-label="ダッシュボード">${anchors.join('')}</nav>`;
}

function renderWorkerCard(w: WorkerBudget): string {
  const usage = w.usedPercent ?? w.fiveHourUsedPercent;
  const shortOnly = w.usedPercent === null && w.fiveHourUsedPercent !== null;
  const pct = Math.min(100, Math.max(0, usage ?? 0));
  const used = usage === null ? '—' : `${usage}%`;
  const remaining = usage === null ? '—' : `${Number((100 - pct).toFixed(1))}%`;
  const targetPct = Math.min(100, Math.max(0, w.targetPercent));
  const statusClass = !w.available ? 'off' : w.blocked ? 'bad' : w.slack >= 20 ? 'good' : 'warn';
  const status = !w.available ? '未観測' : w.blocked ? '停止' :
    w.recommendedConcurrency === 0 ? '余力なし' : `並列 ${w.recommendedConcurrency}`;
  const account = w.accountCount > 1 || w.activeAccountLabel !== null
    ? `<div class="account"><span class="pill">${w.accountCount}アカウント${w.activeAccountLabel === null ? '' : ` · 選択: ${escapeHtml(w.activeAccountLabel)}`}</span></div>`
    : '';
  const targetMark = shortOnly ? '' : `<div class="mark" style="left:${targetPct}%"></div>`;
  const fiveHour =
    w.fiveHourUsedPercent === null || (shortOnly && w.fiveHourMinutesLeft === null)
      ? ''
      : `<div class="meta">5時間枠${shortOnly ? '' : ` 使用 ${w.fiveHourUsedPercent}%`} · 残り ${w.fiveHourMinutesLeft ?? '?'}分${w.fiveHourUrgency ? ' · 優先消化' : ''}</div>`;

  return `<article class="card">
    <div class="row"><h3>${escapeHtml(w.worker)}</h3><span class="pill ${statusClass}">${status}</span></div>
    ${account}
    <div class="quota">
      <div><div class="meta">${shortOnly ? '5時間枠' : '7日枠'}の残り</div><strong class="remaining">${remaining}</strong></div>
      <div class="meta usage">使用 ${used}<br>${shortOnly ? '7日' : ''}目標 ${w.targetPercent}%</div>
    </div>
    <div class="bar" aria-hidden="true"><div class="fill" style="width:${pct}%"></div>${targetMark}</div>
    <div class="meta">${escapeHtml(w.reason)}</div>
    ${fiveHour}
  </article>`;
}

function renderProjectRow(project: ProjectRecord, input: BoardInput): string {
  const mine = input.tasks.filter((t) => t.projectId === project.id);
  const count = (status: string): number => mine.filter((t) => t.status === status).length;
  const focused = project.focusedUntil ? new Date(project.focusedUntil) : null;
  const focusLabel = focused && focused > input.generatedAt
    ? `<div class="sub">フォーカス中 · ${escapeHtml(formatTime(focused, input.timeZone))} まで</div>`
    : '';
  return `<tr>
    <td><strong>${escapeHtml(project.id)}</strong><div class="sub">${escapeHtml(project.repoPath)}</div></td>
    <td><span class="pill ${project.enabled ? 'on' : 'off'}">${project.enabled ? '有効' : '一時停止'}</span>${focusLabel}</td>
    <td class="nowrap">${project.priority}</td>
    <td class="nowrap">${project.concurrency}</td>
    <td class="nowrap">${count('running')}</td>
    <td class="nowrap">${count('ready')}</td>
    <td class="nowrap">${count('review')}</td>
    <td class="nowrap">${count('proposed')}</td>
  </tr>`;
}

/** Approval sends the full request to a worker, so show all of it next to the approve command. */
function approvalRequest(task: TaskRecord): string {
  if ((task.status !== 'proposed' && task.status !== 'failed') || !task.description) return '';
  return `<div class="task-request sub">${escapeHtml(task.description)}</div>`;
}

function renderTaskRow(task: TaskRecord): string {
  const cmd =
    task.status === 'proposed'
      ? `tabane-work task approve ${task.id}`
      : task.status === 'review' && task.pardevRun && task.pardevTask
        ? `pardev diff ${task.pardevRun} ${task.pardevTask}`
        : '';
  return `<tr>
    <td class="nowrap">#${task.id}</td>
    <td class="nowrap">${escapeHtml(task.projectId)}</td>
    <td class="nowrap"><span class="pill">${escapeHtml(task.status)}</span></td>
    <td><strong>${escapeHtml(task.title)}</strong>${approvalRequest(task)}${task.verificationSummary ? `<div class="sub">${escapeHtml(task.verificationSummary)}</div>` : ''}</td>
    <td class="nowrap">${escapeHtml(task.category)} / ${escapeHtml(task.risk)}</td>
    <td class="nowrap">${escapeHtml(task.assignedWorker ?? task.preferredWorker ?? 'auto')}</td>
    <td><span class="pill">${escapeHtml(task.reviewStatus)}</span>
      ${task.reviewWorker ? `<div class="sub">${escapeHtml(task.reviewWorker)}</div>` : ''}
      ${task.reviewNotes ? `<div class="review-notes sub">${escapeHtml(task.reviewNotes)}</div>` : ''}
    </td>
    <td>${cmd ? `<code>${escapeHtml(cmd)}</code>` : '—'}</td>
  </tr>`;
}

const BOARD_STYLE = `<style>
  :root {
    color-scheme:dark;
    --bg:#09090b; --surface:#111116; --surface-2:#18181f; --border:#27272a;
    --text:#f4f4f5; --muted:#a1a1aa; --faint:#71717a; --accent:#6366f1;
    --good:#22c55e; --warn:#f59e0b; --bad:#ef4444;
  }
  @media (prefers-color-scheme: light) {
    :root {
      color-scheme:light;
      --bg:#fafafa; --surface:#fff; --surface-2:#f4f4f5; --border:#e4e4e7;
      --text:#18181b; --muted:#52525b; --faint:#71717a; --accent:#4f46e5;
      --good:#166534; --warn:#92400e; --bad:#b91c1c;
    }
  }
  *,*::before,*::after { box-sizing:border-box; }
  body { margin:0; font:14px/1.6 system-ui,sans-serif; font-variant-numeric:tabular-nums; background:var(--bg); color:var(--text); }
  header { position:sticky; top:0; z-index:1; background:var(--bg); background:color-mix(in srgb,var(--bg) 88%,transparent); backdrop-filter: blur(8px); border-bottom:1px solid var(--border); }
  .header-inner,main { max-width:1160px; margin:0 auto; padding-inline:clamp(16px,4vw,32px); }
  .header-inner { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px 16px; padding-block:12px; }
  main { display:grid; gap:28px; padding-block:24px 48px; }
  section { min-width:0; }
  nav { display:flex; gap:6px; flex-wrap:wrap; min-width:0; max-width:100%; }
  nav a { color:var(--text); text-decoration:none; }
  nav a:hover { border-color:var(--accent); }
  :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  h1,h2,h3 { margin:0; font-weight:650; }
  h1 { font-size:20px; letter-spacing:-.02em; }
  h2 { font-size:17px; margin-bottom:10px; }
  h3 { font-size:16px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:12px; }
  .card { min-width:0; background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:16px; }
  .row,.quota { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; }
  .account { margin-top:8px; }
  .quota { align-items:end; margin-top:12px; }
  .remaining { display:block; font-size:clamp(26px,4vw,34px); line-height:1.15; letter-spacing:-.04em; }
  .usage { text-align:end; }
  .bar { position:relative; height:6px; background:var(--surface-2); border-radius:4px; overflow:hidden; margin:12px 0; }
  .fill { height:100%; background:var(--accent); border-radius:inherit; }
  .mark { position:absolute; top:0; bottom:0; width:1px; background:var(--faint); transform:translateX(-1px); }
  .meta,.sub { color:var(--muted); font-size:12px; }
  .review-notes,.task-request { white-space:pre-wrap; }
  .pill { display:inline-block; max-width:100%; white-space:nowrap; font-size:12px; padding:2px 8px; border:1px solid var(--border); border-radius:999px; background:var(--surface-2); }
  nav .pill { padding:6px 11px; }
  .pill.on,.pill.good { color:var(--good); }
  .pill.warn { color:var(--warn); }
  .pill.bad { color:var(--bad); }
  .pill.off { color:var(--muted); }
  .scroll-x { max-width:100%; overflow-x:auto; border:1px solid var(--border); border-radius:10px; background:var(--surface); }
  table { width:100%; min-width:42rem; border-collapse:collapse; }
  th,td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--border); vertical-align:top; }
  th { white-space:nowrap; font-size:12px; color:var(--muted); background:var(--surface-2); }
  td { max-width:20rem; overflow-wrap:anywhere; }
  .nowrap { white-space:nowrap; }
  tbody tr:last-child td { border-bottom:0; }
  code { font-family:ui-monospace,monospace; font-size:12px; background:var(--surface-2); padding:2px 6px; border-radius:4px; }
  @media (max-width:600px) {
    nav { flex-wrap:nowrap; overflow-x:auto; padding:3px; margin:-3px; }
    nav .pill { flex:none; }
  }
</style>`;

export function renderWorkBoard(input: BoardInput): string {
  const workers = [input.budget.workers.claude, input.budget.workers.codex, input.budget.workers.agy];
  const activeTasks = input.tasks.filter((t) => t.status !== 'done' && t.status !== 'rejected');

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>tabane-work · プロジェクトとタスク管理</title>
${BOARD_STYLE}
</head>
<body>
<header>
  <div class="header-inner">
    <div>
      <h1>tabane-work</h1>
      <div class="meta">${escapeHtml(formatTime(input.generatedAt, input.timeZone))} 生成 · モード: <strong>${escapeHtml(input.budget.mode)}</strong> · 推奨並列計: ${input.budget.totalConcurrency}</div>
    </div>
    ${renderBoardLinks(input.links)}
  </div>
</header>

<main>
  <section>
    <h2>95% 目標ペーシング状況</h2>
    <div class="grid">${workers.map(renderWorkerCard).join('')}</div>
  </section>

  <section>
    <h2 id="projects-heading">プロジェクト一覧 (${input.projects.length})</h2>
    <div class="scroll-x" role="region" aria-labelledby="projects-heading" tabindex="0">
      <table>
      <thead><tr><th>プロジェクト</th><th>状態</th><th>優先度</th><th>並列</th><th>実行中</th><th>待機</th><th>レビュー</th><th>提案</th></tr></thead>
      <tbody>${input.projects.length > 0 ? input.projects.map((p) => renderProjectRow(p, input)).join('') : '<tr><td colspan="9" class="meta">プロジェクト未登録</td></tr>'}</tbody>
      </table>
    </div>
  </section>

  <section>
    <h2 id="tasks-heading">アクティブ・レビュー待ち・提案タスク (${activeTasks.length})</h2>
    <div class="scroll-x" role="region" aria-labelledby="tasks-heading" tabindex="0">
      <table>
      <thead><tr><th>ID</th><th>プロジェクト</th><th>状態</th><th>タイトル</th><th>分類 / リスク</th><th>Worker</th><th>クロスレビュー</th><th>次の操作</th></tr></thead>
      <tbody>${activeTasks.length > 0 ? activeTasks.map(renderTaskRow).join('') : '<tr><td colspan="8" class="meta">待機中・提案中のタスクはありません</td></tr>'}</tbody>
      </table>
    </div>
  </section>
</main>
</body>
</html>`;
}
