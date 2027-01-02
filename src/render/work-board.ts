// Design tokens copied from tabane docs/design-tokens.md (tabane commit f9e9fe3); keep names and values in sync.
import type { BoardLink, BoardMode, Lang } from '../config/local-config.ts';
import type { BudgetSummary, WorkerBudget } from '../domain/budget.ts';
import type { BoardAction } from '../services/board-actions.ts';
import type { LimitScope, LimitStop } from '../services/limits.ts';
import { summarizeResults } from '../services/results.ts';
import type { GoalRecord } from '../store/goals.ts';
import type { ProjectRecord, TaskRecord, TaskStart } from '../store/work-db.ts';
import { environmentIdentity, environmentLabel, environmentSnapshots, renderEnvironments, stratumTaskLink, taskIdentity } from './environment-results.ts';
import { renderGoalSections } from './board-goals.ts';

/** Approve and reject buttons, posted to `tabane-work serve` on the same origin as the board. */
export interface BoardActions {
  /** Absolute path of the action endpoint, such as `/tabane/work-api`. */
  readonly url: string;
  readonly token: (taskId: number, action: BoardAction) => string;
}

export interface BoardInput {
  readonly budget: BudgetSummary;
  readonly projects: readonly ProjectRecord[];
  readonly tasks: readonly TaskRecord[];
  /** Starts within the allocation window, from `WorkDb.listRecentStarts`. */
  readonly recentStarts: readonly TaskStart[];
  readonly generatedAt: Date;
  readonly timeZone: string;
  readonly links: readonly BoardLink[];
  readonly environments?: unknown;
  /** Interface language, `en` by default. */
  readonly lang?: Lang;
  /** Limits that currently stop new work, shown at the top of the board. */
  readonly limitStops?: readonly LimitStop[];
  readonly actions?: BoardActions | null;
  readonly boardMode?: BoardMode;
  readonly lastTaskStartedAt?: string | null;
  /** Active goals, shown with their progress below the projects. */
  readonly goals?: readonly GoalRecord[];
}

interface Lane {
  readonly status: TaskRecord['status'];
  readonly label: string;
  readonly since: string;
  readonly limit?: number;
}

interface BoardMessages {
  readonly locale: string;
  readonly title: string;
  readonly generated: (at: string) => string;
  readonly mode: string;
  readonly environment: string;
  readonly allEnvironments: string;
  readonly liveCounts: string;
  readonly sharedAt: (time: string) => string;
  readonly totalConcurrency: string;
  readonly navigation: string;
  readonly elapsed: (minutes: number) => string;
  readonly unobserved: string;
  readonly stopped: string;
  readonly noCapacity: string;
  readonly concurrency: (count: number) => string;
  readonly accounts: (count: number, selected: string | null) => string;
  readonly fiveHourWindow: string;
  readonly fiveHour: (used: number | null, minutesLeft: string, urgent: boolean) => string;
  readonly windowLeft: (shortOnly: boolean) => string;
  readonly usage: (used: string, shortOnly: boolean, target: number) => string;
  readonly focusedUntil: (at: string) => string;
  readonly enabled: string;
  readonly paused: string;
  readonly priority: string;
  readonly lanes: readonly Lane[];
  readonly review: Readonly<Record<string, string>>;
  readonly empty: string;
  readonly more: (count: number) => string;
  readonly pacingHeading: string;
  readonly tasksHeading: string;
  readonly lanesRegion: string;
  readonly tableSummary: (count: number) => string;
  readonly tableRegion: string;
  readonly taskHeaders: readonly string[];
  readonly noActiveTasks: string;
  readonly projectsHeading: string;
  readonly projectHeaders: readonly string[];
  readonly noProjects: string;
  readonly limitsHeading: string;
  readonly limitScopes: Readonly<Record<LimitScope, string>>;
  readonly oldestWaiting: (age: string) => string;
  readonly lastTaskStarted: (time: string, age: string) => string;
  readonly resultsHeading: string;
  readonly resultsHeaders: readonly string[];
  readonly inboxHint: string;
  readonly approve: string;
  readonly reject: string;
  readonly rejectReason: string;
  readonly actionsLabel: (id: number) => string;
  readonly approveInCli: string;
}

