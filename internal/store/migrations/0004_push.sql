-- Web Push subscriptions (PROTOCOL.md 9): one per browser that turned notifications on, tied to its session so that
-- signing out (or the session expiring) stops them. The push service endpoint and the browser's public keys only.
CREATE TABLE push_subs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  endpoint    TEXT    NOT NULL UNIQUE,
  p256dh      BLOB    NOT NULL,
  auth        BLOB    NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX push_subs_user ON push_subs(user_id);
