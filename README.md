# Commu

Private end-to-end encrypted chat and calls for a few friends. Go 1.25.7 + SQLite, one static binary with the
browser client embedded. Production: https://private.arysociety.com (see `deploy/SETUP.md`).

- How it stays private, for everyone: `web/public/security.html` (also served at `/security.html`)
- Crypto and API contract: `docs/PROTOCOL.md`
- Project rules for contributors: `CLAUDE.md`

```bash
make test        # vet, Go tests with the race detector, crypto tests
make dev         # local server on 127.0.0.1:8090 (first account: run ./commu invite)
node e2e/e2e.mjs # two real browsers against a real server, with a video call (needs ./commu built)
./deploy/deploy.sh
```
