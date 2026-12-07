-- Edited messages (PROTOCOL.md 4): the sender replaces the ciphertext; this records when.
ALTER TABLE messages ADD COLUMN edited_at INTEGER;
