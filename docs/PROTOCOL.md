# Commu protocol (v1)

Single source of truth shared by the Go server (`internal/server`) and the browser client (`web/`).
If the two disagree, this file wins; change it first.

All binary values travel as **base64url without padding** ("b64u"). All bodies are JSON (UTF-8).
Times are Unix milliseconds (`at`).

## 1. Trust model in one paragraph

The server stores and relays **ciphertext only**. Every key that can read a message is created and used in the
browser (WebCrypto only, no third-party crypto code). The server knows: usernames, who talks to whom, message
times and sizes, who is online. It never receives a password, a private key, or any plaintext.

Accounts are a name and a password, nothing else. There is **no recovery**: a forgotten password cannot be reset
by anyone, the account's history stays locked for good, and the person makes a new account.

## 2. Primitives (WebCrypto names)

| Use | Algorithm |
|---|---|
| Passphrase stretching | PBKDF2-HMAC-SHA-256, 600 000 iterations, 16-byte random salt |
| Key separation | HKDF-SHA-256 (empty salt unless stated) |
| Wrapping and messages | AES-256-GCM, 12-byte random IV, 128-bit tag |
| Identity key | ECDH P-256 |
| Hashes | SHA-256 |

Passwords (called "passphrase" in the code) are normalised with `String.prototype.normalize("NFKC")` then UTF-8
encoded. Minimum 10 characters (enforced in the browser; the server cannot know).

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

The server stores: `kdf{salt,iter}`, `SHA-256(auth_salt || auth)` and `auth_salt` (its own random salt), `pub`,
`wrap_pass`. After sign-in the browser keeps the private key as a **non-extractable** `CryptoKey` in IndexedDB so a
page reload does not ask for the password again. "Lock" and "Sign out" delete it.

### 3.1 Adding a device with a QR code

A signed-in device can hand the account to another device (a phone) without the password being typed there. The
person types the password once on the signed-in device: it unwraps `wrap_pass` (from `GET /api/me`) as an
extractable key for a moment, which also proves the password. Then:

```
ls      = 32 random bytes, made on the signed-in device; it only ever travels inside the QR code
dl_id   = b64u(HKDF(ls, info="commu/v1/dl-id", 128 bit))
dl_auth = HKDF(ls, info="commu/v1/dl-auth")                -> 32 bytes
dl_kek  = HKDF(ls, info="commu/v1/dl-kek")                 -> AES-GCM wrap key
wrap_dl = iv(12) || AES-GCM(dl_kek, iv, pkcs8, aad = "commu/v1/idkey/" + username)
QR      = https://<host>/#device=<b64u(ls)>
```

The signed-in device sends `{id: dl_id, auth: dl_auth, wrap: wrap_dl}`; the server keeps `SHA-256(salt || dl_auth)`
and `wrap_dl` for 10 minutes, single use, one open link per account. The new device reads the fragment (which never
reaches the server), derives the same three values, claims the link with `{id, auth}`, receives `wrap_dl` and a
session, unwraps the key as non-extractable and stores it. History comes from the server as on any device. The server
only ever sees `dl_id`, `dl_auth` and ciphertext, so it cannot unwrap `wrap_dl`. The QR code is a full key to the
account for those 10 minutes: the UI says so and only shows it after the password was typed.

Usernames: `^[a-z0-9_-]{3,24}$`, case-folded by the browser before sending.

## 4. Conversation keys, messages, safety number

```
shared   = ECDH(myPriv, peerPub, 256 bit)
convKey  = HKDF(shared, salt = utf8(convId), info = "commu/v1/conv")   -> AES-GCM 256
```

`convId` is the conversation's id string from the server. Both sides derive the same key; the server cannot.

Message plaintext is UTF-8 JSON, one of (unknown `t` values are shown as "not supported yet"):