/** Board columns follow `lanes` in workflow order; rejected tasks stay off the board as before. */
const MESSAGES: Readonly<Record<Lang, BoardMessages>> = {
  en: {
    locale: 'en-US',
    title: 'tabane-work · Projects and tasks',
    generated: (at) => `Generated ${at}`,
    mode: 'Mode',
    environment: 'Environment',
    allEnvironments: 'All environments',
    liveCounts: 'live',
    sharedAt: (time) => `shared ${time} UTC`,
    totalConcurrency: 'Recommended concurrency',
    navigation: 'Dashboards',
    elapsed: (minutes) => minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`,
    unobserved: 'Not observed',
    stopped: 'Stopped',
    noCapacity: 'No capacity',
    concurrency: (count) => `Concurrency ${count}`,
    accounts: (count, selected) => `${count} ${count === 1 ? 'account' : 'accounts'}${selected === null ? '' : ` · selected: ${selected}`}`,
    fiveHourWindow: '5-hour window',
    fiveHour: (used, left, urgent) => `5-hour window${used === null ? '' : ` used ${used}%`} · ${left} min left${urgent ? ' · use first' : ''}`,
    windowLeft: (shortOnly) => `${shortOnly ? '5-hour' : '7-day'} window remaining`,
    usage: (used, shortOnly, target) => `Used ${used} · ${shortOnly ? '7-day ' : ''}target ${target}%`,
    focusedUntil: (at) => `Focused until ${at}`,
    enabled: 'Enabled',
    paused: 'Paused',
    priority: 'Priority',
    lanes: [
      { status: 'proposed', label: 'Awaiting approval', since: 'Proposed' },
      { status: 'ready', label: 'Ready', since: 'Waiting' },
      { status: 'running', label: 'Running', since: 'Running' },
      { status: 'review', label: 'Review', since: 'Finished' },
      { status: 'done', label: 'Done', since: 'Done', limit: 6 },
      { status: 'failed', label: 'Failed', since: 'Finished' },
    ],
    review: { pending: 'Not reviewed', running: 'Reviewing', passed: 'Reviewed', needs_fix: 'Needs fix', error: 'Review incomplete' },
    empty: 'None',
    more: (count) => `${count} more`,
    pacingHeading: 'Pacing toward the 95% target',
    tasksHeading: 'Tasks',
    lanesRegion: 'Tasks by status',
    tableSummary: (count) => `Show active, review and proposed tasks as a table (${count})`,
    tableRegion: 'Task table',
    taskHeaders: ['ID', 'Project', 'Status', 'Title', 'Category / risk', 'Worker', 'Cross-review', 'Next step'],
    noActiveTasks: 'No ready or proposed tasks',
    projectsHeading: 'Projects',
    projectHeaders: ['Project', 'Status', 'Priority', 'Concurrency', 'Running', 'Ready', 'Review', 'Proposed'],
    noProjects: 'No projects registered',
    limitsHeading: 'Stopped by limits',
    limitScopes: {
      all: 'All new work', 'new-work': 'New tasks and auto-scan', 'auto-scan': 'Auto-scan', implement: 'New implementations',
    },
    oldestWaiting: (age) => `oldest ${age}`,
    lastTaskStarted: (time, age) => `Last task started: ${time} (${age} ago)`,
    resultsHeading: 'Results',
    resultsHeaders: ['Project', 'Done (7d)', 'Failed (7d)', 'Rejected (7d)', 'Awaiting merge', 'Awaiting approval', 'Review issues / recent failures'],
    inboxHint: 'Check local tasks with tabane-work inbox',
    approve: 'Implement',
    reject: 'Reject',
    rejectReason: 'Reason (optional)',
    actionsLabel: (id) => `Decide on task #${id}`,
    approveInCli: 'Approve medium- and high-risk proposals with the command above, after reading the full worker prompt.',
  },
  ja: {
    locale: 'ja-JP',
    title: 'tabane-work · プロジェクトとタスク管理',
    generated: (at) => `${at} 生成`,
    mode: 'モード',
    environment: '環境',
    allEnvironments: '全環境',
    liveCounts: '現在',
    sharedAt: (time) => `${time} UTC に共有`,
    totalConcurrency: '推奨並列計',
    navigation: 'ダッシュボード',
    elapsed: (minutes) => minutes < 60 ? `${minutes}分` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)}時間` : `${Math.floor(minutes / 1440)}日`,
    unobserved: '未観測',
    stopped: '停止',
    noCapacity: '余力なし',
    concurrency: (count) => `並列 ${count}`,
    accounts: (count, selected) => `${count}アカウント${selected === null ? '' : ` · 選択: ${selected}`}`,
    fiveHourWindow: '5時間枠',
    fiveHour: (used, left, urgent) => `5時間枠${used === null ? '' : ` 使用 ${used}%`} · 残り ${left}分${urgent ? ' · 優先消化' : ''}`,
    windowLeft: (shortOnly) => `${shortOnly ? '5時間枠' : '7日枠'}の残り`,
    usage: (used, shortOnly, target) => `使用 ${used} · ${shortOnly ? '7日' : ''}目標 ${target}%`,
    focusedUntil: (at) => `フォーカス中 · ${at} まで`,
    enabled: '有効',
    paused: '一時停止',
    priority: '優先度',
    lanes: [
      { status: 'proposed', label: '承認待ち', since: '提案から' },
      { status: 'ready', label: '待機', since: '待機' },
      { status: 'running', label: '実行中', since: '実行' },
      { status: 'review', label: 'レビュー', since: '終了から' },
      { status: 'done', label: '完了', since: '完了から', limit: 6 },
      { status: 'failed', label: '失敗', since: '終了から' },
    ],
    review: { pending: 'レビュー前', running: 'レビュー中', passed: 'レビュー済み', needs_fix: '要修正', error: 'レビュー未実施' },
    empty: 'なし',
    more: (count) => `ほか ${count}件`,
    pacingHeading: '95% 目標ペーシング状況',
    tasksHeading: 'タスク',
    lanesRegion: '状態ごとのタスク',
    tableSummary: (count) => `進行中、レビュー待ち、提案のタスクを表で見る (${count})`,
    tableRegion: 'タスクの表',
    taskHeaders: ['ID', 'プロジェクト', '状態', 'タイトル', '分類 / リスク', 'ワーカー', '相互レビュー', '次の操作'],
    noActiveTasks: '待機中や提案中のタスクはありません',
    projectsHeading: 'プロジェクト一覧',
    projectHeaders: ['プロジェクト', '状態', '優先度', '並列', '実行中', '待機', 'レビュー', '提案'],
    noProjects: 'プロジェクト未登録',
    limitsHeading: '上限で止まっている項目',
    limitScopes: {
      all: '新しい作業すべて', 'new-work': '新しいタスクと自動スキャン', 'auto-scan': '自動スキャン', implement: '新しい実装',
    },
    oldestWaiting: (age) => `最古 ${age}`,
    lastTaskStarted: (time, age) => `最終着手 ${time} (${age}前)`,
    resultsHeading: '結果',
    resultsHeaders: ['プロジェクト', '完了（7日）', '失敗（7日）', '却下（7日）', 'マージ待ち', '承認待ち', 'レビューの問題と直近の失敗'],
    inboxHint: 'この環境のタスクは tabane-work inbox で確認できます',
    approve: '実装する',
    reject: '却下する',
    rejectReason: '理由（任意）',
    actionsLabel: (id) => `タスク #${id} の判断`,
    approveInCli: '中リスクや高リスクの提案は、上のコマンドでワーカーに渡す指示の全文を確かめてから承認してください。',
  },
};

