#!/usr/bin/env bash
# Publish and render are separate operations so rendering never uploads anything.
set -euo pipefail
umask 077
text_args=()
if [[ $# == 2 && "$1" == publish && "$2" == --share-task-text ]]; then
  text_args=(--share-task-text)
elif [[ $# != 1 || ( "$1" != publish && "$1" != dashboard ) ]]; then
  echo 'Usage: tabane-stratum-sync publish [--share-task-text] | dashboard' >&2
  exit 2
fi
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tabane-view.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
if [[ "$1" == publish ]]; then
  tabane-stratum -o "$scratch/local.html" --share "$scratch/metrics.json" "${text_args[@]}" > /dev/null
  tabane-work results --json --counts-only | tabane work-results publish --trace-file "$scratch/metrics.json" "${text_args[@]}"
else
  out="${TABANE_VIEW_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/tabane/views}"
  mkdir -p -- "$out"
  tabane work-results export > "$scratch/environments.json"
  tabane-stratum --environments "$scratch/environments.json" -o "$out/stratum.html" > "$scratch/report.json"
  TABANE_WORK_ENVIRONMENTS="$scratch/environments.json" tabane-work board -o "$out/work.html"
  tabane build --trace-stdin -o "$out/index.html" < "$scratch/report.json"
fi
