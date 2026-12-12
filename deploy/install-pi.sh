#!/usr/bin/env bash
# Installs the poller and the web viewer as systemd services so they start on boot.
# Works on a Raspberry Pi or any systemd Linux. Run it as your normal user (it uses sudo
# itself), from a shell where `node -v` already shows 22.13 or newer.
#
#   bash deploy/install-pi.sh                 install and start both services
#   bash deploy/install-pi.sh --port 8080     serve the viewer on another port
#   bash deploy/install-pi.sh --dry-run DIR   only write the filled-in unit files into DIR
#   bash deploy/install-pi.sh --uninstall     stop and remove both services
#
# The services run as the user who runs this script, from the folder this repo is in,
# using the node binary found now. Re-run the script after moving the folder or
# changing Node versions.
set -euo pipefail

PORT=3000
DRY_RUN_DIR=""
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --dry-run) DRY_RUN_DIR="${2:?--dry-run needs a directory}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

SERVICES="spotscrub-poller spotscrub-server"
UNIT_DIR=/etc/systemd/system
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

if [ "$UNINSTALL" -eq 1 ]; then
  for s in $SERVICES; do
    $SUDO systemctl disable --now "$s" 2>/dev/null || true
    $SUDO rm -f "$UNIT_DIR/$s.service"
  done
  $SUDO systemctl daemon-reload
  echo "Removed. Your spots.db was left in place."
  exit 0
fi

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node was not found on PATH. Install Node 22.13 or newer first (see README)." >&2; exit 1; }
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Node $("$NODE" -v) is too old; this project needs 22.13 or newer (see README)." >&2; exit 1; }
case "$PORT" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 2 ;; esac

RUN_USER="${SUDO_USER:-$(id -un)}"
[ "$RUN_USER" = root ] && echo "warning: the services will run as root. Run this script as a normal user instead." >&2

render() {  # render <template> <output>
  sed -e "s|@USER@|$RUN_USER|g" -e "s|@DIR@|$DIR|g" -e "s|@NODE@|$NODE|g" -e "s|@PORT@|$PORT|g" "$1" > "$2"
}

if [ -n "$DRY_RUN_DIR" ]; then
  mkdir -p "$DRY_RUN_DIR"
  for s in $SERVICES; do render "$DIR/deploy/$s.service" "$DRY_RUN_DIR/$s.service"; done
  echo "Wrote unit files to $DRY_RUN_DIR"
  exit 0
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
for s in $SERVICES; do
  render "$DIR/deploy/$s.service" "$TMP/$s.service"
  $SUDO install -m 644 "$TMP/$s.service" "$UNIT_DIR/$s.service"
done
$SUDO systemctl daemon-reload
$SUDO systemctl enable --now $(for s in $SERVICES; do printf '%s.service ' "$s"; done)

echo
echo "Both services are installed and running."
echo "  Viewer:  http://$(hostname).local:$PORT   (or http://<this machine's IP>:$PORT)"
echo "  Logs:    journalctl -u spotscrub-poller -f"
echo "           journalctl -u spotscrub-server -f"
