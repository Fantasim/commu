-- Accounts are a name and a password only: drop the recovery-key material.
ALTER TABLE users DROP COLUMN rk_salt;
ALTER TABLE users DROP COLUMN rk_hash;
ALTER TABLE users DROP COLUMN wrap_rk;

-- One-time QR links that hand an account to a new device (PROTOCOL.md 3.1). The server keeps only a hash of the
-- proof and the private key wrapped with a key it never sees.
CREATE TABLE device_links (
  id          TEXT    PRIMARY KEY,          -- b64u HKDF(ls, "commu/v1/dl-id")
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_salt   BLOB    NOT NULL,
  auth_hash   BLOB    NOT NULL,             -- SHA-256(auth_salt || dl_auth)
  wrap        TEXT    NOT NULL,             -- b64u iv||ct, private key wrapped by dl_kek
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX device_links_user ON device_links(user_id);

-- Brute-force counters (PROTOCOL.md 6.1.1), kept here so a restart does not forget them.
CREATE TABLE auth_failures (
  key          TEXT    PRIMARY KEY,         -- e.g. "ip:login:1.2.3.4" or "user:alice"
  fails        INTEGER NOT NULL,
  last_at      INTEGER NOT NULL,
  locked_until INTEGER NOT NULL
);

-- Delivery receipts: how far each member's devices have received a conversation (reads.upto is how far they read).
ALTER TABLE reads ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0;
