#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
prefix="${PREFIX:-$HOME/.local}"
config="${XDG_CONFIG_HOME:-$HOME/.config}/tabane-work"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
core=''
trace=''
systemd=false
enable=false
sender='results'
project_id=''
usage() {
  cat <<'HELP'
Usage: install.sh [--all | --with-tabane DIR --with-stratum DIR] [--user-units]
                  [--enable] [--sender results|stratum|none] [--register ID REPO BRANCH]
  --all           Install tabane, tabane-work and stratum-trace from sibling checkouts.
  --register      Add one existing Git checkout, initially paused. Keep existing settings.
  --user-units    Install optional Linux user units without enabling them.
  --enable        Install the user units, then enable+start the default operating set in one
                  step: the dispatch scanner, the morning digest and one sender timer. Also
                  enables linger (loginctl) so the timers run without an active login session.
  --sender KIND   Which sender to enable with --enable: results (encrypted counts, default),
                  stratum (counts and session metrics) or none. Enable only one sender.
HELP
}
while (($#)); do
  case "$1" in
    --with-tabane) core="$(cd -- "${2:?expected tabane checkout}" && pwd)"; shift 2 ;;
    --with-stratum) trace="$(cd -- "${2:?expected stratum-trace checkout}" && pwd)"; shift 2 ;;
    --all) core="$(cd -- "$repo/../tabane" && pwd)"; trace="$(cd -- "$repo/../stratum-trace" && pwd)"; shift ;;
    --user-units) systemd=true; shift ;;
    --enable) systemd=true; enable=true; shift ;;
    --sender) sender="${2:?expected results|stratum|none}"; shift 2 ;;
    --register)
      if [[ $# -lt 4 || -n "$project_id" || ! "$2" =~ ^[a-z0-9][a-z0-9._-]{0,62}$ ]]; then
        echo 'Specify one project ID (1-63 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit).' >&2
        usage >&2
        exit 2
      fi
      project_id="$2"
      project_dir="$(CDPATH= cd -P -- "${3:?expected checkout directory}" && pwd -P)"
      project_branch="${4:?expected local branch}"
      shift 4 ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if "$systemd" && [[ "$prefix" != "$HOME/.local" ]]; then
  echo 'User units require the default ~/.local prefix' >&2
  exit 2
fi
case "$sender" in
  results|stratum|none) ;;
  *) echo 'Invalid --sender: expected results, stratum or none' >&2; exit 2 ;;
esac

if [[ -n "$project_id" ]]; then
  git_cmd=(git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$project_dir")
  if [[ "$("${git_cmd[@]}" rev-parse --show-toplevel)" != "$project_dir" ]]; then
    echo 'Specify the root of an existing Git checkout.' >&2
    exit 2
  fi
  if [[ "$project_branch" == -* ]] || ! git check-ref-format "refs/heads/$project_branch" ||
     ! "${git_cmd[@]}" show-ref --verify --quiet "refs/heads/$project_branch"; then
    echo 'Specify a local branch with at least one commit. Check git branch --list.' >&2
    exit 2
  fi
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
  if "$enable"; then
    # Persist the user manager via linger so the timers fire without an active login session.
    if command -v loginctl >/dev/null 2>&1; then
      loginctl enable-linger "$(id -un)" 2>/dev/null \
        || printf 'Could not enable linger; run: sudo loginctl enable-linger %s (otherwise timers fire only during an active login session).\n' "$(id -un)" >&2
    fi
    timers=(tabane-work-dispatch.timer tabane-work-morning.timer)
    case "$sender" in
      results) timers+=(tabane-work-results.timer) ;;
      stratum) timers+=(tabane-stratum-publish.timer) ;;
      none) : ;;
    esac
    if systemctl --user daemon-reload 2>/dev/null; then
      systemctl --user enable --now "${timers[@]}"
      printf 'Enabled timers: %s\n' "${timers[*]}"
    else
      printf 'systemctl --user is unavailable (no user session bus).\n' >&2
      printf 'Finish with: systemctl --user daemon-reload && systemctl --user enable --now %s\n' "${timers[*]}" >&2
    fi
    echo 'Sender follows --sender (results=counts, stratum=counts and metrics, none=skip); enable only one sender to avoid double publishing.'
  else
    echo 'User units installed. Run systemctl --user daemon-reload and enable selected timers manually, or re-run with --enable.'
    echo 'Sender: choose tabane-work-results.timer (counts) OR tabane-stratum-publish.timer (counts and metrics).'
    echo 'Dashboard: tabane-stratum-dashboard.timer refreshes all three pages in the private views directory.'
    echo 'Stratum timers require stratum-trace and tabane. Check the user service PATH for Node.js.'
  fi
fi
printf 'Installed %s/bin/tabane-work\n' "$prefix"

if [[ -n "$project_id" ]]; then
  "$prefix/bin/tabane-work" project add --if-new --paused --id "$project_id" --repo "$project_dir" --branch "$project_branch"
  printf 'New registrations start paused. Review with tabane-work project list, then run tabane-work project enable %s when ready.\n' "$project_id"
fi
