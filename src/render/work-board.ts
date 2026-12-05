import type { BudgetSummary, WorkerBudget } from '../domain/budget.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';

export interface BoardInput {
  readonly budget: BudgetSummary;
  readonly projects: readonly ProjectRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly generatedAt: Date;
  readonly timeZone: string;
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

function renderWorkerCard(w: WorkerBudget): string {
  const used = w.usedPercent === null ? '—' : `${w.usedPercent}%`;
  const pct = w.usedPercent === null ? 0 : Math.min(100, Math.max(0, w.usedPercent));
  const targetPct = Math.min(100, Math.max(0, w.targetPercent));
  const statusClass = w.blocked ? 'bad' : w.slack >= 20 ? 'good' : 'warn';
  const fiveHour =
    w.fiveHourUsedPercent === null
      ? ''
      : `<div class="meta">5時間枠: ${w.fiveHourUsedPercent}% (残 ${w.fiveHourMinutesLeft ?? '?'}分${w.fiveHourUrgency ? ' · 優先消化' : ''})</div>`;

  return `<article class="card ${statusClass}">
    <div class="row"><strong>${escapeHtml(w.worker)}</strong><span class="pill">${w.blocked ? '停止' : `並列 ${w.recommendedConcurrency}`}</span></div>
    <div class="big">${used} <small>/ 目標 ${w.targetPercent}%</small></div>
    <div class="bar"><div class="fill" style="width:${pct}%"></div><div class="mark" style="left:${targetPct}%"></div></div>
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
    <td>${project.priority}</td>
    <td>${project.concurrency}</td>
    <td>${count('running')}</td>
    <td>${count('ready')}</td>
    <td>${count('review')}</td>
    <td>${count('proposed')}</td>
    <td>${escapeHtml(project.autonomy.auto_promote_low_risk)}</td>
  </tr>`;
}

function renderTaskRow(task: TaskRecord): string {
  const cmd =
    task.status === 'proposed'
      ? `tabane task approve ${task.id}`
      : task.status === 'review' && task.pardevRun && task.pardevTask
        ? `pardev diff ${task.pardevRun} ${task.pardevTask}`
        : '';
  return `<tr>
    <td>#${task.id}</td>
    <td>${escapeHtml(task.projectId)}</td>
    <td><span class="pill">${escapeHtml(task.status)}</span></td>
    <td><strong>${escapeHtml(task.title)}</strong>${task.verificationSummary ? `<div class="sub">${escapeHtml(task.verificationSummary)}</div>` : ''}</td>
    <td>${escapeHtml(task.category)} / ${escapeHtml(task.risk)}</td>
    <td>${escapeHtml(task.assignedWorker ?? task.preferredWorker ?? 'auto')}</td>
    <td><span class="pill">${escapeHtml(task.reviewStatus)}</span>
      ${task.reviewWorker ? `<div class="sub">${escapeHtml(task.reviewWorker)}</div>` : ''}
      ${task.reviewNotes ? `<div class="review-notes sub">${escapeHtml(task.reviewNotes)}</div>` : ''}
    </td>
    <td>${cmd ? `<code>${escapeHtml(cmd)}</code>` : '—'}</td>
  </tr>`;
}

const BOARD_STYLE = `<style>
  :root { --bg:#0f1419; --card:#171e26; --line:#273240; --fg:#e6edf3; --muted:#93a1b1; --good:#2ea043; --warn:#d29922; --bad:#f85149; --accent:#58a6ff; }
  body { margin:0; font:14px/1.6 system-ui,sans-serif; background:var(--bg); color:var(--fg); }
  main { max-width:1160px; margin:0 auto; padding:24px 16px 48px; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:20px; border-bottom:1px solid var(--line); padding-bottom:12px; }
  a { color:var(--accent); text-decoration:none; }
  h1,h2 { margin:0 0 12px; font-weight:600; }
  h2 { margin-top:28px; font-size:17px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .card.bad { border-color:var(--bad); }
  .row { display:flex; justify-content:space-between; align-items:center; }
  .big { font-size:24px; font-weight:700; margin:6px 0; }
  .big small { font-size:13px; color:var(--muted); font-weight:400; }
  .bar { position:relative; height:8px; background:#25303d; border-radius:4px; overflow:hidden; margin:8px 0; }
  .fill { height:100%; background:var(--accent); }
  .mark { position:absolute; top:0; bottom:0; width:2px; background:#fff; opacity:.7; }
  .meta,.sub { color:var(--muted); font-size:12px; }
  .review-notes { white-space:pre-wrap; overflow-wrap:anywhere; }
  .pill { font-size:12px; padding:2px 8px; border-radius:999px; background:#233040; }
  .pill.on { background:rgba(46,160,67,.2); color:#7ee787; }
  .pill.off { background:rgba(147,161,177,.15); color:var(--muted); }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  th,td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; color:var(--muted); background:#131a21; }
  code { font-family:ui-monospace,monospace; font-size:12px; background:#10161d; padding:2px 6px; border-radius:4px; }
</style>`;

export function renderWorkBoard(input: BoardInput): string {
  const workers = [input.budget.workers.claude, input.budget.workers.codex, input.budget.workers.agy];
  const activeTasks = input.tasks.filter((t) => t.status !== 'done' && t.status !== 'rejected');

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>tabane-work · プロジェクトとタスク管理</title>
${BOARD_STYLE}
</head>
<body>
<main>
  <header>
    <div>
      <h1>tabane-work</h1>
      <div class="meta">${escapeHtml(formatTime(input.generatedAt, input.timeZone))} 生成 · モード: <strong>${escapeHtml(input.budget.mode)}</strong> · 推奨並列計: ${input.budget.totalConcurrency}</div>
    </div>
    <nav><a href="./">← 使用量ダッシュボード (tabane)</a></nav>
  </header>

  <section>
    <h2>95% 目標ペーシング状況</h2>
    <div class="grid">${workers.map(renderWorkerCard).join('')}</div>
  </section>

  <section>
    <h2>プロジェクト一覧 (${input.projects.length})</h2>
    <table>
      <thead><tr><th>プロジェクト</th><th>状態</th><th>優先度</th><th>並列</th><th>実行中</th><th>待機</th><th>レビュー</th><th>提案</th><th>低リスク自動昇格</th></tr></thead>
      <tbody>${input.projects.length > 0 ? input.projects.map((p) => renderProjectRow(p, input)).join('') : '<tr><td colspan="9" class="meta">プロジェクト未登録</td></tr>'}</tbody>
    </table>
  </section>

  <section>
    <h2>アクティブ・レビュー待ち・提案タスク (${activeTasks.length})</h2>
    <table>
      <thead><tr><th>ID</th><th>プロジェクト</th><th>状態</th><th>タイトル</th><th>分類 / リスク</th><th>Worker</th><th>クロスレビュー</th><th>次の操作</th></tr></thead>
      <tbody>${activeTasks.length > 0 ? activeTasks.map(renderTaskRow).join('') : '<tr><td colspan="8" class="meta">待機中・提案中のタスクはありません</td></tr>'}</tbody>
    </table>
  </section>
</main>
</body>
</html>`;
}
