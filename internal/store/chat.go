package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Message is the wire shape of a stored message or clear marker.
type Message struct {
	ID     int64  `json:"id"`
	Sender string `json:"sender"`
	Kind   string `json:"kind"`
	IV     string `json:"iv"`
	CT     string `json:"ct"`
	At     int64  `json:"at"`
	// EditedAt is set when the sender replaced the content (PROTOCOL.md 4).
	EditedAt int64 `json:"edited_at,omitempty"`
	// Reactions are the members' encrypted reactions; Saved is the viewer's own mark (PROTOCOL.md 4).
	Reactions []Reaction `json:"reactions,omitempty"`
	Saved     bool       `json:"saved,omitempty"`
}

// Peer is the other person in a conversation.
type Peer struct {
	Username string     `json:"username"`
	Pub      string     `json:"pub"`
	Avatar   *AvatarRef `json:"avatar,omitempty"`
}

// AvatarRef is a profile picture as one person may see it: the encrypted file and its key wrapped for them.
type AvatarRef struct {
	ID   string `json:"id"`
	Wrap string `json:"wrap"`
}

// Conversation is a conversation as seen by one member.
type Conversation struct {
	ID        string   `json:"id"`
	Peer      Peer     `json:"peer"`
	CreatedAt int64    `json:"created_at"`
	Unread    int      `json:"unread"`
	Last      *Message `json:"last"`
	// How far the peer's devices have received and read this conversation (message ids), for the ticks.
	PeerDelivered int64 `json:"peer_delivered"`
	PeerRead      int64 `json:"peer_read"`
	PeerID        int64 `json:"-"`
	// MyWrap is false when the caller has a picture but has not wrapped its key for this conversation yet.
	MyWrap bool `json:"my_wrap"`
}

// Conversations lists the user's conversations, newest activity first.
func (s *Store) Conversations(ctx context.Context, userID int64) ([]Conversation, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT c.id, c.created_at, p.id, p.username, p.pub,
  COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conv_id = c.id AND m.kind = 'msg' AND m.sender_id <> ?1
            AND m.id > COALESCE((SELECT upto FROM reads r WHERE r.conv_id = c.id AND r.user_id = ?1), 0)), 0),
  COALESCE((SELECT MAX(r.delivered, r.upto) FROM reads r WHERE r.conv_id = c.id AND r.user_id = p.id), 0),
  COALESCE((SELECT r.upto FROM reads r WHERE r.conv_id = c.id AND r.user_id = p.id), 0)
FROM conversations c
JOIN users p ON p.id = CASE WHEN c.user_a = ?1 THEN c.user_b ELSE c.user_a END
WHERE c.user_a = ?1 OR c.user_b = ?1`, userID)
	if err != nil {
		return nil, fmt.Errorf("list conversations: %w", err)
	}
	var out []Conversation
	for rows.Next() {
		var c Conversation
		if err := rows.Scan(&c.ID, &c.CreatedAt, &c.PeerID, &c.Peer.Username, &c.Peer.Pub, &c.Unread, &c.PeerDelivered, &c.PeerRead); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan conversation: %w", err)
		}
		out = append(out, c)
	}
	rows.Close()
	if out == nil {
		out = []Conversation{}
	}
	for i := range out {
		m, err := s.lastMessage(ctx, out[i].ID)
		if err != nil {
			return nil, err
		}
		out[i].Last = m
	}
	if err := s.FillAvatars(ctx, out, userID); err != nil {
		return nil, err
	}
	sortByActivity(out)
	return out, nil
}

func sortByActivity(c []Conversation) {
	at := func(x Conversation) int64 {
		if x.Last != nil {
			return x.Last.At
		}
		return x.CreatedAt
	}
	for i := 1; i < len(c); i++ {
		for j := i; j > 0 && at(c[j]) > at(c[j-1]); j-- {
			c[j], c[j-1] = c[j-1], c[j]
		}
	}
}

func (s *Store) lastMessage(ctx context.Context, convID string) (*Message, error) {
	var m Message
	err := s.db.QueryRowContext(ctx, `SELECT m.id, u.username, m.kind, m.iv, m.ct, m.at, COALESCE(m.edited_at, 0) FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.conv_id = ? ORDER BY m.id DESC LIMIT 1`, convID).
		Scan(&m.ID, &m.Sender, &m.Kind, &m.IV, &m.CT, &m.At, &m.EditedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("last message: %w", err)
	}
	return &m, nil
}

// ConversationFor returns the conversation if userID is a member, with the peer's id and username.
func (s *Store) ConversationFor(ctx context.Context, convID string, userID int64) (*Conversation, error) {
	var c Conversation
	err := s.db.QueryRowContext(ctx, `
