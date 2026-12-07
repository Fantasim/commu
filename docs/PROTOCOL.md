# Commu protocol (v1)

Single source of truth shared by the Go server (`internal/server`) and the browser client (`web/`).
If the two disagree, this file wins; change it first.

All binary values travel as **base64url without padding** ("b64u"). All bodies are JSON (UTF-8).
Times are Unix milliseconds (`at`).

## 1. Trust model in one paragraph

The server stores and relays **ciphertext only**. Every key that can read a message is created and used in the
browser (WebCrypto only, no third-party crypto code). The server knows: usernames, who talks to whom, message
times and sizes, who is online. It never receives a passphrase, a private key, a recovery key, or any plaintext.

## 2. Primitives (WebCrypto names)

| Use | Algorithm |
|---|---|
| Passphrase stretching | PBKDF2-HMAC-SHA-256, 600 000 iterations, 16-byte random salt |
| Key separation | HKDF-SHA-256 (empty salt unless stated) |
| Wrapping and messages | AES-256-GCM, 12-byte random IV, 128-bit tag |
| Identity key | ECDH P-256 |
| Hashes | SHA-256 |

Passphrases are normalised with `String.prototype.normalize("NFKC")` then UTF-8 encoded. Minimum 10 characters
(enforced in the browser; the server cannot know).

## 3. Account keys

```
base      = PBKDF2(passphrase, salt, iter, 256 bit)
kek       = HKDF(base, info="commu/v1/kek")   -> AES-GCM key (non-extractable, wrap/unwrap)
auth      = HKDF(base, info="commu/v1/auth")  -> 32 bytes, sent to the server as the login proof
```

`identity` = a fresh ECDH P-256 key pair created at sign-up. `pub` = raw uncompressed point (65 bytes).
The private key is exported as PKCS#8 and wrapped:

```
wrap_pass = iv(12) || AES-GCM(kek, iv, pkcs8, aad = "commu/v1/idkey/" + username)
```

Recovery key: 20 random bytes shown to the user as Crockford base32 in 8 groups of 4 (`ABCD-EFGH-...`, 32 chars).

```
rk_kek  = HKDF(rkBytes, info="commu/v1/rk-kek")
rk_auth = HKDF(rkBytes, info="commu/v1/rk-auth")
wrap_rk = iv(12) || AES-GCM(rk_kek, iv, pkcs8, aad = "commu/v1/idkey/" + username)
```

The server stores: `kdf{salt,iter}`, `SHA-256(auth_salt || auth)` and `auth_salt` (its own random salt), `pub`,
`wrap_pass`, `wrap_rk`, the same hash scheme for `rk_auth`. After sign-in the browser keeps the private key as a
**non-extractable** `CryptoKey` in IndexedDB so a page reload does not ask for the passphrase again. "Lock" and
"Sign out" delete it.

Usernames: `^[a-z0-9_-]{3,24}$`, case-folded by the browser before sending.

## 4. Conversation keys, messages, safety number

```
shared   = ECDH(myPriv, peerPub, 256 bit)
convKey  = HKDF(shared, salt = utf8(convId), info = "commu/v1/conv")   -> AES-GCM 256
```

`convId` is the conversation's id string from the server. Both sides derive the same key; the server cannot.

Message plaintext is UTF-8 JSON: `{"t":"text","body":"..."}` (`t` leaves room for later types).
Padding: append `0x00` bytes so the JSON length is a multiple of 32 before encrypting; the reader trims trailing
`0x00`. Envelope on the wire:

```
{ "iv": b64u(12), "ct": b64u(AES-GCM(convKey, iv, padded, aad = "commu/v1/msg|" + convId + "|" + senderUsername)) }
```

**Safety number** (shown as 12 groups of 5 digits): `d0 = SHA-256(sorted([pubA, pubB]) concatenated)`, then
`d_k = SHA-256(d0 || byte(k))` for k = 1, 2; the 96 bytes `d0||d1||d2` give 12 big-endian uint32 values, each
`mod 100000`, zero-padded to 5 digits. The browser remembers "verified" per peer **and peer public key** in
`localStorage`; if a peer's public key ever differs from the verified one, show a prominent warning.

