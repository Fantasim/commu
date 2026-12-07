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

## Restoring a backup

```bash
systemctl stop commu
cp /var/lib/commu/backups/commu-<stamp>.db /var/lib/commu/commu.db
rm -f /var/lib/commu/commu.db-wal /var/lib/commu/commu.db-shm
chown commu:commu /var/lib/commu/commu.db && systemctl start commu
```

## What the operator can and cannot see

The database holds usernames, who talks to whom, message times and sizes, and ciphertext. Passphrases, private keys
and recovery keys are never sent here. See `docs/PROTOCOL.md`.
