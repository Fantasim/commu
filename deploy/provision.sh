#!/usr/bin/env bash
set -euo pipefail

# One-time (and safe to repeat) server setup for Commu on the MySpace box.
# Usage: ./deploy/provision.sh
#
# Creates the `commu` system user, folders, the settings file (secrets are generated on the server and never
# leave it, except the site password which is printed once), the systemd unit, the nginx site and the
# Let's Encrypt certificate for private.arysociety.com. Existing sites (notes, vault, MySpace) are not touched.
# Access: the SSH key and "user@host" written by MySpace's deploy/grant-access.sh.

KEY="$HOME/.ssh/myspace_vps"
TARGET="$(cat "$HOME/.ssh/myspace_vps.host")"
DOMAIN="private.arysociety.com"
HERE="$(cd "$(dirname "$0")" && pwd)"
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes "$TARGET")
SCP=(scp -q -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none)

PUBLIC_IP="${TARGET#*@}"
if ! [[ "$PUBLIC_IP" =~ ^[0-9.]+$ ]]; then
  PUBLIC_IP="$(getent hosts "$PUBLIC_IP" | awk '{print $1; exit}')"
fi

echo "==> Checking that $DOMAIN points at $PUBLIC_IP..."
RESOLVED="$(dig +short "$DOMAIN" A | head -1)"
[[ "$RESOLVED" == "$PUBLIC_IP" ]] || { echo "DNS says '$RESOLVED', expected $PUBLIC_IP. Fix the A record first." >&2; exit 1; }

echo "==> Uploading unit and nginx files..."
"${SSH[@]}" "mkdir -p /root/commu-provision"
"${SCP[@]}" "$HERE/commu.service" "$HERE/nginx-commu-limits.conf" "$HERE/nginx-site.conf" "$TARGET:/root/commu-provision/"

echo "==> Configuring the server..."
"${SSH[@]}" "PUBLIC_IP=$PUBLIC_IP DOMAIN=$DOMAIN bash -s" <<'REMOTE'
set -euo pipefail
P=/root/commu-provision

id commu >/dev/null 2>&1 || useradd --system --home-dir /var/lib/commu --shell /usr/sbin/nologin commu
install -d -m 755 -o root -g root /opt/commu
install -d -m 700 -o commu -g commu /var/lib/commu
install -d -m 750 -o root -g commu /etc/commu
install -d -m 700 -o root -g root /var/backups/commu

if [[ ! -f /etc/commu/commu.env ]]; then
  gate="$(openssl rand -base64 96 | tr -dc 'a-hj-km-np-z2-9' | cut -c1-12 | sed 's/.\{4\}/&-/g;s/-$//')"
  umask 027
  cat > /etc/commu/commu.env <<ENV
COMMU_ADDR=127.0.0.1:8090
COMMU_DATA_DIR=/var/lib/commu
COMMU_PUBLIC_HOST=$DOMAIN
COMMU_DEV_MODE=false
COMMU_GATE_PASSWORD=$gate
COMMU_SECRET=$(openssl rand -hex 32)
COMMU_TURN_ENABLE=true
COMMU_TURN_PUBLIC_IP=$PUBLIC_IP
COMMU_TURN_PORT=3478
COMMU_TURN_MIN_PORT=49160
COMMU_TURN_MAX_PORT=49260
COMMU_TURN_SECRET=$(openssl rand -hex 32)
ENV
  chown root:commu /etc/commu/commu.env
  chmod 640 /etc/commu/commu.env
  echo "SITE_PASSWORD_CREATED: $gate"
else
  echo "Settings file already exists; left untouched."
fi

install -m 644 "$P/commu.service" /etc/systemd/system/commu.service
systemctl daemon-reload
systemctl enable commu >/dev/null 2>&1

install -m 644 "$P/nginx-commu-limits.conf" /etc/nginx/conf.d/commu.conf
if [[ ! -e /etc/nginx/sites-available/$DOMAIN ]]; then
  install -m 644 "$P/nginx-site.conf" /etc/nginx/sites-available/$DOMAIN
fi
ln -sf /etc/nginx/sites-available/$DOMAIN /etc/nginx/sites-enabled/$DOMAIN
if ! nginx -t 2>/tmp/commu-nginx-test; then
  cat /tmp/commu-nginx-test >&2
  rm -f /etc/nginx/sites-enabled/$DOMAIN /etc/nginx/conf.d/commu.conf
  echo "nginx test failed; the new files were removed again." >&2
  exit 1
fi
systemctl reload nginx

if ! certbot certificates 2>/dev/null | grep -q "Domains: $DOMAIN"; then
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect
fi
nginx -t && systemctl reload nginx
rm -rf "$P"
echo "PROVISION_OK"
REMOTE