/** Copied from tabane; docs/design-tokens.md is the in-repo canonical copy. */
export const BOARD_TOKENS = {
  light: {
    '--bg': '#f3f4f6',
    '--surface': '#ffffff',
    '--surface-2': '#f5f6f8',
    '--surface-3': '#ebedf0',
    '--border': '#e3e5e9',
    '--border-strong': '#cdd2da',
    '--text': '#0e1116',
    '--muted': '#4f5663',
    '--faint': '#646b78',
    '--accent': '#0e1116',
    '--accent-text': '#ffffff',
    '--control-track': '#e7e9ed',
    '--control-selected': '#ffffff',
    '--focus': '#2563eb',
    '--ok': '#15803d',
    '--warn': '#b45309',
    '--crit': '#c81e1e',
    '--track': '#eceef2',
    '--grid': '#f0f1f4',
    '--axis': '#d9dde3',
    '--h0': '#eef0f4',
    '--h1': '#d9e0ec',
    '--h2': '#aebdd8',
    '--h3': '#5872a6',
    '--h4': '#2c4680',
    '--series-1': '#3378b7',
    '--series-2': '#b17a0d',
    '--series-3': '#934273',
    '--series-4': '#2f998f',
    '--series-5': '#5e6b0b',
    '--series-6': '#6655a0',
    '--series-7': '#a85b5c',
    '--series-8': '#5e7988',
    '--shadow-card': '0 0 0 1px rgba(15, 23, 42, .035), 0 1px 2px rgba(15, 23, 42, .05), 0 4px 12px -6px rgba(15, 23, 42, .06)',
    '--shadow-control': '0 1px 2px rgba(15, 23, 42, .10), 0 0 0 1px rgba(15, 23, 42, .04)',
    '--shadow-lift': '0 24px 48px -16px rgba(15, 23, 42, .30), 0 6px 14px -4px rgba(15, 23, 42, .10)',
  },
  dark: {
    '--bg': '#09090b',
    '--surface': '#141518',
    '--surface-2': '#1a1c20',
    '--surface-3': '#22252a',
    '--border': '#23262b',
    '--border-strong': '#3a3f48',
    '--text': '#ececf0',
    '--muted': '#a3a9b4',
    '--faint': '#848b98',
    '--accent': '#ececf0',
    '--accent-text': '#0b0c0f',
    '--control-track': '#18191d',
    '--control-selected': '#2a2d33',
    '--focus': '#6b9bff',
    '--ok': '#34c76f',
    '--warn': '#f2a93b',
    '--crit': '#f26b6b',
    '--track': '#24272d',
    '--grid': '#1c1e23',
    '--axis': '#2e3238',
    '--h0': '#1c2027',
    '--h1': '#233046',
    '--h2': '#2f4a73',
    '--h3': '#6a8bc4',
    '--h4': '#a9c1ec',
    '--series-1': '#4085c4',
    '--series-2': '#d5972c',
    '--series-3': '#c06b9d',
    '--series-4': '#5bbeb4',
    '--series-5': '#899939',
    '--series-6': '#9787d7',
    '--series-7': '#cf7e7e',
    '--series-8': '#6c8897',
    '--shadow-card': 'inset 0 1px 0 rgba(255, 255, 255, .035), 0 0 0 1px rgba(255, 255, 255, .03)',
    '--shadow-control': 'inset 0 1px 0 rgba(255, 255, 255, .06), 0 1px 2px rgba(0, 0, 0, .5)',
    '--shadow-lift': '0 28px 56px -12px rgba(0, 0, 0, .75), 0 0 0 1px rgba(255, 255, 255, .06)',
  },
  shared: {
    '--font-sans': 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", sans-serif',
    '--font-mono': 'ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace',
    '--text-xs': '11px',
    '--text-sm': '12px',
    '--text-md': '13px',
    '--text-base': '14px',
    '--text-lg': '16px',
    '--text-xl': '20px',
    '--text-2xl': '30px',
    '--weight-regular': '400',
    '--weight-medium': '500',
    '--weight-strong': '600',
    '--weight-display': '650',
    '--space-1': '4px',
    '--space-2': '8px',
    '--space-3': '16px',
    '--space-4': '24px',
    '--space-5': '32px',
    '--radius-sm': '6px',
    '--radius-md': '8px',
    '--radius-lg': '12px',
    '--radius-pill': '999px',
    '--ease': 'cubic-bezier(.2, .7, .2, 1)',
    '--duration': '200ms',
  },
} as const;

const declarations = (tokens: Readonly<Record<string, string>>): string =>
  Object.entries(tokens)
    .map(([name, value]) => `${name}:${value};`)
    .join(' ');

export const CLI_COLORS: Readonly<Record<string, string>> = { claude: '#d97757', codex: '#10a37f', agy: '#3b82f6' };

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(date: Date, timeZone: string, t: BoardMessages): string {
  return new Intl.DateTimeFormat(t.locale, {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

function elapsedLabel(from: string, now: Date, t: BoardMessages): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(from).getTime()) / 60000));
  return Number.isFinite(minutes) ? t.elapsed(minutes) : '—';
}

function renderBoardLinks(links: readonly BoardLink[], t: BoardMessages): string {
  if (links.length === 0) return '';
  const anchors = links.map(({ href, label }) => `<a class="pill" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`);
  return `<nav aria-label="${escapeHtml(t.navigation)}">${anchors.join('')}</nav>`;
}

function workerName(name: string): string {
  const color = CLI_COLORS[name];
  return `${color ? `<i class="cli-chip" style="background:${color}" aria-hidden="true"></i>` : ''}${escapeHtml(name)}`;
}

function renderWorkerCard(w: WorkerBudget, t: BoardMessages): string {
  const usage = w.usedPercent ?? w.fiveHourUsedPercent;
  const shortOnly = w.usedPercent === null && w.fiveHourUsedPercent !== null;
  const pct = Math.min(100, Math.max(0, usage ?? 0));
  const used = usage === null ? '—' : `${usage}%`;
  const remaining = usage === null ? '—' : `${Number((100 - pct).toFixed(1))}%`;
  const targetPct = Math.min(100, Math.max(0, w.targetPercent));
  const statusClass = !w.available ? 'off' : w.blocked ? 'bad' : w.slack >= 20 ? 'good' : 'warn';
  const status = !w.available ? t.unobserved : w.blocked ? t.stopped :
    w.recommendedConcurrency === 0 ? t.noCapacity : t.concurrency(w.recommendedConcurrency);
  const account = w.accountCount > 1 || w.activeAccountLabel !== null
    ? `<div class="account">${escapeHtml(t.accounts(w.accountCount, w.activeAccountLabel))}</div>`
    : '';
  const targetMark = shortOnly ? '' : `<div class="mark" style="left:${targetPct}%"></div>`;
  const fiveHour =
    w.fiveHourUsedPercent === null || (shortOnly && w.fiveHourMinutesLeft === null)
      ? ''
      : `<div class="inset">${t.fiveHour(shortOnly ? null : w.fiveHourUsedPercent, String(w.fiveHourMinutesLeft ?? '?'), w.fiveHourUrgency)}</div>`;

  return `<article class="card worker">
    <div class="row"><h3>${workerName(w.worker)}</h3><span class="badge ${statusClass}">${status}</span></div>
    ${account}
    <div class="window">${t.windowLeft(shortOnly)}</div>
    <div class="quota"><strong class="remaining">${remaining}</strong><span class="usage">${t.usage(used, shortOnly, w.targetPercent)}</span></div>
    <div class="bar" aria-hidden="true"><div class="fill ${statusClass}" style="width:${pct}%"></div>${targetMark}</div>
    <div class="meta">${escapeHtml(w.reason)}</div>
    ${fiveHour}
  </article>`;
}

