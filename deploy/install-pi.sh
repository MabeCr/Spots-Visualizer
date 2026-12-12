#!/usr/bin/env bash
# Installs the poller and the web viewer as systemd services so they start on boot.
# Works on a Raspberry Pi or any systemd Linux. Run it as your normal user (it uses sudo
# itself), from a shell where `node -v` already shows 22.13 or newer.
#
#   bash deploy/install-pi.sh                 install and start both services
#   bash deploy/install-pi.sh --sync          also push the archive to GitHub every hour
#   bash deploy/install-pi.sh --port 8080     serve the viewer on another port
#   bash deploy/install-pi.sh --dry-run DIR   only write the filled-in unit files into DIR
#   bash deploy/install-pi.sh --uninstall     stop and remove everything it installed
#
# --sync needs git credentials that work without a prompt; see "Publish the archive to
# GitHub" in the README, and test with `bash deploy/sync-data.sh` first.
#
# The services run as the user who runs this script, from the folder this repo is in,
# using the node binary found now. Re-run the script after moving the folder or
# changing Node versions.
set -euo pipefail

PORT=3000
DRY_RUN_DIR=""
UNINSTALL=0
SYNC=0
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --dry-run) DRY_RUN_DIR="${2:?--dry-run needs a directory}"; shift 2 ;;
    --sync) SYNC=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

UNIT_DIR=/etc/systemd/system
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

if [ "$UNINSTALL" -eq 1 ]; then
  $SUDO systemctl disable --now spotscrub-sync.timer 2>/dev/null || true
  for s in spotscrub-poller spotscrub-server; do
    $SUDO systemctl disable --now "$s" 2>/dev/null || true
  done
  for f in spotscrub-poller.service spotscrub-server.service spotscrub-sync.service spotscrub-sync.timer; do
    $SUDO rm -f "$UNIT_DIR/$f"
  done
  $SUDO systemctl daemon-reload
  echo "Removed. Your spots.db and .data-clone were left in place."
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

UNITS="spotscrub-poller.service spotscrub-server.service"
[ "$SYNC" -eq 1 ] && UNITS="$UNITS spotscrub-sync.service spotscrub-sync.timer"

render() {  # render <template> <output>
  sed -e "s|@USER@|$RUN_USER|g" -e "s|@DIR@|$DIR|g" -e "s|@NODE@|$NODE|g" -e "s|@PORT@|$PORT|g" "$1" > "$2"
}

if [ -n "$DRY_RUN_DIR" ]; then
  mkdir -p "$DRY_RUN_DIR"
  for u in $UNITS; do render "$DIR/deploy/$u" "$DRY_RUN_DIR/$u"; done
  echo "Wrote unit files to $DRY_RUN_DIR"
  exit 0
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
for u in $UNITS; do
  render "$DIR/deploy/$u" "$TMP/$u"
  $SUDO install -m 644 "$TMP/$u" "$UNIT_DIR/$u"
done
$SUDO systemctl daemon-reload
$SUDO systemctl enable --now spotscrub-poller.service spotscrub-server.service
[ "$SYNC" -eq 1 ] && $SUDO systemctl enable --now spotscrub-sync.timer

echo
echo "Installed and running."
echo "  Viewer:  http://$(hostname).local:$PORT   (or http://<this machine's IP>:$PORT)"
echo "  Logs:    journalctl -u spotscrub-poller -f"
echo "           journalctl -u spotscrub-server -f"
if [ "$SYNC" -eq 1 ]; then
  echo "  GitHub:  pushes at five past each hour; journalctl -u spotscrub-sync"
  echo "           run one now:  sudo systemctl start spotscrub-sync.service"
fi