```
{"t":"text",  "body":"...", "preview"?: preview}                              link preview, see 4.2
{"t":"media", "body"?:"caption", "items":[att, ...]}                          1 to 10 photos/videos, see 4.1
{"t":"code",  "lang":"python", "body":"..."}                                  a code snippet
{"t":"voice", "item": att + {dur, peaks:[0..31, ...]}}                         a voice message, see 4.4
{"t":"sticker", "id":"thank-you"}                                              a built-in sticker, see 4.6
{"t":"gif", "item": att (mime video/mp4) + {w,h}, "title":"..."}                a GIF, see 4.6
```

**Replies:** any of the payloads above may carry `"reply": {"id": <message id>}`: the message it answers, in the same
conversation. Nothing of the quoted message is copied: the reader shows it from its own copy (or `GET .../messages/{mid}`,
6.3), so once that message is deleted the quote only says it is gone. Readers that do not know the field ignore it.

**Reactions** (one per member per message, any message of the conversation): the emoji is encrypted with the
conversation key, `{"e":"👍"}` padded like a message, `aad = "commu/v1/react|" + convId + "|" + messageId + "|" +
reactorUsername`. The server stores only who reacted to which message, never with what. Readers accept a string of at
most 16 UTF-16 units.

**Deleting** (by its sender, any time): the message, its reactions, saved marks and files are removed from the server
for both people. Nothing is left in its place; a reply to it shows "deleted".

**Saved messages:** a member can mark any message of a conversation as saved, to find it again. The server keeps
the mark (who saved which message id) so every device of that member sees it; the other person is never told.

**Unsent text** stays on the device, per conversation, sealed with the member's self key (`selfKey`, 4.3) as
`{"text":"...","reply"?:id}`, `aad = "commu/v1/draft|" + convId`, in `localStorage["commu.draft." + convId]`. It never
reaches the server and is erased on sign-out.

**Editing** (text and code only, by their sender, within 48 hours): the sender encrypts the new payload exactly like
a new message (same AAD) and replaces the stored `iv`/`ct` (6.3); the message keeps its id and gets `edited_at`.

Padding: append `0x00` bytes so the JSON length is a multiple of 32 before encrypting; the reader trims trailing
`0x00`. Envelope on the wire:

```
{ "iv": b64u(12), "ct": b64u(AES-GCM(convKey, iv, padded, aad = "commu/v1/msg|" + convId + "|" + senderUsername)) }
```

### 4.1 Attachments (photos, videos, preview pictures)

Every file is encrypted in the browser with its **own** random key; the key travels only inside the encrypted
message, so the server stores ciphertext it has no key for and learns only sizes.

```
fileKey = 32 random bytes (one per file)
blob    = iv(12) || AES-GCM(fileKey, iv, bytes, aad = "commu/v1/att")
att     = {id, key: b64u(fileKey), mime, size, w?, h?, dur?, thumb?: {id, key, mime, w, h}}
```

Before encrypting, the sender's browser makes the file smaller and strips metadata (EXIF, GPS): photos are redrawn
to at most 2048 px on the long side as WebP (JPEG where the browser cannot), plus a thumbnail of at most 480 px; GIFs
up to 8 MB are kept as they are. Videos are re-recorded at most 1280 px / ~1.5 Mbit/s where the browser can
(MediaRecorder, MP4 when supported, else WebM), with a 480 px poster thumbnail; otherwise they are sent as they are.
A file is at most 100 MB after this. Readers accept only `image/jpeg|png|webp|gif` and `video/mp4|webm|quicktime`
as `mime` (anything else is shown as "cannot be shown"), never SVG or HTML.

The sender uploads each encrypted blob (6.3), gets its `id`, then sends the message with the list of ids it uses, so
the server can link the files to the message: clearing a conversation deletes its files, and files never linked to a
message are deleted after 24 hours.

### 4.2 Link previews

When the sender's message contains a link, their browser asks the server for a preview (`GET /api/preview`, 6.3).
The server fetches the page itself (never a private, loopback or link-local address; 3 redirects at most; HTML only;
512 KiB; picture at most 2 MiB) and returns title, description, site and picture. The sender's browser redraws the
picture as a small thumbnail, encrypts it as an attachment and puts the preview inside the encrypted message:

```
preview = {url, title, desc, site, kind: "link"|"video"|"post", large?: bool, author?, handle?, text?, date?,
           img?: att, imgs?: [att, ...up to 3], embed?: {p: "youtube", id: <11 chars>}}
```

YouTube and X do not give their pages to servers, so the server asks their own feeds instead (YouTube oEmbed and
thumbnails, the X tweet feed, else X oEmbed), and any site's oEmbed link when its page lacks a title or picture. A
`youtube` embed is played inside the chat only when the reader taps it, from `www.youtube-nocookie.com` (the only
frame the CSP allows); until then nothing is loaded from YouTube. So the
server learns which link the **sender** previewed (not who it was sent to, not the message); the reader's browser
makes no request to the linked site until the link is opened. Links open in a new tab with no referrer.

### 4.3 Profile pictures

A picture is encrypted like an attachment (4.1), with a fresh random `avatarKey` each time it changes: the server
stores ciphertext (at most 60 KiB; the browser makes it a 256 px square first). The key reaches only the people the
member chats with, and the member's own devices:

```
selfKey   = deriveConvKey(myPriv, myPub, "commu/v1/self")       (ECDH with one's own key; any device of the account)
self wrap = iv "." ct of AES-GCM(selfKey,  avatarKey, aad = "commu/v1/avatar-key|self|" + username)
conv wrap = iv "." ct of AES-GCM(convKey,  avatarKey, aad = "commu/v1/avatar-key|" + convId + "|" + username)
```

The owner uploads one conv wrap per conversation (and later for each new one, when it sees `my_wrap:false`). A
conversation's `peer.avatar` is `{id, wrap}` once the peer has a picture and a wrap for that conversation. The server
learns that a member has a picture and its size, never the picture.

**Safety number** (shown as 12 groups of 5 digits): `d0 = SHA-256(sorted([pubA, pubB]) concatenated)`, then
`d_k = SHA-256(d0 || byte(k))` for k = 1, 2; the 96 bytes `d0||d1||d2` give 12 big-endian uint32 values, each
`mod 100000`, zero-padded to 5 digits. The browser remembers "verified" per peer **and peer public key** in
`localStorage`; if a peer's public key ever differs from the verified one, show a prominent warning.

Both private keys stay constant for the life of the account, so the history kept on the server stays readable on
every device of the account. There is no forward secrecy by design: it is the price of a history shared by all
your devices. State this honestly in the UI help.

### 4.4 Voice messages

Recorded in the browser (MediaRecorder: Opus in WebM or Ogg, AAC in MP4 on Safari; about 32 kbit/s; at most
5 minutes), then sent as an attachment (4.1) with `mime` `audio/webm|audio/ogg|audio/mp4`, `dur` in seconds and
`peaks`: up to 48 numbers 0..31 drawn as the waveform. Readers accept only those audio types.

### 4.5 Search

The server cannot read messages, so it cannot search them: the browser loads the conversation's history, opens it
and searches the text (messages, captions, code, link titles) itself.

### 4.6 GIFs and stickers

Off until the person turns them on in Settings (a per-device preference). **Stickers** ship with the app
(`/stickers/<id>.svg`, grouped in collections by `/stickers/index.json`: `{packs:[{id,name,icon,stickers:[{id,label}]}]}`; sticker ids are unique across collections): a message names one, nothing is uploaded or fetched from
outside. The server also serves `/stickers/still/<id>.svg`, the same picture with its animation stopped (made
at startup): the picker shows those, and a sticker in the chat moves only while it is on screen. **GIFs** come from GIPHY, through the server, and only when `COMMU_GIPHY_KEY` is set (`/api/state` says
`gifs:true`):