function renderProjectRow(project: ProjectRecord, input: BoardInput, t: BoardMessages): string {
  const mine = input.tasks.filter((t) => t.projectId === project.id);
  const count = (status: string): number => mine.filter((t) => t.status === status).length;
  const focused = project.focusedUntil ? new Date(project.focusedUntil) : null;
  const focusLabel = focused && focused > input.generatedAt
    ? `<div class="sub">${escapeHtml(t.focusedUntil(formatTime(focused, input.timeZone, t)))}</div>`
    : '';
  return `<tr>
    <td><strong>${escapeHtml(project.id)}</strong><div class="sub">${escapeHtml(project.repoPath)}</div></td>
    <td><span class="badge ${project.enabled ? 'on' : 'off'}">${project.enabled ? t.enabled : t.paused}</span>${focusLabel}</td>
    <td class="nowrap n">${project.priority}</td>
    <td class="nowrap n">${project.concurrency}</td>
    <td class="nowrap n">${count('running')}</td>
    <td class="nowrap n">${count('ready')}</td>
    <td class="nowrap n">${count('review')}</td>
    <td class="nowrap n">${count('proposed')}</td>
  </tr>`;
}

/** Approval sends the full request to a worker, so show all of it next to the approve command. */
function approvalRequest(task: TaskRecord): string {
  if ((task.status !== 'proposed' && task.status !== 'failed') || !task.description) return '';
  return `<div class="task-request sub">${escapeHtml(task.description)}</div>`;
}

function nextCommand(task: TaskRecord): string {
  if (task.status === 'proposed') return `tabane-work task approve ${task.id}`;
  // The CLI reads the diff through the trusted worktree checks; plain `git -C <worktree>` would follow the worker's .git.
  if (task.status === 'review' && task.worktreePath) return `tabane-work task diff ${task.id}`;
  return '';
}

function renderVerification(task: TaskRecord, className: string): string {
  // During a retry the stored summary still belongs to the previous run.
  if (task.status === 'running' || !task.verificationSummary) return '';
  return `<div class="${className}">${escapeHtml(task.verificationSummary)}</div>`;
}

function renderTaskRow(task: TaskRecord, t: BoardMessages, local?: string, stratumHref?: string): string {
  const cmd = nextCommand(task);
  const id = local ? taskIdentity(local, task.id, stratumHref) : `#${task.id}`;
  return `<tr>
    <td class="nowrap">${id}</td>
    <td class="nowrap">${escapeHtml(task.projectId)}</td>
    <td class="nowrap"><span class="pill">${escapeHtml(task.status)}</span></td>
    <td><strong>${escapeHtml(task.title)}</strong>${approvalRequest(task)}${renderVerification(task, 'sub')}</td>
    <td class="nowrap">${escapeHtml(task.category)} / ${escapeHtml(task.risk)}</td>
    <td class="nowrap">${escapeHtml(task.assignedWorker ?? task.preferredWorker ?? 'auto')}</td>
    <td><span class="pill">${escapeHtml(t.review[task.reviewStatus] ?? task.reviewStatus)}</span>
      ${task.reviewWorker ? `<div class="sub">${escapeHtml(task.reviewWorker)}</div>` : ''}
      ${task.reviewNotes ? `<div class="review-notes sub">${escapeHtml(task.reviewNotes)}</div>` : ''}
    </td>
    <td>${cmd ? `<code>${escapeHtml(cmd)}</code>` : '—'}</td>
  </tr>`;
}

const REVIEW_CLASS: Readonly<Record<string, string>> = { running: 'run', passed: 'good', needs_fix: 'warn' };

function taskTimestamp(task: TaskRecord): string {
  if (task.status === 'running') return task.startedAt ?? task.updatedAt;
  if (task.status === 'review' || task.status === 'done' || task.status === 'failed') return task.finishedAt ?? task.updatedAt;
  return task.createdAt;
}

/** Plain form posts keep the page free of scripts; the server checks the token, origin and status. */
function renderTaskActions(task: TaskRecord, input: BoardInput, t: BoardMessages): string {
  if (input.boardMode === 'results' || !input.actions || task.status !== 'proposed') return '';
  const action = (name: BoardAction) => escapeHtml(`${input.actions!.url}/tasks/${task.id}/${name}`);
  const token = (name: BoardAction) => `<input type="hidden" name="token" value="${escapeHtml(input.actions!.token(task.id, name))}">`;
  // The button skips the CLI's full-prompt preview, so it is offered only where little can go wrong.
  const approve = task.risk === 'low'
    ? `<form method="post" action="${action('approve')}">${token('approve')}<button type="submit" class="btn primary">${escapeHtml(t.approve)}</button></form>`
    : `<p class="sub">${escapeHtml(t.approveInCli)}</p>`;
  return `<div class="task-actions" role="group" aria-label="${escapeHtml(t.actionsLabel(task.id))}">
      ${approve}
      <details class="reject"><summary class="btn">${escapeHtml(t.reject)}</summary>
        <form method="post" action="${action('reject')}">${token('reject')}<label>${escapeHtml(t.rejectReason)}<input type="text" name="reason" maxlength="500" autocomplete="off"></label><button type="submit" class="btn danger">${escapeHtml(t.reject)}</button></form>
      </details>
    </div>`;
}

