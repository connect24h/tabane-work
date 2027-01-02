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
  tabane-work results --json --counts-only > "$scratch/counts.json"
  tabane-stratum -o "$scratch/local.html" --share "$scratch/metrics.json" "${text_args[@]}" > /dev/null
  tabane work-results publish --trace-file "$scratch/metrics.json" "${text_args[@]}" < "$scratch/counts.json"
else
  out="${TABANE_VIEW_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/tabane/views}"
  mkdir -p -- "$out"
  stage="$(mktemp -d "$out/.refresh.XXXXXXXX")"
  trap 'rm -rf -- "$scratch" "$stage"' EXIT
  tabane work-results export > "$scratch/environments.json"
  # Create the local DB through the board CLI before the read-only trace collector opens it.
  TABANE_WORK_ENVIRONMENTS="$scratch/environments.json" tabane-work board -o "$stage/work.html" > /dev/null
  tabane-stratum --environments "$scratch/environments.json" -o "$stage/stratum.html" > "$scratch/report.json"
  tabane build --trace-stdin -o "$stage/index.html" < "$scratch/report.json" > /dev/null
  # A failed build must leave the previous pages in place.
  for page in stratum work index; do
    test -s "$stage/$page.html" && [[ ! -d "$out/$page.html" ]] || exit 1
  done
  for page in stratum work index; do
    mv -f -- "$stage/$page.html" "$out/$page.html"
  done
  printf 'Dashboard: %s/index.html\n' "$out"
fi
