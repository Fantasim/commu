-- Encrypted files (photos, videos, preview pictures). The bytes live on disk in <data>/attachments/<id>, encrypted in
-- the browser with a per-file key the server never sees (PROTOCOL.md 4.1). This table only says who may read them.
CREATE TABLE attachments (
  id          TEXT    PRIMARY KEY,          -- random b64u, also the file name
  conv_id     TEXT    NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  uploader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id  INTEGER,                      -- NULL until a sent message uses it; unlinked files are purged after 24 h
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX attachments_conv ON attachments(conv_id);
CREATE INDEX attachments_uploader ON attachments(uploader_id);