Both private keys stay constant for the life of the account (recovery re-wraps the same key), so history stays
readable on every device and after a passphrase reset. There is no forward secrecy by design: it is the price of
recoverable history. State this honestly in the UI help.

## 5. Calls

WebRTC between the two browsers (DTLS-SRTP). The server only relays signalling over the WebSocket and hands out
ICE servers. Signalling payloads (SDP, ICE candidates) are encrypted with the conversation key so the server
cannot swap DTLS fingerprints:

```
env = { iv, ct = AES-GCM(convKey, iv, utf8(JSON), aad = "commu/v1/call|" + convId + "|" + senderUsername + "|" + callId) }
```

`callId` = random 16 bytes b64u chosen by the caller. **Call code**: `h = SHA-256("commu/v1/callcode|" + sorted
DTLS fingerprints (a=fingerprint lines, lowercase hex without colons) joined by "|")`; four words from a
128-word list, word i = `list[h[i] & 127]`. Both sides show it; users compare it aloud.

## 6. HTTP API

**Invite link format:** `https://<host>/#join=<CODE>`. The fragment never reaches the server; the app reads it, calls
`POST /api/join`, removes it from the address bar, and opens the "Create your account" view greeting the inviter.

Mutating requests (POST/PUT/DELETE) must send `Content-Type: application/json` (when they have a body) and the
header `X-Commu: 1`. Cookies are `HttpOnly; Secure; SameSite=Strict`. Errors: `{"error":"code","message":"..."}`
with an HTTP status; codes are stable strings the UI maps to plain words.

### 6.1 Door and session

| Call | Body | Result |
|---|---|---|
| `GET /api/state` | | `{gate:bool, user:null\|{id,username}}` (`gate` = site password accepted) |
| `POST /api/gate` | `{password}` | `204`, sets `commu_gate` (30 days). `401 bad_password`, `429 slow_down` |
| `POST /api/join` | `{code}` | `200 {inviter}` (`""` when the operator made the code) and a 2-hour `commu_gate`, so an invite link never needs the site password. `400 bad_invite`, `429 slow_down` (10 failures per 15 minutes per IP). Does not sign anyone in |
| `GET /api/kdf?username=` | | `{salt,iter}`; unknown names get a deterministic fake salt (no enumeration) |
| `POST /api/register` | `{invite,username,kdf:{salt,iter},auth,pub,wrap_pass,rk_auth,wrap_rk}` | `201 {...me, connect?}`, signed in, full 30-day `commu_gate`. `connect` = the inviter's username when the invite was a member's: a pending request from the new member to the inviter now exists (the inviter gets a live `request` event and still has to accept). `400 bad_invite`, `409 name_taken` |
| `POST /api/login` | `{username,auth}` | `200 me` or `401 bad_login` (same for unknown user) |
| `POST /api/logout` | | `204` |
| `POST /api/recover/start` | `{username,rk_auth}` | `{pub,wrap_rk}` or `401 bad_login` |
| `POST /api/recover/finish` | `{username,rk_auth,kdf,auth,wrap_pass}` | `200 me`; all other sessions are ended |

`me` = `{user:{id,username}, pub, wrap_pass}`. Protected routes need both cookies (`commu_gate`, `commu_session`).
Rate limits: 5 gate failures per 15 minutes per IP, 10 login/recover failures per 15 minutes per IP and per username.

### 6.2 Invites and contacts

