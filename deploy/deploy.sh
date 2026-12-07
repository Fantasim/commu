#!/usr/bin/env bash
set -euo pipefail

# Deploys Commu to the MySpace box.
# Usage: ./deploy/deploy.sh              test, build, back up, upload, swap, restart, check
#        ./deploy/deploy.sh --rollback   put the previous binary back
#
# Settings live on the server in /etc/commu/commu.env. The database is /var/lib/commu/commu.db (SQLite);
# every deploy first saves a consistent copy to /var/backups/commu on the server.

KEY="$HOME/.ssh/myspace_vps"
TARGET="$(cat "$HOME/.ssh/myspace_vps.host")"
SITE_URL="https://private.arysociety.com"
REMOTE_BIN="/opt/commu"

remote() { ssh -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes "$TARGET" "$@"; }

check_site() {
  echo "==> Checking $SITE_URL..."
  for _ in $(seq 1 20); do
    if curl -fsS -m 5 "$SITE_URL/healthz" | grep -q '^ok$'; then
      echo "    The site answers."
      return 0
    fi
    sleep 1
  done
  echo "    The site does not answer. Last log lines:" >&2
  remote "journalctl -u commu -n 30 --no-pager" >&2
  return 1
}

if [[ "${1:-}" == "--rollback" ]]; then
  echo "==> Putting the previous binary back..."
  remote "cd $REMOTE_BIN && test -f commu.old && mv commu commu.failed && mv commu.old commu && systemctl restart commu"
  check_site
  exit
fi

cd "$(dirname "$0")/.."

echo "==> Testing..."
make test

echo "==> Building (linux/amd64, static)..."
make build-linux

STAMP="$(date +%Y%m%d-%H%M%S)"
echo "==> Backing up the database on the server..."
remote "set -e; mkdir -p /var/lib/commu/backups; chown commu:commu /var/lib/commu/backups; chmod 700 /var/lib/commu/backups; \
if [ -f /var/lib/commu/commu.db ]; then runuser -u commu -- env COMMU_DATA_DIR=/var/lib/commu $REMOTE_BIN/commu backup /var/lib/commu/backups/commu-$STAMP.db; else echo '    (no database yet)'; fi; \
ls -1t /var/lib/commu/backups | tail -n +15 | sed 's|^|/var/lib/commu/backups/|' | xargs -r rm -f"

echo "==> Uploading the binary..."
scp -q -C -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none ./commu-linux-amd64 "$TARGET:$REMOTE_BIN/commu.new"

echo "==> Installing the service unit..."
scp -q -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none ./deploy/commu.service "$TARGET:/etc/systemd/system/commu.service"
remote "systemctl daemon-reload"

echo "==> Swapping the binary and restarting..."
remote "cd $REMOTE_BIN && chmod 755 commu.new && { [ -f commu ] && cp -p commu commu.old || true; } && mv commu.new commu && systemctl restart commu"

check_site || { echo "Deploy failed. Roll back with: ./deploy/deploy.sh --rollback" >&2; exit 1; }
remote "journalctl -u commu -n 8 --no-pager | grep -iE 'listening|error|fatal' || true"
echo "==> Deploy complete."
