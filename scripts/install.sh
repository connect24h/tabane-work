#!/usr/bin/env bash
# Portable installer for tabane-work (Linux / macOS).
# Usage:
#   ./scripts/install.sh
#   PREFIX=$HOME/.local ./scripts/install.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
BIN_DIR="${PREFIX}/bin"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tabane-work"
NODE_BIN="${NODE_BIN:-$(command -v node)}"

[[ -n "$NODE_BIN" ]] || { echo "tabane-work install: node (>=22.5) is required" >&2; exit 1; }

echo "Building tabane-work..."
(cd "$REPO_ROOT" && pnpm install --frozen-lockfile && pnpm build)

mkdir -p "$BIN_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

cat > "${BIN_DIR}/tabane-work" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN="\${TABANE_NODE:-$NODE_BIN}"
WORK_SCRIPT="\${TABANE_WORK_SCRIPT:-$REPO_ROOT/dist/tabane-work.mjs}"
exec "\$NODE_BIN" --no-warnings=ExperimentalWarning "\$WORK_SCRIPT" "\$@"
EOF
chmod 755 "${BIN_DIR}/tabane-work"

if [[ ! -f "${CONFIG_DIR}/config.json" ]]; then
  cp "${REPO_ROOT}/examples/config.example.json" "${CONFIG_DIR}/config.json"
  chmod 600 "${CONFIG_DIR}/config.json"
  echo "Initialized local config at ${CONFIG_DIR}/config.json"
fi

echo "Installed ${BIN_DIR}/tabane-work"
echo "Ensure ${BIN_DIR} is in your PATH."