| Call | Body | Result |
|---|---|---|
| `GET /api/invites` | | `[{code,expires_at}]` (own, unused, unexpired) |
| `POST /api/invites` | | `201 {code,expires_at}` (48 h). `409 invite_limit` at 3 open |
| `DELETE /api/invites/{code}` | | `204` |
| `POST /api/requests` | `{username}` | `201 {id}`. `404 no_such_user`, `409 already_connected`, `409 already_requested`, `400 self` |
| `POST /api/links` | | `201 {token,expires_at}` (24 h, single use) |
| `POST /api/links/redeem` | `{token}` | `201 {id}` (a request to the link's owner) or `404 bad_link` |
| `GET /api/requests` | | `{incoming:[{id,username,at}],outgoing:[{id,username,at}]}` |
| `POST /api/requests/{id}/accept` | | `200 conversation` (see 6.3) |
| `POST /api/requests/{id}/decline` | | `204` (the sender is not told) |
| `DELETE /api/requests/{id}` | | `204` (cancel own outgoing) |

### 6.3 Conversations and messages

`conversation` = `{id, peer:{username,pub}, created_at, unread, last:null|message}`;
`message` = `{id, sender, kind:"msg"|"clear", iv, ct, at}` (`id` increases monotonically per server; `clear`
messages have empty `iv`/`ct`).

| Call | Body | Result |
|---|---|---|
| `GET /api/conversations` | | `[conversation]`, most recent first |
| `GET /api/conversations/{id}/messages?before=<id>&limit=<n≤100>` | | `[message]` ascending |
| `POST /api/conversations/{id}/messages` | `{iv,ct}` (ct ≤ 16 KiB) | `201 {id,at}` |
| `POST /api/conversations/{id}/read` | `{upto}` | `204` |
| `POST /api/conversations/{id}/clear` | | `204`. Deletes every message for both people, leaves one `clear` marker |
| `POST /api/clear-all` | | `204` (clears every conversation of the caller) |

### 6.4 Account

| Call | Result |
|---|---|
| `GET /api/sessions` | `[{id,label,created_at,last_seen,current}]` |
| `DELETE /api/sessions/{id}` | `204` (not the current one; use logout) |
| `GET /api/stats` | `{conversations,messages,bytes}` of ciphertext held for the caller |
| `GET /api/ice` | `{iceServers:[{urls:[...],username,credential}],ttl}` |
| `GET /healthz` | `ok` (no auth, no gate) |

## 7. WebSocket `GET /ws`

Needs both cookies; the `Origin` must match the host. Text frames, JSON `{ "t": type, ... }`. The server sends
a ping every 25 s; clients reconnect with back-off and refetch conversations.

Events about a conversation (`msg`, `clear`) are delivered to **both people and to every socket of the sender**
(other tabs and devices included, the sending tab too), so clients must dedupe by message `id`.

Server to client:

| `t` | Fields |
|---|---|
| `msg` | `conv`, `message` |
| `clear` | `conv`, `by`, `message` (the marker) |
| `request` | `id`, `username` (new incoming request) |
| `request.accepted` | `id`, `conversation` |
| `call.invite` | `conv`, `cid`, `from`, `video` |
| `call.accept` / `call.decline` / `call.end` | `conv`, `cid`, `from` |
| `call.signal` | `conv`, `cid`, `from`, `env` |
| `presence` | `username`, `online` (peers only) |
| `bye` | `reason` (`"session_ended"`): the session was revoked, go to sign-in |

Client to server: `call.invite {conv,cid,video}`, `call.accept {conv,cid}`, `call.decline {conv,cid}`,
`call.end {conv,cid}`, `call.signal {conv,cid,env}`. The server relays each to the other member of `conv`
(adding `from`) and to nobody else; if the peer is offline it answers the sender with `call.end` (`reason:"offline"`).
Messages are sent over REST, not the socket, so they are stored before they are delivered.
`call.accept`, `call.decline` and `call.end` are also echoed to the sender's other sockets so a second device stops
ringing. `call.end` may carry `reason:"offline"` (sent by the server to the caller when the peer has no open socket).
Clients are limited to about 300 socket messages per 10 seconds.

## 8. What the server enforces

- Membership on every conversation route (a non-member gets `404`, never `403`).
- Body size limits, per-IP and per-user rate limits, `Origin` check on the socket, CSRF header on mutations.
- Invites: single use, 48 h, 3 open per member, recorded as `invited_by` for the account created.
- Request flow: nothing is shared and no conversation exists until the other person accepts.
- Clear: one transaction deleting all messages of the conversation and inserting the marker; both people are
  notified live.
