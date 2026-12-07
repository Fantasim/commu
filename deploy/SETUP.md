# Commu in production

Runs at **https://private.arysociety.com** on the same server as MySpace (set up 2026-12-07).

## Layout

| What | Where |
|---|---|
| Binary | `/opt/commu/commu` (previous version `commu.old`) |
| Settings | `/etc/commu/commu.env` (mode 640, root:commu). Holds the site password and two secrets. |
| Database | `/var/lib/commu/commu.db` (SQLite, WAL). Holds ciphertext, public keys, wrapped private keys. |
| Backups | `/var/lib/commu/backups/commu-<stamp>.db`, one per deploy, the newest 14 are kept (a failed backup stops the deploy) |
| Service | systemd unit `commu`, user `commu`, hardened (can write only `/var/lib/commu`) |
| Web | nginx site `private.arysociety.com` -> `127.0.0.1:8090`, certificate by certbot (auto-renewed) |
| Calls | STUN/TURN inside the app on **UDP 3478** and relay ports **UDP 49160-49260** (no firewall on this box) |

DNS: `arysociety.com` is at GoDaddy and has a wildcard record to the server, so no DNS change was needed.
The domain is **not** behind Cloudflare. Calls need UDP straight to the server, which Cloudflare's proxy cannot carry.

## Everyday

```bash
./deploy/deploy.sh              # test, build, back up, upload, swap, restart, check
./deploy/deploy.sh --rollback   # previous binary
ssh ... 'journalctl -u commu -n 50 --no-pager'
```

First invite on a fresh database (the first member needs one; members then invite friends from the app):

```bash
runuser -u commu -- env COMMU_DATA_DIR=/var/lib/commu /opt/commu/commu invite
```

Change the site password: edit `COMMU_GATE_PASSWORD` in `/etc/commu/commu.env`, then `systemctl restart commu`.
Everyone's gate cookie stops working at once; their accounts and chats are untouched.
Forgot it? It is in that file (`grep COMMU_GATE_PASSWORD /etc/commu/commu.env`), and any signed-in member can read it
in the app under Settings > Site password.

## Brute force and lockouts

Wrong site passwords, invite codes, sign-ins and QR device links are counted per IP (and per username for sign-in)
in the database, so a restart does not reset them. After 5 failures the key is locked for 1, 2, 4, 8... minutes, up
to 24 hours for an IP and 1 hour for a username (PROTOCOL.md 6.1.1). Each failure and lock is logged, with the IP:

```bash
journalctl -u commu | grep -E 'auth failure|locked after'
```

To lift a lock by hand (for example a member who locked their own name):

```bash
systemctl stop commu
sqlite3 /var/lib/commu/commu.db "DELETE FROM auth_failures WHERE key = 'user:<name>';"   # or 'ip:<address>'
systemctl start commu
```

## Restoring a backup

```bash
systemctl stop commu
cp /var/lib/commu/backups/commu-<stamp>.db /var/lib/commu/commu.db
rm -f /var/lib/commu/commu.db-wal /var/lib/commu/commu.db-shm
chown commu:commu /var/lib/commu/commu.db && systemctl start commu
```

## What the operator can and cannot see

The database holds usernames, who talks to whom, message times and sizes, when messages were delivered and read, and
ciphertext. Passwords and private keys are never sent here. There is no account recovery: nobody, including the
operator, can reset a member's password. See `docs/PROTOCOL.md`.
