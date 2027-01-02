#!/usr/bin/env bash
# Pass an isolated tabane checkout. Both projects run prepack builds.
set -euo pipefail
repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
core="$(cd -- "${1:?provide a tabane checkout}" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tabane-work-check.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
export npm_config_store_dir="$(pnpm store path | sed 's,/v[0-9]*$,,')"
export HOME="$scratch" XDG_CONFIG_HOME="$scratch/.config" XDG_STATE_HOME="$scratch/.local/state"
unset PREFIX TABANE_CONFIG_DIR TABANE_STATE_DIR TABANE_WORK_ENVIRONMENTS TABANE_WORK_DB TABANE_WORK_CONFIG TABANE_WORK_STATE_DIR PARDEV_HOME TABANE_CORE_BIN TABANE_CORE_SCRIPT
export PATH="$HOME/.local/bin:$PATH"
checkout="$HOME/existing project"
git init -q -b develop "$checkout"
git -C "$checkout" -c user.name=Example -c user.email=demo@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q --allow-empty -m initial
mkdir "$checkout/subdir"
for arg in "demo|$checkout|missing" "demo|$checkout/subdir|develop" "Invalid|$checkout|develop"; do
  IFS='|' read -r id path branch <<< "$arg"
  if bash "$repo/scripts/install.sh" --register "$id" "$path" "$branch" >/dev/null 2>&1; then exit 1; fi
  test ! -e "$HOME/.local/bin/tabane-work"
done
install_pair() { bash "$repo/scripts/install.sh" --with-tabane "$core" --user-units --register existing "$checkout" develop; }
install_pair
test -x "$HOME/.local/bin/tabane"
test -x "$HOME/.local/bin/tabane-work"
tabane-work project list --json | node -e '
const rows = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
require("node:assert/strict").deepEqual(rows.map(p=>[p.id,p.enabled,p.defaultBranch]),[["existing",false,"develop"]]);'
tabane-work project add --id existing --test true
tabane-work project enable existing
tabane init --env demo --storage folder --path "$HOME/ledger" --time-zone UTC --account codex=demo
tabane collect
tabane status --json >/dev/null
git init -q -b main "$HOME/demo"
tabane-work project add --id demo --repo "$HOME/demo" --test true
tabane-work task add --project demo --title 'Fixture' --kind implement --require test
tabane-work sync
tabane-work dispatch --dry-run
tabane-work board
tabane-work morning --save
test -s "$XDG_STATE_HOME/tabane/morning/latest.md"
tabane-work merge-local --project demo
tabane-work task propose --project demo --title "Private proposed task"
tabane-work task done 1
tabane-work results --json --counts-only | tabane work-results publish
test -s "$HOME/ledger/work/demo.json.age"
tabane build -o "$HOME/report.html"
grep -Eq '(No activity|作業なし): existing' "$HOME/report.html"
grep -q work-project-demo "$HOME/report.html"
if grep -q Fixture "$HOME/report.html"; then echo "Unexpected task title in counts-only report" >&2; exit 1; fi
units="$XDG_CONFIG_HOME/systemd/user"
for name in dispatch board collect morning results merge@; do
  test -s "$units/tabane-work-$name.timer"
  test -s "$units/tabane-work-$name.service"
done
for role in publish dashboard; do
  test -s "$units/tabane-stratum-$role.timer"
  grep -Fq "tabane-stratum-sync $role" "$units/tabane-stratum-$role.service"
done
echo '# custom' >> "$units/tabane-work-morning.timer"
printf '{"lang":"ja"}\n' > "$XDG_CONFIG_HOME/tabane-work/config.json"
install_pair
tabane-work project list --json | node -e '
const row = JSON.parse(require("node:fs").readFileSync(0,"utf8")).find(p=>p.id==="existing");
require("node:assert/strict").deepEqual([row.enabled,row.defaultBranch,row.testCommand],[true,"develop","true"]);'
grep -q custom "$units/tabane-work-morning.timer"
grep -q '"ja"' "$XDG_CONFIG_HOME/tabane-work/config.json"
tabane-work task list --json | grep -q Fixture
node "$repo/scripts/smoke-package.mjs" "$HOME/.local/bin/tabane-work"
