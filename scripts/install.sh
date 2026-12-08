#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
prefix="${PREFIX:-$HOME/.local}"
config="${XDG_CONFIG_HOME:-$HOME/.config}/tabane-work"
archive_dir="$(mktemp -d "${TMPDIR:-/tmp}/tabane-work-install.XXXXXX")"
trap 'rm -rf -- "$archive_dir"' EXIT

cd -- "$repo"
pnpm install --frozen-lockfile
pnpm pack --pack-destination "$archive_dir"
archives=("$archive_dir"/tabane-work-*.tgz)
if [[ "${#archives[@]}" -ne 1 || ! -f "${archives[0]}" ]]; then
  echo "tabane-work install: expected one package archive" >&2
  exit 1
fi
npm install --global --prefix "$prefix" --offline --ignore-scripts --no-audit --no-fund -- "${archives[0]}"

if [[ ! -e "$config/config.json" && ! -L "$config/config.json" ]]; then
  (
    umask 077
    set -o noclobber
    mkdir -p -- "$config"
    cat "$repo/examples/config.example.json" > "$config/config.json"
  )
fi
printf 'Installed %s/bin/tabane-work\n' "$prefix"