| Route | | |
|---|---|---|
| `GET /api/gifs?q=&offset=` | | `200 {gifs:[{id,w,h,title}], next}`: trending when `q` is empty. `503 gifs_busy` when the hourly GIPHY budget is spent, `404 gifs_off` |
| `GET /api/gifs/{id}/preview` | | the small animated WebP shown in the picker |
| `GET /api/gifs/{id}/video` | | the MP4 the sender locks and sends as an attachment (4.1) |

The server keeps under GIPHY's hourly limit (results cached: trending 30 min, a search 6 h) and only fetches from
GIPHY's media hosts, for ids it listed. GIPHY sees the search words and which GIFs are loaded, never which member
asked; the server sees the searches and the GIF a member picks. The friend's device never contacts GIPHY: it receives
the GIF as an ordinary locked attachment.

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

**One invitation link for everything:** `https://<host>/#join=<CODE>`. There is no site password: an invitation is
the only way to make an account. The fragment never reaches the server; the app reads it and removes it from the
address bar, then:

- **no account on this device**: `POST /api/join` (who invited), and the "Create your account" view greets the
  inviter; creating the account starts the conversation with them (6.1). "I already have an account" signs in, then
  continues as below;
- **signed in**: `POST /api/invites/{code}/accept` (6.2) starts the conversation at once, or opens the one that
  already exists; either way the link is used up. One's own link is refused (`own_invite`) and stays usable.

Mutating requests (POST/PUT/DELETE) must send `Content-Type: application/json` (when they have a body) and the
header `X-Commu: 1`. Cookies are `HttpOnly; Secure; SameSite=Strict`. Errors: `{"error":"code","message":"..."}`
with an HTTP status; codes are stable strings the UI maps to plain words.

### 6.1 Door and session

| Call | Body | Result |
|---|---|---|
| `GET /api/state` | | `{gate:true, user:null\|{id,username}, version, web, gifs}` (`gate` is always true: kept for old cached pages). `web` is a fingerprint of the app's own files; the same value is in `/js/version.js` (`export const WEB`), so a page can tell that the code it runs is older than the server's and offer **Update** |
| `POST /api/refresh` | | `204` with `Clear-Site-Data: "cache"`: the browser drops its cached copy of the app (never its stored keys or sign-in). Then the page fetches every app file again, bypassing the cache, and reloads |
| `POST /api/join` | `{code}` | `200 {inviter}` (`""` when the operator made the code). `400 bad_invite`, `429 slow_down` (6.1.1). Does not sign anyone in |
| `GET /api/kdf?username=` | | `{salt,iter}`; unknown names get a deterministic fake salt (no enumeration) |
| `POST /api/register` | `{invite,username,kdf:{salt,iter},auth,pub,wrap_pass}` | `201 {...me, conversation?}`, signed in. `conversation` (6.3) is present when the invite was a member's: inviting someone means wanting to talk to them, so the conversation between the new member and the inviter is created with the account, no request to accept. The inviter gets a live `conversation.new` event. `400 bad_invite`, `409 name_taken` |
| `POST /api/login` | `{username,auth}` | `200 me` or `401 bad_login` (same for unknown user) |
| `POST /api/logout` | | `204` |
| `POST /api/me/password` | `{old_auth, kdf:{salt,iter}, auth, wrap_pass}` | `204`. The browser proves the current password (`old_auth`, checked like a sign-in, with the same lockouts) and sends the private key re-wrapped under the new one (3). Every other session of the account ends. `401 bad_login` |
| `GET /api/me` | | `me` (signed in) |
| `POST /api/devices/links` | `{id,auth,wrap}` | `201 {expires_at}` (10 min). Replaces the account's other open device link (3.1) |
| `DELETE /api/devices/links/{id}` | | `204` |
| `POST /api/devices/claim` | `{id,auth}` | `200 {...me, wrap_dl}`, signed in. Single use. `404 bad_device_link`. The account's sockets get `device.linked {label}` |

