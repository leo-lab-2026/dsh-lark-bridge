#!/usr/bin/env bash
# dsh-lark-bridge migration / health helper (repository-only; not in npm files).
# It never writes the DSH profile, node_modules, global skills, or ~/.local/bin.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-node}"

usage() {
  cat <<'EOF'
Usage:
  bash install.sh --migrate [--dsh-home DIR] [--data-dir DIR] [--profile-dir DIR] [--overlay PATH ...]
      Capture legacy v0.5 bundle/profile/home/overlay/data into migration-input/.
      Run this BEFORE removing the old v0.5 link/bundle.
  bash install.sh --check
      Print environment and migration readiness (read-only).
  bash install.sh --help

This script does not install packages or edit the DSH profile. Use the official
plugin manager (Plugins / dsh plugin --profile ...) for installation.
EOF
}

if [ "${1:-}" = "" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  usage
  exit 0
fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "install.sh: Node.js is required (${NODE_BIN})" >&2
  exit 1
fi

case "${1:-}" in
  --migrate)
    shift
    exec "$NODE_BIN" "$SCRIPT_DIR/bin/dsh-feishu.mjs" migrate-capture "$@"
    ;;
  --check)
    exec "$NODE_BIN" "$SCRIPT_DIR/bin/dsh-feishu.mjs" health
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
