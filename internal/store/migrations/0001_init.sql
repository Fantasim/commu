-- Commu schema v1. The server only ever stores ciphertext, public keys and wrapped (encrypted) private keys.

CREATE TABLE users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT    NOT NULL UNIQUE,
  kdf_salt    TEXT    NOT NULL,           -- b64u, client's PBKDF2 salt
  kdf_iter    INTEGER NOT NULL,
  auth_salt   BLOB    NOT NULL,           -- server-side salt for the login proof hash
  auth_hash   BLOB    NOT NULL,           -- SHA-256(auth_salt || auth)
  rk_salt     BLOB    NOT NULL,
  rk_hash     BLOB    NOT NULL,           -- same scheme for the recovery proof
  pub         TEXT    NOT NULL,           -- b64u raw P-256 public key
  wrap_pass   TEXT    NOT NULL,           -- b64u iv||ct, private key wrapped by the passphrase key
  wrap_rk     TEXT    NOT NULL,           -- b64u iv||ct, private key wrapped by the recovery key
  invited_by  INTEGER REFERENCES users(id),
  created_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  BLOB    NOT NULL UNIQUE,    -- SHA-256 of the cookie value
  label       TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE invites (
  code        TEXT    PRIMARY KEY,
  created_by  INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL = the operator (CLI)
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_by     INTEGER REFERENCES users(id),
  used_at     INTEGER
);

CREATE TABLE links (
  token       TEXT    PRIMARY KEY,
  owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

CREATE TABLE requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT    NOT NULL DEFAULT 'pending', -- pending | declined (declined is invisible to the sender)
  created_at  INTEGER NOT NULL,
  UNIQUE (from_id, to_id)
);

CREATE TABLE conversations (
  id          TEXT    PRIMARY KEY,        -- random b64u, also the HKDF salt on the client
  user_a      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- user_a < user_b
  user_b      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  UNIQUE (user_a, user_b)
);

CREATE TABLE messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  conv_id     TEXT    NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL,           -- msg | clear
  iv          TEXT    NOT NULL,
  ct          TEXT    NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX messages_conv ON messages(conv_id, id);

CREATE TABLE reads (
  conv_id     TEXT    NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  upto        INTEGER NOT NULL,
  PRIMARY KEY (conv_id, user_id)
);
