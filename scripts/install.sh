#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
prefix="${PREFIX:-$HOME/.local}"
config="${XDG_CONFIG_HOME:-$HOME/.config}/tabane-work"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
core=''
trace=''
systemd=false
while (($#)); do
  case "$1" in
    --with-tabane) core="$(cd -- "${2:?expected tabane checkout}" && pwd)"; shift 2 ;;
    --with-stratum) trace="$(cd -- "${2:?expected stratum-trace checkout}" && pwd)"; shift 2 ;;
    --all) core="$(cd -- "$repo/../tabane" && pwd)"; trace="$(cd -- "$repo/../stratum-trace" && pwd)"; shift ;;
    --user-units) systemd=true; shift ;;
    *) echo "Usage: install.sh [--all | --with-tabane DIR --with-stratum DIR] [--user-units]" >&2; exit 2 ;;
  esac
done
if "$systemd" && [[ "$prefix" != "$HOME/.local" ]]; then
  echo 'User units require the default ~/.local prefix' >&2
  exit 2
fi

archive_dir="$(mktemp -d "${TMPDIR:-/tmp}/tabane-work-install.XXXXXX")"
trap 'rm -rf -- "$archive_dir"' EXIT
managed_link() {
  if [[ -e "$1" || -L "$1" ]]; then
    if [[ ! -L "$1" || "$(readlink "$1")" != "$2" ]]; then
      echo "Refusing to replace existing $1" >&2
      exit 1
    fi
  fi
}
managed_link "$prefix/bin/tabane-stratum" "../lib/node_modules/tabane-work/dist/tabane-stratum.mjs"
managed_link "$prefix/bin/tabane-stratum-sync" "../lib/node_modules/tabane-work/scripts/stratum-sync.sh"
trace_link="../lib/stratum-trace/stratum-trace"
if [[ -n "$trace" ]]; then
  managed_link "$prefix/bin/stratum-trace" "$trace_link"
  command -v cargo >/dev/null || { echo "Install Rust and Cargo before --with-stratum" >&2; exit 1; }
  (cd "$trace" && cargo build --release --locked --bin stratum-trace --target-dir "$trace/target")
fi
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

if [[ -n "$trace" ]]; then
  mkdir -p "$prefix/lib/stratum-trace"
  install -m 755 "$trace/target/release/stratum-trace" "$prefix/lib/stratum-trace/stratum-trace.next"
  mv -f "$prefix/lib/stratum-trace/stratum-trace.next" "$prefix/lib/stratum-trace/stratum-trace"
  if [[ ! -L "$prefix/bin/stratum-trace" ]]; then ln -s "$trace_link" "$prefix/bin/stratum-trace"; fi
fi
if [[ -L "$prefix/bin/stratum-trace" && "$(readlink "$prefix/bin/stratum-trace")" == "$trace_link" ]]; then
  sibling="$prefix/lib/node_modules/tabane-work/dist/stratum-trace"
  managed_link "$sibling" "../../../../bin/stratum-trace"
  if [[ ! -L "$sibling" ]]; then ln -s "../../../../bin/stratum-trace" "$sibling"; fi
fi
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
