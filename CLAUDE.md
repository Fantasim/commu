# Commu — Project Guide

> Private end-to-end encrypted chat and calls for a few friends. Hosted at https://private.arysociety.com on the
> same server as MySpace (`notes.arysociety.com`).
>
> **Who uses it:** friends of Louis, some of them elderly. Every screen is judged against that: text never smaller
> than 13px (body 16–17px), plain words, main actions keep their words (Copy link, Send request, Accept), toolbar
> actions are round icon buttons named by the shared tooltip, long explanations live in (i) help popovers (never in
> the main view), styled scrollbars and menus, works on a phone.

## Quick reference

- Build: `make build` (single static binary, frontend embedded)
- Run locally: `make dev` (listens on 127.0.0.1:8090, data in `./data`)
- Test: `make test`
- Deploy: `./deploy/deploy.sh` (see `deploy/SETUP.md`); rollback `./deploy/deploy.sh --rollback`
- First invite on a fresh server: `commu invite` (run on the server)

## Stack

Go 1.25.7 (same as MySpace and the installed toolchain; SiloBang declares 1.25.5), stdlib `net/http`,
`modernc.org/sqlite` (pure Go, SQLite only), `github.com/coder/websocket`, `github.com/pion/turn/v4`
(embedded STUN/TURN so calls need no third party). Frontend: plain HTML/CSS/ES modules in `web/`, no build step,
no external requests (fonts are the system stack), WebCrypto only.

## Rules that matter

- **The server must never learn a secret.** No endpoint accepts a passphrase, a private key, or plaintext. Read
  `docs/PROTOCOL.md` before touching anything crypto or auth related, and change it first.
- Errors are returned, wrapped with `fmt.Errorf("context: %w", err)`. No panics in handlers.
- Config only through environment variables, read once in `internal/config`.
- Migrations: `migrations/NNNN_name.sql`, embedded, applied in order at startup, never edited once released.
- Never log request bodies, auth proofs, tokens or cookies.
- Frontend sizes in `rem`; nothing under `0.8125rem` (13px). Long help text goes in `help()` (an (i) popover).
- Icon-only buttons: `iconBtn()` in `js/ui.js`, or any element with `aria-label` plus `data-tip="Word"`: one shared
  tooltip shows it on hover, keyboard focus and press-and-hold (`data-tip-pos="top"` for buttons at the bottom).
  No native `title` tooltips. Settings-style lists use `settingGroup()` / `settingRow()` / `toggleSwitch()`.
- Tests next to the code (`_test.go`).

## Layout

```
cmd/commu            main: serve | invite | version
internal/config      environment config
internal/store       SQLite access (users, sessions, invites, conversations, messages)
internal/server      HTTP routes, middleware, rate limits, websocket hub
internal/turnsrv     embedded STUN/TURN server
migrations/          SQL
web/                 embedded frontend (index.html, app.js, modules, styles)
docs/PROTOCOL.md     crypto and API contract
deploy/              deploy.sh, systemd unit, nginx site, SETUP.md
```