function renderTaskCard(task: TaskRecord, lane: Lane, input: BoardInput, t: BoardMessages): string {
  const at = taskTimestamp(task);
  const cmd = nextCommand(task);
  const worker = task.assignedWorker ?? task.preferredWorker;
  const local = input.environments ? environmentIdentity(input.environments).local : undefined;
  const id = local ? taskIdentity(local, task.id, stratumTaskLink(input.links)) : `#${task.id}`;
  const review = task.status === 'review' || task.reviewWorker
    ? `<div class="review"><span class="badge ${REVIEW_CLASS[task.reviewStatus] ?? ''}">${escapeHtml(t.review[task.reviewStatus] ?? task.reviewStatus)}</span>${task.reviewWorker ? `<span class="sub">${escapeHtml(task.reviewWorker)}</span>` : ''}</div>
      ${task.reviewNotes ? `<div class="review-notes sub">${escapeHtml(task.reviewNotes)}</div>` : ''}`
    : '';
  return `<li><article class="task" aria-labelledby="task-${task.id}">
    <div class="task-top"><span class="task-id">${id}</span><span class="prio${task.priority >= 70 ? ' hi' : ''}" title="${escapeHtml(t.priority)}">P${task.priority}</span></div>
    <h4 id="task-${task.id}">${escapeHtml(task.title)}</h4>
    <div class="task-meta"><span class="repo">${escapeHtml(task.projectId)}</span><span>${escapeHtml(task.category)} / ${escapeHtml(task.risk)}</span></div>
    ${approvalRequest(task)}
    ${review}
    ${renderVerification(task, 'verify sub')}
    ${cmd ? `<code>${escapeHtml(cmd)}</code>` : ''}
    ${renderTaskActions(task, input, t)}
    <div class="task-foot"><span class="worker-name">${worker ? workerName(worker) : 'auto'}</span><time datetime="${escapeHtml(at)}" title="${escapeHtml(formatTime(new Date(at), input.timeZone, t))}">${lane.since} ${elapsedLabel(at, input.generatedAt, t)}</time></div>
  </article></li>`;
}

function renderLane(lane: Lane, input: BoardInput, t: BoardMessages): string {
  const all = input.tasks
    .filter((t) => t.status === lane.status)
    .toSorted((a, b) =>
      lane.status === 'done'
        ? taskTimestamp(b).localeCompare(taskTimestamp(a))
        : b.priority - a.priority || a.id - b.id);
  const shown = lane.limit === undefined ? all : all.slice(0, lane.limit);
  const more = all.length - shown.length;
  return `<section class="lane lane-${lane.status}" aria-labelledby="lane-${lane.status}">
    <h3 id="lane-${lane.status}"><i class="dot" aria-hidden="true"></i>${lane.label}<span class="count">${all.length}</span></h3>
    ${shown.length > 0 ? `<ol class="cards">${shown.map((task) => renderTaskCard(task, lane, input, t)).join('')}</ol>` : `<p class="empty">${t.empty}</p>`}
    ${more > 0 ? `<p class="more sub">${t.more(more)}</p>` : ''}
  </section>`;
}

function renderLimitStops(stops: readonly LimitStop[], now: Date, t: BoardMessages): string {
  if (stops.length === 0) return '';
  const items = stops.map((stop) => {
    const age = stop.oldestWaitingAt ? ` · ${t.oldestWaiting(elapsedLabel(stop.oldestWaitingAt, now, t))}` : '';
    return `<li><span class="badge ${stop.scope === 'all' ? 'bad' : 'warn'}">${escapeHtml(t.limitScopes[stop.scope])}</span><span>${escapeHtml(stop.reason + age)}</span></li>`;
  });
  return `<section class="card limits" role="status" aria-labelledby="limits-heading">
    <h2 id="limits-heading">${t.limitsHeading} <span class="count">${stops.length}</span></h2>
    <ul>${items.join('')}</ul>
  </section>`;
}

function renderResults(input: BoardInput, t: BoardMessages): string {
  const { projects, tasks, generatedAt: now } = input;
  const shared = input.environments ? environmentSnapshots(input.environments) : undefined;
  if (input.boardMode !== 'results' && !shared?.snapshots.some(({ env }) => env !== shared.local)) return '';
  const cells = (counts: readonly number[]): string => counts.map((n) => `<td>${n}</td>`).join('');
  const local = summarizeResults(projects, tasks, { now }).map(({ id, done, failed, rejected, waiting }) => ({
    id: escapeHtml(id),
    counts: [done, failed, rejected, waiting.merge, waiting.proposals, waiting.attention],
  }));
  // Other environments come from their shared summaries. The local one is read from its own database, so it is current.
  const others = (shared?.snapshots ?? []).filter(({ env }) => env !== shared?.local).map(({ env, results }) => ({
    label: `${environmentLabel(env, results.displayName)} <span class="sub">${escapeHtml(
      t.sharedAt(new Date(results.generatedAt).toISOString().slice(0, 16).replace('T', ' ')))}</span>`,
    choice: environmentLabel(env, results.displayName),
    rows: results.projects.map((p) => ({
      id: escapeHtml(p.id),
      counts: [p.done, p.failed, p.rejected, p.waiting.merge, p.waiting.proposals, p.waiting.attention],
    })),
  }));
  const heading = `<h2 id="results-heading">${t.resultsHeading}${shared && !others.length
    ? ` <span class="sub">${t.environment}: ${environmentLabel(shared.local, shared.displayName)}</span>` : ''}</h2>
    <p class="sub">${t.inboxHint}</p>`;
  const table = (head: string, body: string, columns: number): string => `<div class="scroll-x" role="region" aria-labelledby="results-heading" tabindex="0">
      <table>
        <thead><tr>${head}${t.resultsHeaders.map((label) => `<th scope="col">${escapeHtml(label)}</th>`).join('')}</tr></thead>
        <tbody>${body || `<tr><td colspan="${columns}" class="meta">${t.noProjects}</td></tr>`}</tbody>
      </table>
    </div>`;
  if (!shared || !others.length) {
    const rows = local.map(({ id, counts }) => `<tr><th scope="row">${id}</th>${cells(counts)}</tr>`);
    return `<section aria-labelledby="results-heading">
    ${heading}
    ${table('', rows.join(''), 7)}
  </section>`;
  }
  const localName = environmentLabel(shared.local, shared.displayName);
  const groups = [
    { label: `${localName} <span class="badge good">${t.liveCounts}</span>`, choice: localName, rows: local },
    ...others,
  ];
  const rows = groups.flatMap(({ label, rows: list }, index) => list.length === 0
    ? [`<tr class="res-env-${index}"><td class="res-env">${label}</td><td colspan="7" class="meta">${t.noProjects}</td></tr>`]
    : list.map(({ id, counts }) => `<tr class="res-env-${index}"><td class="res-env">${label}</td><th scope="row">${id}</th>${cells(counts)}</tr>`));
  const choices = groups
    .map(({ choice }, index) => `<input type="radio" name="res-env" id="res-env-${index}"><label for="res-env-${index}">${choice}</label>`)
    .join('');
  const rules = groups
    .map((_, index) => `#res-env-${index}:checked ~ .scroll-x tbody tr:not(.res-env-${index}){display:none}`)
    .join('');
  return `<section class="environments results-all" aria-labelledby="results-heading">
    ${heading}
    <style>${rules}</style><input type="radio" name="res-env" id="res-env-all" checked><label for="res-env-all">${t.allEnvironments}</label>
    ${choices}
    ${table(`<th scope="col">${t.environment}</th>`, rows.join(''), 8)}
  </section>`;
}

