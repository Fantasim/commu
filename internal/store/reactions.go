package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// Reaction is one member's encrypted reaction to a message (PROTOCOL.md 4): the server knows who, never which emoji.
type Reaction struct {
	User string `json:"user"`
	IV   string `json:"iv"`
	CT   string `json:"ct"`
}

// ErrNotDeletable means the message is not the caller's, or not a message.
var ErrNotDeletable = errors.New("not deletable")

const messageCols = `m.id, u.username, m.kind, m.iv, m.ct, m.at, COALESCE(m.edited_at, 0)`

func scanMessage(sc interface{ Scan(...any) error }, m *Message) error {
	return sc.Scan(&m.ID, &m.Sender, &m.Kind, &m.IV, &m.CT, &m.At, &m.EditedAt)
}

// fillExtras adds each message's reactions and the viewer's saved marks.
func (s *Store) fillExtras(ctx context.Context, viewerID int64, msgs []Message) error {
	if len(msgs) == 0 {
		return nil
	}
	idx := make(map[int64]int, len(msgs))
	args := make([]any, 0, len(msgs)+1)
	for i, m := range msgs {
		idx[m.ID] = i
		args = append(args, m.ID)
	}
	in := strings.TrimSuffix(strings.Repeat("?,", len(msgs)), ",")
	rows, err := s.db.QueryContext(ctx, `SELECT r.message_id, u.username, r.iv, r.ct FROM reactions r JOIN users u ON u.id = r.user_id
		WHERE r.message_id IN (`+in+`) ORDER BY r.at`, args...)
	if err != nil {
		return fmt.Errorf("list reactions: %w", err)
	}
	for rows.Next() {
		var id int64
		var r Reaction
		if err := rows.Scan(&id, &r.User, &r.IV, &r.CT); err != nil {
			rows.Close()
			return fmt.Errorf("scan reaction: %w", err)
		}
		if i, ok := idx[id]; ok {
			msgs[i].Reactions = append(msgs[i].Reactions, r)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("list reactions: %w", err)
	}
	rows, err = s.db.QueryContext(ctx, `SELECT message_id FROM saved WHERE user_id = ? AND message_id IN (`+in+`)`, append([]any{viewerID}, args...)...)
	if err != nil {
		return fmt.Errorf("list saved: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return fmt.Errorf("scan saved: %w", err)
		}
		if i, ok := idx[id]; ok {
			msgs[i].Saved = true
		}
	}
	return rows.Err()
}

// MessageByID returns one message of the conversation as viewerID sees it, or ErrNotFound.
func (s *Store) MessageByID(ctx context.Context, convID string, msgID, viewerID int64) (*Message, error) {
	var m Message
	err := scanMessage(s.db.QueryRowContext(ctx, `SELECT `+messageCols+` FROM messages m JOIN users u ON u.id = m.sender_id
		WHERE m.id = ? AND m.conv_id = ?`, msgID, convID), &m)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read message: %w", err)
	}
	one := []Message{m}
	if err := s.fillExtras(ctx, viewerID, one); err != nil {
		return nil, err
	}
	return &one[0], nil
}

// DeleteMessage removes the caller's own message for both people, with its reactions, saved marks and files.
func (s *Store) DeleteMessage(ctx context.Context, convID string, msgID, senderID int64) error {
	var files []string
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM messages WHERE id = ? AND conv_id = ? AND sender_id = ? AND kind = 'msg'`, msgID, convID, senderID)
		if err != nil {
			return fmt.Errorf("delete message: %w", err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrNotDeletable
		}
		files, err = deleteAttachmentRows(ctx, tx, `message_id = ? AND conv_id = ?`, msgID, convID)
		return err
	})
	if err != nil {
		return err
	}
	s.removeFiles(files)
	return nil
}

// isMessage reports whether msgID is a message (not a clear marker) of the conversation.
func (s *Store) isMessage(ctx context.Context, convID string, msgID int64) error {
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM messages WHERE id = ? AND conv_id = ? AND kind = 'msg'`, msgID, convID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("find message: %w", err)
	}
	return nil
}

// SetReaction stores (or replaces) the user's encrypted reaction to a message of the conversation.
func (s *Store) SetReaction(ctx context.Context, convID string, msgID, userID int64, iv, ct string) error {
	if err := s.isMessage(ctx, convID, msgID); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO reactions (message_id, user_id, iv, ct, at) VALUES (?,?,?,?,?)
		ON CONFLICT(message_id, user_id) DO UPDATE SET iv = excluded.iv, ct = excluded.ct, at = excluded.at`, msgID, userID, iv, ct, nowMs())
	if err != nil {
		return fmt.Errorf("set reaction: %w", err)
	}
	return nil
}

// ClearReaction removes the user's reaction to a message of the conversation (nothing to remove is fine).
func (s *Store) ClearReaction(ctx context.Context, convID string, msgID, userID int64) error {
	if err := s.isMessage(ctx, convID, msgID); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM reactions WHERE message_id = ? AND user_id = ?`, msgID, userID); err != nil {
		return fmt.Errorf("clear reaction: %w", err)
	}
	return nil
}

// SetSaved marks (or unmarks) a message of the conversation as saved by the user.
func (s *Store) SetSaved(ctx context.Context, convID string, msgID, userID int64, on bool) error {
	if err := s.isMessage(ctx, convID, msgID); err != nil {
		return err
	}
	var err error
	if on {
		_, err = s.db.ExecContext(ctx, `INSERT OR IGNORE INTO saved (user_id, message_id, at) VALUES (?,?,?)`, userID, msgID, nowMs())
	} else {
		_, err = s.db.ExecContext(ctx, `DELETE FROM saved WHERE user_id = ? AND message_id = ?`, userID, msgID)
	}
	if err != nil {
		return fmt.Errorf("set saved: %w", err)
	}
	return nil
}

// SavedMessages lists the messages of the conversation the user saved, ascending.
func (s *Store) SavedMessages(ctx context.Context, convID string, userID int64) ([]Message, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageCols+` FROM saved sv JOIN messages m ON m.id = sv.message_id JOIN users u ON u.id = m.sender_id
		WHERE sv.user_id = ? AND m.conv_id = ? ORDER BY m.id LIMIT 500`, userID, convID)
	if err != nil {
		return nil, fmt.Errorf("list saved messages: %w", err)
	}
	out := []Message{}
	for rows.Next() {
		var m Message
		if err := scanMessage(rows, &m); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan message: %w", err)
		}
		out = append(out, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list saved messages: %w", err)
	}
	if err := s.fillExtras(ctx, userID, out); err != nil {
		return nil, err
	}
	return out, nil
}
