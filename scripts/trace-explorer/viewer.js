'use strict';
const $ = (id) => document.getElementById(id);
const {
  rows,
  until,
  partial,
  local = 'local',
  sources = [],
  tasks: taskInfo = {},
} = JSON.parse($('data').textContent);
const keyOf = (r) => (r.env ?? local) + ':' + r.taskId;
const task = (key) => {
  const [env, id] = key.split(':');
  return sources.length ? taskInfo[env]?.[id] : env === local ? taskInfo[id] : undefined;
};
const title = (key) =>
  task(key)?.title || (key.startsWith(local + ':') ? 'タイトル未登録' : 'タスク名は共有されていません');
const envName = (id) => {
  const name = sources.find((s) => s.env === id)?.displayName;
  return name ? name + ' (' + id + ')' : id;
};
const label = (key) => {
  const name = sources.find((s) => s.env === key.split(':')[0])?.displayName;
  return name ? name + ' (' + key + ')' : key;
};
for (const source of sources) {
  $('env').add(new Option(envName(source.env) + ' · ' + date(source.until), source.env));
}
$('env').hidden = !sources.length;

const fmt = (n) => n.toLocaleString('ja-JP');
const short = (n) => Intl.NumberFormat('ja', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const duration = (n) =>
  n >= 3600000
    ? (n / 3600000).toFixed(1) + '時間'
    : n >= 60000
      ? Math.round(n / 60000) + '分'
      : (n / 1000).toFixed(1) + '秒';
function date(n) {
  return new Date(n).toLocaleString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
const day = (n) => new Date(n).toLocaleDateString('sv-SE');
const names = { claude: 'Claude Code', codex: 'Codex' };
const role = (r) => (r.review === null ? '実装' : 'レビュー ' + r.review);
const issues = Object.fromEntries([...$('issue').options].map((o) => [o.value, o.text]));
const sum = (rs, key) => (key === 'runs' ? rs.length : rs.reduce((n, r) => n + r[key], 0));
const dot = (h) => '<i class="dot ' + h + '"></i>' + names[h];
const empty = '<p class="empty">該当するセッションがありません。条件を変更してください。</p>';
const groups = (rs, key) =>
  Array.from(
    rs.reduce((m, r) => {
      const k = key(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
      return m;
    }, new Map()),
  );
let selected = null,
  filterDay = '',
  visible = [];
$('stamp').textContent = date(until) + ' 集計';
if (partial) {
  $('notice').hidden = false;
  $('notice').textContent = '解析できなかったログや対象件数の制限があるため、一部の結果を表示しています。';
}
function graph(rs) {
  const metric = $('metric').value;
  const byDay = groups(rs, (r) => day(r.startedAt)).sort(([a], [b]) => a.localeCompare(b));
  const peak = Math.max(1, ...byDay.map(([, items]) => sum(items, metric)));
  $('chart').innerHTML =
    byDay
      .map(([d, items]) => {
        const total = sum(items, metric),
          c = sum(
            items.filter((r) => r.harness === 'claude'),
            metric,
          );
        const show = (n) => (metric === 'durationMs' ? duration(n) : short(n));
        return (
          '<button data-day="' +
          d +
          '" aria-pressed="' +
          (filterDay === d) +
          '" title="' +
          d +
          ' · Claude Code ' +
          show(c) +
          ' / Codex ' +
          show(total - c) +
          '"><b>' +
          show(total) +
          '</b><div style="width:100%;display:grid;justify-items:center"><i style="height:' +
          (c / peak) * 85 +
          'px"></i><i class="codex" style="height:' +
          ((total - c) / peak) * 85 +
          'px"></i></div>' +
          d.slice(5).replace('-', '/') +
          '</button>'
        );
      })
      .join('') || empty;
  $('clearDay').disabled = !filterDay;
  if (!filterDay) $('chart').scrollLeft = $('chart').scrollWidth;
}
function compare(rs) {
  $('count').textContent = fmt(rs.length) + ' セッション';
  $('compare').innerHTML =
    '<table><thead><tr><th>対象</th><th>実行</th><th>ツール呼び出し</th><th>エラー</th><th>トークン</th></tr></thead><tbody>' +
    ['claude', 'codex', 'all']
      .map((h) => {
        const g = rs.filter((r) => h === 'all' || r.harness === h);
        return (
          '<tr><td>' +
          (h === 'all' ? '<b>合計</b>' : dot(h)) +
          '</td>' +
          ['runs', 'toolCalls', 'toolErrors', 'tokens']
            .map(
              (k) =>
                '<td title="' + fmt(sum(g, k)) + '">' + (k === 'tokens' ? short : fmt)(sum(g, k)) + '</td>',
            )
            .join('') +
          '</tr>'
        );
      })
      .join('') +
    '</tbody></table><p style="margin-top:12px">累計 ' +
    duration(sum(rs, 'durationMs')) +
    '　異常を検知したセッション ' +
    rs.filter((r) => Object.keys(r.anomalies).length).length +
    '件</p>';
}
function detail() {
  const rs = visible.filter((r) => keyOf(r) === selected).sort((a, b) => a.startedAt - b.startedAt);
  if (!rs.length) {
    $('detail').innerHTML = empty;
    return;
  }
  const start = rs[0].startedAt,
    end = Math.max(...rs.map((r) => r.startedAt + r.durationMs));
  const pos = (n) => (100 * n) / Math.max(1, end - start);
  $('detail').innerHTML =
    '<div class="bar"><h2></h2><small>' +
    rs.length +
    ' セッション</small></div><div class="task-info"><h3></h3><p></p></div><div class="summary line"><b>' +
    fmt(sum(rs, 'tokens')) +
    ' トークン</b><span>累計 ' +
    duration(sum(rs, 'durationMs')) +
    '</span><span>ツールエラー ' +
    sum(rs, 'toolErrors') +
    '件</span></div><div class="line ruler"><span>' +
    date(start) +
    '</span><span>' +
    date(end) +
    '</span></div>' +
    rs
      .map(
        (r) =>
          '<article class="run"><div class="line"><b>' +
          dot(r.harness) +
          '　' +
          role(r) +
          '</b><small>' +
          date(r.startedAt) +
          ' 開始</small></div><div class="lane"><i class="' +
          r.harness +
          '" style="left:min(calc(100% - 3px),' +
          pos(r.startedAt - start) +
          '%);width:' +
          pos(r.durationMs) +
          '%"></i></div>' +
          Object.entries(r.anomalies)
            .map(([k, n]) => '<b class="err">' + issues[k] + ' × ' + n + '　</b>')
            .join('') +
          '<div class="line"><span>' +
          duration(r.durationMs) +
          '</span><span>' +
          fmt(r.tokens) +
          ' トークン</span><span>' +
          fmt(r.events) +
          ' イベント</span><span>ツール ' +
          r.toolCalls +
          '回</span><b class="' +
          (r.toolErrors ? 'err' : '') +
          '">エラー ' +
          r.toolErrors +
          '件</b></div></article>',
      )
      .join('');
  $('detail').querySelector('h2').textContent = label(selected) + '　実行履歴';
  $('detail').querySelector('h3').textContent = title(selected);
  const summary = $('detail').querySelector('.task-info p');
  summary.textContent = task(selected)?.summary ?? '';
  summary.hidden = !summary.textContent || summary.textContent === title(selected);
  $('detail').scrollTop = 0;
}
function render() {
  const q = $('query').value.trim().toLowerCase(),
    exact = /^([a-z0-9-]+):#?(\d+)$/.exec(q),
    agent = $('agent').value,
    issue = $('issue').value,
    phase = $('role').value;
  const rs = rows.filter(
    (r) =>
      (!$('env').value || r.env === $('env').value) &&
      (exact
        ? keyOf(r) === exact[1] + ':' + exact[2]
        : q.startsWith('#')
        ? String(r.taskId) === q.slice(1)
        : String(r.taskId).includes(q) || title(keyOf(r)).toLowerCase().includes(q) ||
          envName(r.env ?? local).toLowerCase().includes(q)) &&
      (!agent || r.harness === agent) &&
      (!phase || (phase === 'work') === (r.review === null)) &&
      (!issue ||
        (issue === 'errors'
          ? r.toolErrors
          : issue === 'any'
            ? Object.keys(r.anomalies).length
            : r.anomalies[issue])),
  );
  graph(rs);
  visible = rs.filter((r) => !filterDay || day(r.startedAt) === filterDay);
  compare(visible);
  const key = $('order').value;
  const tasks = groups(visible, keyOf)
    .map(([id, items]) => ({
      id,
      items,
      score: key === 'recent' ? Math.max(...items.map((r) => r.startedAt)) : sum(items, key),
    }))
    .sort((a, b) => b.score - a.score || b.id.localeCompare(a.id));
  if (!tasks.some((t) => t.id === selected)) selected = tasks[0]?.id;
  const max = Math.max(1, ...tasks.map((t) => t.items.length));
  $('tasks').textContent = 'タスク ' + tasks.length + '件';
  $('save').disabled = !visible.length;
  $('list').innerHTML =
    tasks
      .map(({ id, items }) => {
        const errors = sum(items, 'toolErrors');
        return (
          '<button data-id="' +
          id +
          '" aria-pressed="' +
          (selected === id) +
          '"><span class="line"><b class="task-id"></b><span class="' +
          (errors ? 'err' : '') +
          '">エラー ' +
          errors +
          '件</span></span><span class="task-name"></span><span class="track">' +
          ['claude', 'codex']
            .map(
              (h) =>
                '<i class="' +
                h +
                '" style="width:' +
                (100 * items.filter((r) => r.harness === h).length) / max +
                '%"></i>',
            )
            .join('') +
          '</span><small class="line"><span>' +
          items.length +
          '回</span><span>' +
          duration(sum(items, 'durationMs')) +
          '</span><span>' +
          short(sum(items, 'tokens')) +
          ' トークン</span></small></button>'
        );
      })
      .join('') || empty;
  for (const el of $('list').querySelectorAll('button')) {
    el.querySelector('.task-id').textContent = label(el.dataset.id);
    el.querySelector('.task-name').textContent = title(el.dataset.id);
  }
  detail();
}
$('list').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  selected = b.dataset.id;
  history.replaceState(null, '', '#task-' + selected);
  for (const a of $('list').querySelectorAll('button')) a.setAttribute('aria-pressed', String(a === b));
  detail();
  if (innerWidth <= 980) $('focus').scrollIntoView();
};
$('chart').onclick = (e) => {
  const d = e.target.closest('button')?.dataset.day;
  if (d) {
    filterDay = filterDay === d ? '' : d;
    render();
  }
};
$('clearDay').onclick = () => {
  filterDay = '';
  render();
};
$('filters').oninput = () => {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  $('list').scrollTop = 0;
  filterDay = '';
  render();
};
$('filters').onsubmit = (e) => e.preventDefault();
$('filters').onreset = () => {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  filterDay = '';
  selected = null;
  $('order').selectedIndex = 0;
  $('metric').selectedIndex = 0;
  setTimeout(render, 0);
};
$('order').onchange = () => {
  selected = null;
  $('list').scrollTop = 0;
  render();
};
$('metric').onchange = render;
$('refresh').onclick = () => location.reload();
$('save').onclick = () => {
  const keys = [
    'env',
    'taskId',
    'taskKey',
    'harness',
    'review',
    'startedAt',
    'durationMs',
    'events',
    'toolCalls',
    'toolErrors',
    'tokens',
  ];
  const csv = [
    keys.join(','),
    ...visible.map((r) =>
      keys
        .map((k) =>
          k === 'env' ? (r.env ?? local) : k === 'taskKey' ? keyOf(r) :
            k === 'startedAt' ? new Date(r[k]).toISOString() : r[k],
        )
        .join(','),
    ),
  ].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'stratum.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
function openTask() {
  const match = /^#task-(?:([a-z0-9-]+):)?(\d+)$/.exec(location.hash);
  if (match) {
    const env = match[1] ?? local;
    selected = env + ':' + match[2];
    $('env').value = sources.some((source) => source.env === env) ? env : '';
    $('query').value = selected;
  }
  render();
  if (match && visible.length) $('focus').scrollIntoView();
}
openTask();
window.addEventListener('hashchange', openTask);