function renderLastStart(input: BoardInput, t: BoardMessages): string {
  const at = input.lastTaskStartedAt;
  if (!at) return '';
  const time = formatTime(new Date(at), input.timeZone, t);
  return `<span>${escapeHtml(t.lastTaskStarted(time, elapsedLabel(at, input.generatedAt, t)))}</span>`;
}

const BOARD_STYLE = `<style>
  :root { ${declarations(BOARD_TOKENS.shared)} ${declarations(BOARD_TOKENS.light)} color-scheme:light; }
  @media (prefers-color-scheme: dark) { :root { ${declarations(BOARD_TOKENS.dark)} color-scheme:dark; } }
  *,*::before,*::after { box-sizing:border-box; }
  body { margin:0; font:var(--text-base)/1.5 var(--font-sans); font-variant-numeric:tabular-nums; background:var(--bg); color:var(--text); -webkit-font-smoothing:antialiased; overflow-wrap:anywhere; }
  header { position:sticky; top:0; z-index:2; background:color-mix(in srgb,var(--bg) 84%,transparent); backdrop-filter:saturate(1.4) blur(14px); box-shadow:0 1px 0 var(--border); }
  .header-inner,main { max-width:1440px; margin:0 auto; padding-inline:var(--space-4); }
  .header-inner { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:var(--space-2) var(--space-3); min-height:56px; padding-block:var(--space-2); }
  .brand { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-1) var(--space-3); min-width:0; }
  .brand h1 { display:flex; align-items:center; gap:var(--space-2); }
  .brand-mark { width:24px; height:24px; flex:none; }
  .stats { display:flex; flex-wrap:wrap; align-items:center; gap:var(--space-1) var(--space-3); color:var(--faint); font-size:var(--text-sm); }
  .stats strong { color:var(--text); font-weight:var(--weight-strong); }
  main { display:grid; gap:var(--space-5); padding-block:var(--space-4) var(--space-5); }
  section { min-width:0; }
  nav { display:flex; gap:var(--space-1); flex-wrap:wrap; min-width:0; max-width:100%; }
  nav a { color:var(--muted); text-decoration:none; }
  nav a:hover { color:var(--text); background:var(--surface-3); }
  :focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
  h1,h2,h3,h4 { margin:0; }
  h1 { font-size:var(--text-lg); font-weight:var(--weight-display); letter-spacing:-.02em; }
  h2 { font-size:var(--text-base); font-weight:var(--weight-strong); letter-spacing:-.01em; margin-bottom:var(--space-3); display:flex; align-items:center; gap:var(--space-2); }
  h3 { font-size:var(--text-base); font-weight:var(--weight-strong); display:flex; align-items:center; gap:var(--space-2); }
  h4 { font-size:var(--text-base); font-weight:var(--weight-strong); line-height:1.4; letter-spacing:-.005em; }
  .count { margin-left:auto; min-width:24px; padding:0 var(--space-2); border-radius:var(--radius-pill); background:var(--surface-3); color:var(--muted); font-size:var(--text-xs); font-weight:var(--weight-medium); line-height:20px; text-align:center; }
  h2 .count { margin-left:0; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr)); gap:var(--space-3); align-items:start; }
  .card { min-width:0; background:var(--surface); border-radius:var(--radius-lg); padding:var(--space-3); box-shadow:var(--shadow-card); }
  .row { display:flex; justify-content:space-between; align-items:center; gap:var(--space-2); }
  .cli-chip { display:inline-block; width:8px; height:8px; border-radius:2px; flex:none; }
  .account { margin-top:var(--space-1); color:var(--muted); font-size:var(--text-sm); }
  .window { margin-top:var(--space-3); color:var(--faint); font-size:var(--text-xs); font-weight:var(--weight-medium); letter-spacing:.06em; }
  .quota { display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:var(--space-1) var(--space-2); }
  .remaining { font-size:var(--text-2xl); font-weight:var(--weight-display); line-height:1.15; letter-spacing:-.04em; }
  .usage { color:var(--faint); font-size:var(--text-sm); }
  .bar { position:relative; height:6px; background:var(--track); border-radius:var(--radius-pill); margin:var(--space-2) 0; }
  .fill { height:100%; background:var(--ok); border-radius:inherit; }
  .fill.warn { background:var(--warn); }
  .fill.bad { background:var(--crit); }
  .fill.off { background:var(--border-strong); }
  .mark { position:absolute; top:-4px; width:2px; height:14px; background:var(--text); opacity:.65; border-radius:1px; transform:translateX(-1px); }
  .meta,.sub { color:var(--faint); font-size:var(--text-sm); }
  .inset { margin-top:var(--space-2); padding:var(--space-2) 12px; border-radius:var(--radius-md); background:var(--surface-2); color:var(--muted); font-size:var(--text-sm); }
  .review-notes,.task-request { white-space:pre-wrap; }
  .pill { display:inline-flex; align-items:center; max-width:100%; white-space:nowrap; font-size:var(--text-sm); font-weight:var(--weight-medium); min-height:32px; padding:0 12px; border-radius:var(--radius-md); }
  td .pill { min-height:0; padding:0 var(--space-2); font-size:var(--text-xs); line-height:20px; border-radius:var(--radius-pill); color:var(--muted); background:var(--surface-3); }
  .badge { display:inline-flex; align-items:center; gap:6px; flex:none; max-width:100%; white-space:nowrap; font-size:var(--text-xs); font-weight:var(--weight-medium); line-height:20px; padding:0 var(--space-2); border-radius:var(--radius-pill); color:var(--muted); background:var(--surface-3); }
  .badge.on,.badge.good { --state:var(--ok); }
  .badge.warn { --state:var(--warn); }
  .badge.bad { --state:var(--crit); }
  .badge.run { --state:var(--focus); }
  .badge:is(.on,.good,.warn,.bad,.run) { color:var(--state); background:color-mix(in srgb,var(--state) 12%,transparent); }
  .badge:is(.on,.good,.warn,.bad,.run)::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--state); }
  .badge.off { color:var(--faint); }
  .environments p { color:var(--muted); font-size:var(--text-sm); margin:0 0 12px; }
  .environments input { position:absolute; opacity:0; width:1px; height:1px; }
  .environments label { display:inline-block; margin:0 6px 6px 0; padding:5px 14px; border-radius:18px; cursor:pointer; background:var(--surface); border:1px solid var(--border); }
  .environments input:checked + label { background:var(--accent); color:var(--accent-text); }
  .environments input:focus-visible + label { outline:2px solid var(--focus); }
  .environments h3 { font-size:var(--text-md, 1rem); margin:4px 0 6px; }
  .results-all td.res-env { text-align:left; white-space:nowrap; }
  .results-all .scroll-x { margin-top:8px; }
  .env-matrix { margin:0 0 16px; background:var(--surface); box-shadow:var(--shadow-card); border-radius:var(--radius-lg); }
  .env-matrix th,.env-matrix td { padding:7px 10px; text-align:right; white-space:nowrap; }
  .env-matrix th:first-child { text-align:left; color:var(--text); }
  .env-matrix thead { background:var(--surface-2); }
  .env-matrix td.none { color:var(--muted); }
  .env-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,510px),1fr)); gap:12px; margin-top:8px; align-items:start; }
  .env-grid article { min-width:0; background:var(--surface); box-shadow:var(--shadow-card); border-radius:var(--radius-lg); }
  .env-grid summary { cursor:pointer; padding:12px 14px; font-size:var(--text-sm); }
  .env-grid summary .badge { margin-left:6px; }
  .env-grid small { display:inline-block; color:var(--muted); margin-left:10px; }
  .env-grid table { min-width:29rem; }
  .env-grid th,.env-grid td { padding:7px 10px; text-align:right; }
  .env-grid th:first-child { text-align:left; color:var(--text); }
  .env-grid thead { background:var(--surface-2); }
  .env-tasks { border-top:1px solid var(--border); }
  .env-tasks ul { margin:0; padding:0 14px 14px 34px; }
  .env-tasks li { padding:3px 0; }
  .env-tasks .sub { display:block; white-space:pre-wrap; }
  .board-scroll { max-width:100%; overflow-x:auto; padding-bottom:var(--space-2); scroll-snap-type:x proximity; }
  .kanban { display:grid; grid-template-columns:repeat(${MESSAGES.en.lanes.length},minmax(192px,1fr)); gap:12px; align-items:start; }
  .lane { min-width:0; background:var(--control-track); border-radius:var(--radius-lg); padding:12px var(--space-2) var(--space-2); scroll-snap-align:start; }
  .lane h3 { padding:0 var(--space-1) 12px; font-size:var(--text-md); }
  .lane .dot { width:8px; height:8px; border-radius:50%; background:var(--lane, var(--faint)); flex:none; }
  .lane-proposed { --lane:var(--warn); }
  .lane-running { --lane:var(--focus); }
  .lane-review { --lane:var(--series-6); }
  .lane-done { --lane:var(--ok); }
  .lane-failed { --lane:var(--crit); }
  .cards { list-style:none; margin:0; padding:0; display:grid; gap:var(--space-2); }
  .task { display:grid; gap:var(--space-2); background:var(--surface); border-radius:var(--radius-md); padding:12px; box-shadow:var(--shadow-card); }
  .lane-proposed .task { box-shadow:inset 3px 0 0 var(--warn), var(--shadow-card); }
  .lane-failed .task { box-shadow:inset 3px 0 0 var(--crit), var(--shadow-card); }
  .task-top,.task-foot,.review { display:flex; align-items:center; justify-content:space-between; gap:var(--space-2); }
  .review { justify-content:flex-start; }
  .task-id { color:var(--faint); font-size:var(--text-xs); font-weight:var(--weight-medium); }
  .prio { color:var(--faint); font-size:var(--text-xs); font-weight:var(--weight-medium); padding:0 6px; border-radius:var(--radius-sm); background:var(--surface-2); line-height:18px; }
  .prio.hi { color:var(--warn); background:color-mix(in srgb,var(--warn) 12%,transparent); }
  .task-meta { display:flex; flex-wrap:wrap; gap:2px var(--space-2); color:var(--faint); font-size:var(--text-sm); }
  .task-meta .repo { color:var(--text); font-weight:var(--weight-medium); }
  .task .task-request { padding:var(--space-2); border-radius:var(--radius-sm); background:var(--surface-2); color:var(--muted); font-size:var(--text-sm); line-height:1.55; }
  .task-foot { padding-top:var(--space-1); color:var(--faint); font-size:var(--text-xs); }
  .worker-name { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-weight:var(--weight-medium); }
  .task code { justify-self:start; max-width:100%; white-space:normal; }
  .task-actions { display:flex; flex-wrap:wrap; align-items:flex-start; gap:var(--space-2); }
  .task-actions form { margin:0; }
  .btn { display:inline-flex; align-items:center; min-height:32px; padding:0 12px; border:0; border-radius:var(--radius-md); font:inherit; font-size:var(--text-sm); font-weight:var(--weight-medium); color:var(--text); background:var(--surface-3); cursor:pointer; list-style:none; }
  .btn::-webkit-details-marker { display:none; }
  .btn:hover { background:var(--border-strong); }
  .btn.primary { color:var(--accent-text); background:var(--accent); }
  .btn.primary:hover { opacity:.88; }
  .btn.danger { color:var(--accent-text); background:var(--crit); }
  details.reject[open] { flex-basis:100%; }
  details.reject form { display:grid; gap:var(--space-2); margin-top:var(--space-2); }
  details.reject label { display:grid; gap:var(--space-1); color:var(--muted); font-size:var(--text-sm); }
  details.reject input { min-height:32px; padding:0 var(--space-2); border:1px solid var(--border-strong); border-radius:var(--radius-sm); font:inherit; color:var(--text); background:var(--surface); }
  details.reject .btn { justify-self:start; }
  .empty { margin:0; padding:var(--space-3); border:1px dashed var(--border-strong); border-radius:var(--radius-md); color:var(--faint); font-size:var(--text-sm); text-align:center; }
  .more { margin:var(--space-2) var(--space-1) 0; }
  .limits { box-shadow:inset 3px 0 0 var(--warn), var(--shadow-card); }
  .limits h2 { margin-bottom:var(--space-2); }
  .limits ul { list-style:none; margin:0; padding:0; display:grid; gap:var(--space-1); font-size:var(--text-md); }
  .limits li { display:flex; align-items:baseline; flex-wrap:wrap; gap:var(--space-2); }
  details.table-view { margin-top:var(--space-3); }
  details.table-view summary { cursor:pointer; color:var(--muted); font-size:var(--text-sm); font-weight:var(--weight-medium); width:max-content; max-width:100%; padding:var(--space-1) var(--space-2); border-radius:var(--radius-sm); }
  details.table-view summary:hover { color:var(--text); background:var(--surface-3); }
  details.table-view[open] summary { margin-bottom:var(--space-2); }
  .scroll-x { max-width:100%; overflow-x:auto; border-radius:var(--radius-lg); background:var(--surface); box-shadow:var(--shadow-card); }
  table { width:100%; min-width:42rem; border-collapse:collapse; font-size:var(--text-md); }
  th,td { text-align:left; padding:12px var(--space-3); vertical-align:top; }
  tbody tr + tr td { box-shadow:inset 0 1px 0 var(--border); }
  th { white-space:nowrap; font-size:var(--text-xs); font-weight:var(--weight-medium); color:var(--faint); }
  td { max-width:20rem; overflow-wrap:anywhere; }
  td.n,th.n { text-align:right; }
  .nowrap { white-space:nowrap; }
  code { font-family:var(--font-mono); font-size:var(--text-xs); background:var(--surface-2); color:var(--muted); padding:2px 6px; border-radius:var(--radius-sm); }
  @media (max-width:640px) {
    .header-inner,main { padding-inline:var(--space-3); }
    nav { flex-wrap:nowrap; overflow-x:auto; padding:3px; margin:-3px; }
    nav .pill { flex:none; }
    .kanban { grid-template-columns:repeat(${MESSAGES.en.lanes.length},minmax(min(80vw,300px),1fr)); }
    .card { padding:var(--space-3); }
  }
</style>`;