SELECT c.id, c.created_at, p.id, p.username, p.pub
FROM conversations c JOIN users p ON p.id = CASE WHEN c.user_a = ?2 THEN c.user_b ELSE c.user_a END
WHERE c.id = ?1 AND (c.user_a = ?2 OR c.user_b = ?2)`, convID, userID).Scan(&c.ID, &c.CreatedAt, &c.PeerID, &c.Peer.Username, &c.Peer.Pub)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read conversation: %w", err)
	}
	return &c, nil
}

// ConversationByID returns a conversation as seen by userID after accepting (used for the accept response).
func (s *Store) ConversationByID(ctx context.Context, convID string, userID int64) (*Conversation, error) {
	c, err := s.ConversationFor(ctx, convID, userID)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// PeerIDs lists the user ids who share a conversation with userID.
func (s *Store) PeerIDs(ctx context.Context, userID int64) (map[int64]string, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT p.id, p.username FROM conversations c
JOIN users p ON p.id = CASE WHEN c.user_a = ?1 THEN c.user_b ELSE c.user_a END
WHERE c.user_a = ?1 OR c.user_b = ?1`, userID)
	if err != nil {
		return nil, fmt.Errorf("list peers: %w", err)
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var n string
		if err := rows.Scan(&id, &n); err != nil {
			return nil, fmt.Errorf("scan peer: %w", err)
		}
		out[id] = n
	}
	return out, rows.Err()
}