`me` = `{user:{id,username}, pub, wrap_pass, avatar?:{id, self}}`. Protected routes need the `commu_session` cookie.
`register` with a bad invite answers `400 bad_invite` and counts as a failure (6.1.1).

#### 6.1.1 Brute force

Every failed proof is counted in the database (counters survive a restart) per key: the client IP for invite
codes, sign-in and device links, and also the username for sign-in. Up to 5 failures are free; the
5th and each later failure lock the key for 1, 2, 4, 8... minutes, up to 24 hours for an IP and 1 hour for a username
(a cap, so nobody can lock a member out for days). A key forgets its failures after 24 hours without one; a
successful sign-in clears the username's counter. A locked key answers `429 slow_down` with
`{"retry_after": seconds}` and a `Retry-After` header, before any check, so a guess made while locked is never
tested. Each failure and each lock is logged with the IP and the kind of check, never the submitted value.

### 6.2 Invites and contacts

| Call | Body | Result |
|---|---|---|
| `GET /api/invites` | | `[{code,expires_at}]` (own, unused, unexpired) |
| `POST /api/invites` | | `201 {code,expires_at}` (48 h). `409 invite_limit` at 3 open |
| `DELETE /api/invites/{code}` | | `204` |
| `POST /api/invites/{code}/accept` | | `200 {conversation, existed}`: a member opened someone's invitation link. The conversation with the inviter is created (`existed:false`, the inviter gets `conversation.new`) or already existed (`existed:true`); the invite is deleted either way, and any request waiting between the two is settled. `400 own_invite` (one's own link, left in place), `400 bad_invite` (used, expired, or an operator invite, which is for new accounts only) |
| `POST /api/requests` | `{username}` | `201 {id}`. `404 no_such_user`, `409 already_connected`, `409 already_requested`, `400 self` |
| `POST /api/links` | | `201 {token,expires_at}` (24 h, single use). Old "contact links", no longer offered by the app (invitation links do it) |
| `POST /api/links/redeem` | `{token}` | `201 {id}` (a request to the link's owner) or `404 bad_link`. Kept so contact links already sent still work |
| `GET /api/requests` | | `{incoming:[{id,username,at}],outgoing:[{id,username,at}]}` |
| `POST /api/requests/{id}/accept` | | `200 conversation` (see 6.3) |
| `POST /api/requests/{id}/decline` | | `204` (the sender is not told) |
| `DELETE /api/requests/{id}` | | `204` (cancel own outgoing) |

### 6.3 Conversations and messages

`conversation` = `{id, peer:{username,pub,avatar?:{id,wrap}}, created_at, unread, last:null|message, peer_delivered, peer_read, my_wrap}`
(`peer_delivered`/`peer_read` = the highest message id the peer's devices received / the peer read: the ticks);
`message` = `{id, sender, kind:"msg"|"clear", iv, ct, at, edited_at?, reactions?:[{user,iv,ct}], saved?:true}` (`id`
increases monotonically per server; `clear` messages have empty `iv`/`ct`; `saved` is the caller's own mark, 4).

| Call | Body | Result |
|---|---|---|
| `GET /api/conversations` | | `[conversation]`, most recent first |
| `GET /api/conversations/{id}/messages?before=<id>&limit=<n≤100>` | | `[message]` ascending |
| `POST /api/conversations/{id}/messages` | `{iv,ct,att?:[id]}` (ct ≤ 48 KiB, ≤ 30 attachment ids: the caller's own, unlinked uploads in this conversation) | `201 {id,at}`. `400 bad_attachment` |
| `PUT /api/conversations/{id}/messages/{mid}` | `{iv,ct}` | `200 message` with `edited_at`; only the sender, only a `msg`, within 48 h (`403 not_editable`). Both members get an `edit` event |
| `GET /api/conversations/{id}/messages/{mid}` | | `200 message` (a reply's quote, a saved message). `404` once deleted |
| `DELETE /api/conversations/{id}/messages/{mid}` | | `204`; only its sender, only a `msg` (`403 not_deletable`). The row, its reactions, saved marks and files are gone. Both members get a `delete` event |
| `PUT /api/conversations/{id}/messages/{mid}/reaction` | `{iv,ct}` (ct ≤ 256) | `204`, replaces the caller's reaction. Both members get a `reaction` event |
| `DELETE /api/conversations/{id}/messages/{mid}/reaction` | | `204`. Both members get a `reaction` event without `iv`/`ct` |
| `PUT` / `DELETE /api/conversations/{id}/messages/{mid}/saved` | | `204`. The caller's other devices get a `saved` event |
| `GET /api/conversations/{id}/saved` | | `[message]` the caller saved, ascending |
| `POST /api/conversations/{id}/attachments` | raw encrypted bytes, `Content-Type: application/octet-stream`, ≤ 100 MB | `201 {id}`. `413 too_large`, `507 storage_full` (each member holds at most 4 GB of files) |
| `GET /api/attachments/{id}` | | the encrypted bytes (members of its conversation only, else `404`), cacheable: they never change |
| `GET /api/preview?url=` | | `{url,title,description,site,kind,large,author?,handle?,text?,published?,image?:b64,image_type?,extra?:[{image,image_type}],embed?:{provider,id}}` (4.2). `400 bad_link`, `422 no_preview`, `429 slow_down` (60 per hour per member) |
| `POST /api/conversations/{id}/read` | `{upto}` | `204`. Reading implies delivery. The peer gets a `receipt` event |
| `POST /api/conversations/{id}/delivered` | `{upto}` | `204`. Sent by a device as soon as it holds the peer's messages up to `upto`; the peer gets a `receipt` event |
| `POST /api/conversations/{id}/clear` | | `204`. Deletes every message and file for both people, leaves one `clear` marker |
| `POST /api/clear-all` | | `204` (clears every conversation of the caller) |

### 6.4 Account

| Call | Result |
|---|---|
| `GET /api/sessions` | `[{id,label,created_at,last_seen,current}]` |
| `DELETE /api/sessions/{id}` | `204` (not the current one; use logout) |
| `POST /api/me/avatar` | raw encrypted picture (`application/octet-stream`, ≤ 60 KiB) + header `X-Commu-Avatar-Self: <self wrap>` → `201 {id}`; replaces the old picture and drops its wraps (4.3) |
| `DELETE /api/me/avatar` | `204`; peers get `avatar` events with `avatar:null` |
| `PUT /api/conversations/{id}/avatar-wrap` | `{avatar_id, wrap}` → `204` (only for the caller's current picture); the peer gets an `avatar` event |
| `GET /api/avatars/{id}` | the encrypted picture, to its owner and to people who share a conversation with them, else `404`; cacheable |
| `GET /api/stats` | `{conversations,messages,bytes,files,file_bytes}` of ciphertext held for the caller |
| `GET /api/ice` | `{iceServers:[{urls:[...],username,credential}],ttl}` |
| `GET /healthz` | `ok` (no auth) |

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
| `conversation.new` | `conversation`, `by`: someone joined Commu with your invite link; the conversation with them is ready |
| `call.invite` | `conv`, `cid`, `from`, `video` |
| `call.accept` / `call.decline` / `call.end` | `conv`, `cid`, `from` |
| `call.signal` | `conv`, `cid`, `from`, `env` |
| `presence` | `username`, `online` (peers only) |
| `edit` | `conv`, `message`: a message was edited (new `iv`/`ct`, `edited_at`) |
| `delete` | `conv`, `id`: its sender deleted that message (4) |
| `reaction` | `conv`, `id`, `user`, `iv?`, `ct?`: `user`'s reaction to message `id` changed (no `iv`/`ct` = removed) |
| `saved` | `conv`, `id`, `saved`: one of my other devices saved (or unsaved) a message |
| `receipt` | `conv`, `delivered`, `read`: how far the peer received and read (positions only move forward, never past the newest message) |
| `avatar` | `conv`, `avatar`: `{id,wrap}` or `null`: the peer's picture changed (4.3) |
| `device.linked` | `label`: a QR device link of this account was just used (3.1) |
| `bye` | `reason` (`"session_ended"`): the session was revoked, go to sign-in |

Client to server: `typing {conv, stop?}` (sent at most every 3 s while the person types, `stop:true` when they send or
clear the box; relayed to the other member as `typing {conv, from, stop?}`, never stored: the server learns that
someone types, never what; a reader treats "typing" as over after 6 s without a new one), `visible {v}` (section 9),
`call.invite {conv,cid,video}`, `call.accept {conv,cid}`, `call.decline {conv,cid}`,
`call.end {conv,cid}`, `call.signal {conv,cid,env}`. The server relays each to the other member of `conv`
(adding `from`) and to nobody else; if the peer is offline it answers the sender with `call.end` (`reason:"offline"`).
Messages are sent over REST, not the socket, so they are stored before they are delivered.
`call.accept`, `call.decline` and `call.end` are also echoed to the sender's other sockets so a second device stops
ringing. `call.end` may carry `reason:"offline"` (sent by the server to the caller when the peer has no open socket).
Clients are limited to about 300 socket messages per 10 seconds.

## 9. Notifications (Web Push)

A member can turn notifications on per device (Settings). The browser subscribes with its own push service (Apple,
Google, Mozilla, Microsoft) using the server's VAPID public key (RFC 8292) and gives the server its endpoint and keys.
iPhone and iPad allow this only once Commu is on the Home Screen (iOS 16.4+); the app ships a manifest and icons.

- **What a push says:** `{"t": kind, "c": conversation id}` only, encrypted for that browser (RFC 8291, `aes128gcm`),
  so the push service cannot read it. `kind` = `msg` | `call` | `missed` | `chat` | `request` | `test`. The service
  worker shows a generic text ("You have a new message", "Someone is calling you", "You missed a call", "Someone
  started a chat with you", "Someone wants to chat with you"): never a name or message text. Tapping opens the chat
  (`/#conv=<id>`).
- **Who gets one:** every subscribed device of the recipient that does not have Commu on screen. Each socket reports
  `{"t":"visible","v":bool}` (on connect and when the page is shown or hidden); devices with a visible page get none.
- **Calls:** a `call` push (TTL 45 s, urgent) goes out while the call rings; if the callee has no open socket at all
  the call ends at once as before (`call.end`, `reason:"offline"`) with `notified:true` when a `missed` push was sent.
- **Endpoints:** only https push-service hosts are accepted (Apple, FCM, Mozilla, WNS), dialled on public addresses
  only. A push service answering 404/410 makes the server forget that subscription. Subscriptions belong to a
  session: signing out of a device stops its notifications.

| Call | Body | Result |
|---|---|---|
| `GET /api/push/key` | | `{key}`: the VAPID public key (b64u, 65 bytes). `503 no_push` when notifications are off on the server |
| `POST /api/push/subscribe` | `{endpoint,p256dh,auth}` | `204`. Ties the subscription to the caller's session (moves it if it existed) |
| `POST /api/push/unsubscribe` | `{endpoint}` | `204` |
| `POST /api/push/test` | | `204` after the push service accepted a `test` push to this device. `404` when this device has none, `410 push_gone`, `502 push_failed` |

## 8. What the server enforces

- Membership on every conversation route (a non-member gets `404`, never `403`).
- Body size limits, per-IP and per-user rate limits, `Origin` check on the socket, CSRF header on mutations.
- Invites: single use, 48 h, 3 open per member, recorded as `invited_by` for the account created. A member's invite
  starts the conversation with whoever uses it: a new member (with the account) or an existing one (accept).
- Request flow (reaching an existing member by name or contact link): nothing is shared and no conversation exists
  until the other person accepts.
- Clear: one transaction deleting all messages of the conversation and inserting the marker; both people are
  notified live.