/** Three CLI-coloured strands tied by one band, matching tabane. */
const BRAND_MARK = `<svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5c2 5 2 12 0 17" fill="none" stroke="#d97757" stroke-width="2" stroke-linecap="round"/><path d="M12 3v18" fill="none" stroke="#10a37f" stroke-width="2" stroke-linecap="round"/><path d="M17 3.5c-2 5-2 12 0 17" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round"/><rect x="5" y="10.4" width="14" height="3.2" rx="1.6" fill="currentColor"/></svg>`;

export function renderWorkBoard(input: BoardInput): string {
  const lang = input.lang ?? 'en';
  const t = MESSAGES[lang];
  const identity = input.environments ? environmentIdentity(input.environments) : undefined;
  const local = identity?.local;
  const localLabel = identity
    ? ` <span class="sub">${lang === 'ja' ? 'この環境' : 'Local'} · ${environmentLabel(identity.local, identity.displayName)}</span>`
    : '';
  const stratumHref = stratumTaskLink(input.links);
  const workers = [input.budget.workers.claude, input.budget.workers.codex, input.budget.workers.agy];
  const activeTasks = input.tasks.filter((t) => t.status !== 'done' && t.status !== 'rejected');

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${input.boardMode !== 'results' && input.actions ? "'self'" : "'none'"}">
<title>${escapeHtml(t.title)}</title>
${BOARD_STYLE}
</head>
<body>
<header>
  <div class="header-inner">
    <div class="brand">
      <h1>${BRAND_MARK}<span>tabane-work</span></h1>
      <div class="stats"><span>${escapeHtml(t.generated(formatTime(input.generatedAt, input.timeZone, t)))}</span>${renderLastStart(input, t)}${identity ? `<span>${t.environment}: <strong>${environmentLabel(identity.local, identity.displayName)}</strong></span>` : ''}<span>${t.mode}: <strong>${escapeHtml(input.budget.mode)}</strong></span><span>${t.totalConcurrency}: <strong>${input.budget.totalConcurrency}</strong></span></div>
    </div>
    ${renderBoardLinks(input.links, t)}
  </div>
</header>

<main>
  ${renderResults(input, t)}
  ${input.environments ? renderEnvironments(input.environments, lang, stratumHref) : ''}
  ${renderLimitStops(input.limitStops ?? [], input.generatedAt, t)}
  <section aria-labelledby="pacing-heading">
    <h2 id="pacing-heading">${t.pacingHeading}</h2>
    <div class="grid">${workers.map((worker) => renderWorkerCard(worker, t)).join('')}</div>
  </section>

  <section aria-labelledby="tasks-heading">
    <h2 id="tasks-heading">${t.tasksHeading} <span class="count">${activeTasks.length}</span>${localLabel}</h2>
    <div class="board-scroll" role="region" aria-label="${t.lanesRegion}" tabindex="0">
      <div class="kanban">${t.lanes.map((lane) => renderLane(lane, input, t)).join('')}</div>
    </div>
    <details class="table-view">
      <summary>${t.tableSummary(activeTasks.length)}</summary>
      <div class="scroll-x" role="region" aria-label="${t.tableRegion}" tabindex="0">
      <table>
      <thead><tr>${t.taskHeaders.map((header) => `<th>${header}</th>`).join('')}</tr></thead>
      <tbody>${activeTasks.length > 0 ? activeTasks.map((task) => renderTaskRow(task, t, local, stratumHref)).join('') : `<tr><td colspan="8" class="meta">${t.noActiveTasks}</td></tr>`}</tbody>
      </table>
      </div>
    </details>
  </section>

  <section aria-labelledby="projects-heading">
    <h2 id="projects-heading">${t.projectsHeading} <span class="count">${input.projects.length}</span>${localLabel}</h2>
    <div class="scroll-x" role="region" aria-labelledby="projects-heading" tabindex="0">
      <table>
      <thead><tr>${t.projectHeaders.map((header, i) => `<th${i >= 2 ? ' class="n"' : ''}>${header}</th>`).join('')}</tr></thead>
      <tbody>${input.projects.length > 0 ? input.projects.map((p) => renderProjectRow(p, input, t)).join('') : `<tr><td colspan="8" class="meta">${t.noProjects}</td></tr>`}</tbody>
      </table>
    </div>
  </section>
  ${renderGoalSections({
    goals: input.goals ?? [], projects: input.projects, tasks: input.tasks, recentStarts: input.recentStarts,
    generatedAt: input.generatedAt, timeZone: input.timeZone, lang,
  }, escapeHtml)}
</main>
</body>
</html>`;
}