// AddMessage stores a ciphertext message and links the attachments it uses (the sender's own, unlinked uploads in
// this conversation). Any other id fails the whole message with ErrBadAttachment.
func (s *Store) AddMessage(ctx context.Context, convID string, senderID int64, senderName, iv, ct string, att []string) (*Message, error) {
	m := &Message{Sender: senderName, Kind: "msg", IV: iv, CT: ct, At: nowMs()}
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `INSERT INTO messages (conv_id, sender_id, kind, iv, ct, at) VALUES (?,?,?,?,?,?)`, convID, senderID, m.Kind, iv, ct, m.At)
		if err != nil {
			return fmt.Errorf("insert message: %w", err)
		}
		m.ID, _ = res.LastInsertId()
		for _, id := range att {
			res, err := tx.ExecContext(ctx, `UPDATE attachments SET message_id = ? WHERE id = ? AND conv_id = ? AND uploader_id = ? AND message_id IS NULL`,
				m.ID, id, convID, senderID)
			if err != nil {
				return fmt.Errorf("link attachment: %w", err)
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return ErrBadAttachment
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// Messages returns up to limit messages older than before (0 = newest), ascending, as viewerID sees them.
func (s *Store) Messages(ctx context.Context, convID string, viewerID, before int64, limit int) ([]Message, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	if before <= 0 {
		before = 1<<62 - 1
	}
	rows, err := s.db.QueryContext(ctx, `SELECT m.id, u.username, m.kind, m.iv, m.ct, m.at, COALESCE(m.edited_at, 0) FROM messages m JOIN users u ON u.id = m.sender_id
		WHERE m.conv_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, convID, before, limit)
	if err != nil {
		return nil, fmt.Errorf("list messages: %w", err)
	}
	defer rows.Close()
	out := []Message{}
	for rows.Next() {
		var m Message
		if err := rows.Scan(&m.ID, &m.Sender, &m.Kind, &m.IV, &m.CT, &m.At, &m.EditedAt); err != nil {
			return nil, fmt.Errorf("scan message: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list messages: %w", err)
	}
	rows.Close()
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	if err := s.fillExtras(ctx, viewerID, out); err != nil {
		return nil, err
	}
	return out, nil
}

// Receipt is how far one member has received and read a conversation.
type Receipt struct {
	Delivered int64 `json:"delivered"`
	Read      int64 `json:"read"`
}

// MarkRead records how far the user has read (reading implies delivery). Positions only move forward.
func (s *Store) MarkRead(ctx context.Context, convID string, userID, upto int64) (Receipt, error) {
	return s.markReceipt(ctx, convID, userID, upto, upto)
}

// MarkDelivered records how far the user's devices have received the conversation.
func (s *Store) MarkDelivered(ctx context.Context, convID string, userID, upto int64) (Receipt, error) {
	return s.markReceipt(ctx, convID, userID, upto, 0)
}

func (s *Store) markReceipt(ctx context.Context, convID string, userID, delivered, read int64) (Receipt, error) {
	var rc Receipt
	// Never past the newest message: a client cannot claim to have seen what does not exist yet.
	var newest int64
	if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM messages WHERE conv_id = ?`, convID).Scan(&newest); err != nil {
		return rc, fmt.Errorf("newest message: %w", err)
	}
	delivered, read = min(delivered, newest), min(read, newest)
	err := s.db.QueryRowContext(ctx, `INSERT INTO reads (conv_id, user_id, upto, delivered) VALUES (?1,?2,?3,MAX(?3,?4))
		ON CONFLICT(conv_id, user_id) DO UPDATE SET upto = MAX(upto, excluded.upto), delivered = MAX(delivered, excluded.delivered, excluded.upto)
		RETURNING MAX(delivered, upto), upto`, convID, userID, read, delivered).Scan(&rc.Delivered, &rc.Read)
	if err != nil {
		return rc, fmt.Errorf("mark receipt: %w", err)
	}
	return rc, nil
}

// Clear deletes every message of the conversation and leaves one marker. Both members lose the history.
func (s *Store) Clear(ctx context.Context, convID string, byID int64, byName string) (*Message, error) {
	var marker *Message
	var files []string
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM messages WHERE conv_id = ?`, convID); err != nil {
			return fmt.Errorf("delete messages: %w", err)
		}
		var err error
		if files, err = deleteAttachmentRows(ctx, tx, `conv_id = ?`, convID); err != nil {
			return err
		}
		m := &Message{Sender: byName, Kind: "clear", At: nowMs()}
		res, err := tx.ExecContext(ctx, `INSERT INTO messages (conv_id, sender_id, kind, iv, ct, at) VALUES (?,?,?,?,?,?)`, convID, byID, m.Kind, "", "", m.At)
		if err != nil {
			return fmt.Errorf("insert marker: %w", err)
		}
		m.ID, _ = res.LastInsertId()
		marker = m
		if _, err := tx.ExecContext(ctx, `DELETE FROM reads WHERE conv_id = ?`, convID); err != nil {
			return fmt.Errorf("reset reads: %w", err)
		}
		return nil
	})
	if err == nil {
		s.removeFiles(files)
	}
	return marker, err
}

// ConversationIDs lists the ids of all conversations of a user.
func (s *Store) ConversationIDs(ctx context.Context, userID int64) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM conversations WHERE user_a = ?1 OR user_b = ?1`, userID)
	if err != nil {
		return nil, fmt.Errorf("list conversation ids: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan id: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// Stats counts what the server holds for a user.
type Stats struct {
	Conversations int   `json:"conversations"`
	Messages      int   `json:"messages"`
	Bytes         int64 `json:"bytes"`
	Files         int   `json:"files"`
	FileBytes     int64 `json:"file_bytes"`
}

// Stats returns ciphertext totals across the user's conversations.
func (s *Store) Stats(ctx context.Context, userID int64) (Stats, error) {
	var st Stats
	err := s.db.QueryRowContext(ctx, `
SELECT (SELECT COUNT(*) FROM conversations WHERE user_a = ?1 OR user_b = ?1),
       COUNT(m.id), COALESCE(SUM(LENGTH(m.iv) + LENGTH(m.ct)), 0)
FROM messages m JOIN conversations c ON c.id = m.conv_id
WHERE m.kind = 'msg' AND (c.user_a = ?1 OR c.user_b = ?1)`, userID).Scan(&st.Conversations, &st.Messages, &st.Bytes)
	if err != nil {
		return st, fmt.Errorf("stats: %w", err)
	}
	err = s.db.QueryRowContext(ctx, `
SELECT COUNT(a.id), COALESCE(SUM(a.size), 0) FROM attachments a JOIN conversations c ON c.id = a.conv_id
WHERE a.message_id IS NOT NULL AND (c.user_a = ?1 OR c.user_b = ?1)`, userID).Scan(&st.Files, &st.FileBytes)
	if err != nil {
		return st, fmt.Errorf("file stats: %w", err)
	}
	return st, nil
}

// EditWindow is how long a sender may edit a message.
var EditWindow = 48 * time.Hour

// ErrNotEditable means the message is not the caller's, not a message, or too old to edit.
var ErrNotEditable = errors.New("not editable")

// EditMessage replaces the ciphertext of the caller's own recent message.
func (s *Store) EditMessage(ctx context.Context, convID string, msgID, senderID int64, iv, ct string) (*Message, error) {
	now := nowMs()
	res, err := s.db.ExecContext(ctx, `UPDATE messages SET iv = ?, ct = ?, edited_at = ?
		WHERE id = ? AND conv_id = ? AND sender_id = ? AND kind = 'msg' AND at > ?`,
		iv, ct, now, msgID, convID, senderID, now-EditWindow.Milliseconds())
	if err != nil {
		return nil, fmt.Errorf("edit message: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotEditable
	}
	var m Message
	err = s.db.QueryRowContext(ctx, `SELECT m.id, u.username, m.kind, m.iv, m.ct, m.at, COALESCE(m.edited_at, 0) FROM messages m
		JOIN users u ON u.id = m.sender_id WHERE m.id = ?`, msgID).Scan(&m.ID, &m.Sender, &m.Kind, &m.IV, &m.CT, &m.At, &m.EditedAt)
	if err != nil {
		return nil, fmt.Errorf("read edited message: %w", err)
	}
	return &m, nil
}
