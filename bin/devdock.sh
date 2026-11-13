#!/usr/bin/env bash
# Start DevDock (if it isn't already running) and open its window on Windows.
#
#   bin/devdock.sh            start server in the foreground + open the window
#   bin/devdock.sh --no-open  start server only
#
# The Windows shortcut runs this via `wsl.exe`, so the server lives as long as
# that (hidden) wsl.exe process — which keeps the WSL VM up while your scripts run.

set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

PORT="${DEVDOCK_PORT:-4280}"
URL="http://localhost:${PORT}"

# Load nvm (non-interactive shells don't read ~/.bashrc), so `node` and the
# npm scripts DevDock launches use the same Node you use in your terminal.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null

if ! command -v node >/dev/null; then
  echo "node not found — install Node or nvm in this WSL distro." >&2
  exit 1
fi
[ -d node_modules ] || npm install --no-audit --no-fund

open_window() {
  # Wait for the server, then open an Edge "app" window (no tabs / address bar).
  for _ in $(seq 1 50); do
    curl -fs "$URL/" -o /dev/null 2>/dev/null && break
    sleep 0.1
  done
  if command -v cmd.exe >/dev/null; then
    (cd /mnt/c && cmd.exe /c start "" msedge --app="$URL" >/dev/null 2>&1) ||
      (cd /mnt/c && cmd.exe /c start "" "$URL" >/dev/null 2>&1)
  elif command -v xdg-open >/dev/null; then
    xdg-open "$URL" >/dev/null 2>&1 &
  else
    echo "Open $URL in your browser."
  fi
}

if curl -fs "$URL/" -o /dev/null 2>/dev/null; then
  # Already running: just bring up another window.
  [ "${1:-}" = "--no-open" ] || open_window
  exit 0
fi

[ "${1:-}" = "--no-open" ] || open_window &
exec node server.js
