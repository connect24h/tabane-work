#!/usr/bin/env bash
# Run with the isolated --all installation on PATH. Never connect to a real ledger.
set -euo pipefail
umask 077
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tabane-traces.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
unset TABANE_CONFIG_DIR TABANE_STATE_DIR TABANE_WORK_DB TABANE_WORK_CONFIG TABANE_WORK_STATE_DIR TABANE_WORK_STRATUM_TRACE TABANE_WORK_ENVIRONMENTS TABANE_WORK_CLAUDE_PROJECTS_DIR TABANE_WORK_CODEX_SESSIONS_DIR TABANE_CORE_BIN TABANE_CORE_SCRIPT PARDEV_HOME
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
cd "$scratch"
git init -q --bare -b main remote
use_env() {
  export HOME="$scratch/$1"
  export XDG_CONFIG_HOME="$HOME/.config" XDG_STATE_HOME="$HOME/.local/state"
  mkdir -p "$HOME"
  cd "$HOME"
}
# A dashboard-only installation has no local projects and no task DB yet.
use_env reader
tabane init --env reader --storage folder --path "$HOME/ledger" --time-zone UTC --account codex=demo > init.log
tabane-stratum-sync dashboard
for page in index work stratum; do test -s "$XDG_STATE_HOME/tabane/views/$page.html"; done
echo 'A dashboard with no local DB started successfully.'

key=()
for env in east west; do
  use_env "$env"
  git clone -q "$scratch/remote" ledger
  tabane init --env "$env" --display-name "Demo $env" --storage git --path "$HOME/ledger" --time-zone UTC --account claude=demo "${key[@]}" > init.log
  if [[ "$env" == east ]]; then
    recipient="$(sed -n 's/^Dashboard public key: //p' init.log)"
    [[ "$recipient" == age1* ]]
    key=(--dashboard-key "$recipient")
  fi
  git init -q -b main repo
  tabane-work project add --id "demo-$env" --repo "$HOME/repo" --test true >/dev/null
  tabane-work task add --project "demo-$env" --title "PRIVATE-$env" --kind implement --require test >/dev/null
  logs="$HOME/.claude/projects/-tmp-t1-worktree-checkout-demo"
  mkdir -p "$logs"
  cat > "$logs/session.jsonl" <<'JSON'
{"timestamp":"2026-04-02T09:00:00Z","type":"user","sessionId":"demo","message":{"content":[{"type":"text","text":"PRIVATE-prompt"}]}}
{"timestamp":"2026-04-02T09:00:01Z","type":"assistant","sessionId":"demo","message":{"content":[{"type":"text","text":"OK"}]}}
JSON
  tabane-stratum --share metrics.json > report.json
  node -e "require('node:assert/strict').equal(require('./metrics.json').rows.length,1)"
  ! grep -q PRIVATE metrics.json || exit 1
  tabane-work results --json --counts-only | tabane work-results publish --trace-file metrics.json
  test -s "ledger/work/$env.json.age"
done
use_env east
tabane work-results export > environments.json
TABANE_WORK_ENVIRONMENTS="$HOME/environments.json" tabane-work board -o work.html
tabane-stratum --environments environments.json --share local.json > report.json
tabane build --trace-stdin -o index.html <report.json
node <<'JS'
const fs=require('node:fs'),assert=require('node:assert/strict');
const html=fs.readFileSync('stratum.html','utf8');
const d=JSON.parse(html.split('id="data">')[1].split('</script>')[0]);
assert.deepEqual(d.rows.map(r=>[r.env,r.taskId]),[['east',1],['west',1]]);
assert.equal(require('./local.json').rows.length,1);
assert.doesNotMatch(html,/PRIVATE-west|PRIVATE-prompt/);
assert.match(html,/PRIVATE-east/);
assert.doesNotMatch(fs.readFileSync('environments.json','utf8'),/PRIVATE/);
for(const file of ['work.html','index.html']){
 const page=fs.readFileSync(file,'utf8');
 assert.match(page,/demo-west/);assert.match(page,/demo-east/);
}
JS
echo 'Encrypted Git snapshots, duplicate task IDs, local-only metadata and all three pages passed.'
tabane-stratum-sync publish
TABANE_VIEW_DIR="$HOME/views" tabane-stratum-sync dashboard
for page in index work stratum; do test -s "views/$page.html"; done
grep -q demo-west views/work.html
grep -q '"env":"west"' views/stratum.html
echo 'Installed publish/dashboard commands passed.'

# A second writer opts in and out. The reader must never substitute its own title.
use_env west
tabane-stratum-sync publish --share-task-text
use_env east
TABANE_VIEW_DIR="$HOME/views" tabane-stratum-sync dashboard
node <<'JS'
const fs=require('node:fs'),assert=require('node:assert/strict');
const html=fs.readFileSync('views/stratum.html','utf8');
const snapshot=JSON.parse(html.split('id="data">')[1].split('</script>')[0]);
assert.equal(snapshot.tasks.east[1].title,'PRIVATE-east');
assert.equal(snapshot.tasks.west[1].title,'PRIVATE-west');
assert.doesNotMatch(html,/PRIVATE-prompt/);
const board=fs.readFileSync('views/work.html','utf8');
for (const text of ['Demo west','west:1','PRIVATE-west']) assert.ok(board.includes(text),text);
JS
use_env west
tabane-stratum-sync publish
use_env east
TABANE_VIEW_DIR="$HOME/views" tabane-stratum-sync dashboard
if grep -q PRIVATE-west views/{work,stratum}.html; then exit 1; fi
echo 'Environment labels, task keys and opt-in preview replacement passed.'

# A new writer can join after the first dashboard build, even without sessions.
use_env north
git clone -q "$scratch/remote" ledger
tabane init --env north --storage git --path "$HOME/ledger" --time-zone UTC --account claude=demo "${key[@]}" > init.log
git init -q -b main repo
for id in demo-north next-project; do
  use_env north
  tabane-work project add --id "$id" --repo "$HOME/repo" --test true >/dev/null
  tabane-stratum-sync publish
  use_env east
  TABANE_VIEW_DIR="$HOME/views" tabane-stratum-sync dashboard
  node - "$id" <<'JS'
const fs = require('node:fs'), assert = require('node:assert/strict');
const page = fs.readFileSync('views/work.html','utf8');
const results = page.split('id="results-heading"')[1].split('</section>')[0];
for (const id of ['demo-east','demo-west','demo-north',process.argv[2]]) assert.ok(results.includes('>'+id+'<'),id);
assert.ok(!page.split('id="projects-heading"')[1].split('</section>')[0].includes('demo-north'));
assert.ok(fs.readFileSync('views/index.html','utf8').includes(process.argv[2]));
JS
done
echo 'A new writer without traces and its next project appeared on the existing dashboard.'

# Simulate a failure at the last rendering step and compare all three previous pages.
mkdir fake
cat > fake/tabane <<'SH'
#!/usr/bin/env bash
if [[ "$1" == build ]]; then exit 42; fi
exec "$REAL_TABANE" "$@"
SH
chmod +x fake/tabane
cp -R views before
status=0
REAL_TABANE="$(command -v tabane)" PATH="$HOME/fake:$PATH" TABANE_VIEW_DIR="$HOME/views" tabane-stratum-sync dashboard || status=$?
[[ "$status" == 42 ]]
diff -r before views
echo 'A failed refresh preserved the previous dashboard.'
