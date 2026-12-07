-- Profile pictures (PROTOCOL.md 4.3): the encrypted file lives in <data>/avatars/<id>; its key is wrapped for the
-- owner's own devices (avatar_self) and once per conversation (avatar_wraps). The server holds no key.
ALTER TABLE users ADD COLUMN avatar_id TEXT;
ALTER TABLE users ADD COLUMN avatar_self TEXT;
CREATE TABLE avatar_wraps (
  conv_id    TEXT    NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  avatar_id  TEXT    NOT NULL,
  wrap       TEXT    NOT NULL,
  PRIMARY KEY (conv_id, user_id)
);
