-- Reactions and saved messages (PROTOCOL.md 4). A reaction's emoji is encrypted: the server only knows who reacted to
-- which message. Both go with their message when it is deleted or the history is cleared.
CREATE TABLE reactions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  iv          TEXT    NOT NULL,
  ct          TEXT    NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

CREATE TABLE saved (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  at          INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX saved_message ON saved(message_id);
