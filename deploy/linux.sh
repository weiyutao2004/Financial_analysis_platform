#!/bin/sh
# Run prepare as the non-root application owner. The units use the fixed
# /opt/hengchuan deployment layout documented in DEPLOYMENT.md.
set -eu
umask 077
cd "$(dirname "$0")/.."
case "${1:-}" in
  prepare)
    [ "$(id -u)" != 0 ] || { echo "Run prepare as the application user." >&2; exit 1; }
    python3 -c 'import sys; assert sys.version_info >= (3,11), "Python 3.11+ required"'
    node -e 'if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Use Node 24")'
    mkdir -p data
    python3 -m venv .venv
    .venv/bin/python -m pip install -r requirements.txt
    npm --prefix client ci
    npm --prefix client run build
    echo "Build complete. Set up your environment and admin account before installing units."
    ;;
  install)
    [ "$(id -u)" = 0 ] && [ "$(pwd -P)" = /opt/hengchuan ] || {
      echo "Run install as root from /opt/hengchuan." >&2; exit 1; }
    id hengchuan >/dev/null
    test -s /etc/hengchuan.env && test -f client/dist/index.html && test -x .venv/bin/python || {
      echo "Missing environment, frontend or virtual environment." >&2; exit 1; }
    chmod 600 /etc/hengchuan.env
    systemd-analyze verify deploy/hengchuan.service deploy/hengchuan-backup.service deploy/hengchuan-backup.timer
    for unit in hengchuan.service hengchuan-backup.service hengchuan-backup.timer; do
      install -m 0644 "deploy/$unit" "/etc/systemd/system/$unit"
    done
    systemctl daemon-reload
    systemctl enable --now hengchuan.service hengchuan-backup.timer
    ;;
  *) echo "Usage: sh deploy/linux.sh prepare|install" >&2; exit 2 ;;
esac
