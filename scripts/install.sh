#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
prefix="${PREFIX:-$HOME/.local}"
config="${XDG_CONFIG_HOME:-$HOME/.config}/tabane-work"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
core=''
systemd=false
while (($#)); do
  case "$1" in
    --with-tabane) core="$(cd -- "${2:?expected tabane checkout}" && pwd)"; shift 2 ;;
    --user-units) systemd=true; shift ;;
    *) echo "Usage: install.sh [--with-tabane DIR] [--user-units]" >&2; exit 2 ;;
  esac
done
if "$systemd" && [[ "$prefix" != "$HOME/.local" ]]; then
  echo 'User units require the default ~/.local prefix' >&2
  exit 2
fi

archive_dir="$(mktemp -d "${TMPDIR:-/tmp}/tabane-work-install.XXXXXX")"
trap 'rm -rf -- "$archive_dir"' EXIT
archives=()
pack_cli() {
  local name="$1" source="$2" target="$prefix/bin/$1"
  if [[ -e "$target" || -L "$target" ]]; then
    if [[ ! -L "$target" || "$(readlink "$target")" != "../lib/node_modules/$name/dist/$name.mjs" ]]; then
      echo "Refusing to replace existing $target" >&2
      exit 1
    fi
  fi
  (
    cd -- "$source"
    node -e 'if (require("./package.json").name !== process.argv[1]) throw Error("Unexpected package")' "$name"
    pnpm install --frozen-lockfile
    pnpm pack --out "$archive_dir/$name.tgz"
  )
  archives+=("$archive_dir/$name.tgz")
}
if [[ -n "$core" ]]; then pack_cli tabane "$core"; fi
pack_cli tabane-work "$repo"
npm install --global --prefix "$prefix" --offline --ignore-scripts --no-audit --no-fund -- "${archives[@]}"

umask 077
set -o noclobber
mkdir -p -- "$config"
if [[ ! -e "$config/config.json" && ! -L "$config/config.json" ]]; then
  cat "$repo/examples/config.example.json" > "$config/config.json"
fi
if "$systemd"; then
  mkdir -p -- "$units"
  for file in "$repo"/examples/systemd/*.{service,timer}; do
    target="$units/${file##*/}"
    if [[ -e "$target" || -L "$target" ]]; then
      printf 'Keeping %s\n' "$target"
    else
      cat "$file" > "$target"
    fi
  done
  echo 'User units installed. Run systemctl --user daemon-reload and enable selected timers manually.'
fi
printf 'Installed %s/bin/tabane-work\n' "$prefix"
