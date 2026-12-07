package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// MaxAvatar is the largest encrypted profile picture (a 256 px square is far smaller).
var MaxAvatar int64 = 60 << 10 // under the 64 KiB nginx limit for /api/

func (s *Store) avatarPath(id string) string { return filepath.Join(s.dir, "avatars", id) }

// SetAvatar stores a new encrypted picture, makes it the user's, and forgets the old one and all its wraps.
func (s *Store) SetAvatar(ctx context.Context, userID int64, body io.Reader, selfWrap string) (string, error) {
	tmp, err := os.CreateTemp(filepath.Join(s.dir, "avatars"), ".up-*")
	if err != nil {
		return "", fmt.Errorf("create avatar file: %w", err)
	}
	defer os.Remove(tmp.Name()) // no-op once renamed
	n, err := io.Copy(tmp, io.LimitReader(body, MaxAvatar+1))
	if cerr := tmp.Close(); err == nil && cerr != nil {
		err = cerr
	}
	if err != nil {
		return "", fmt.Errorf("write avatar: %w", err)
	}
	if n > MaxAvatar {
		return "", ErrTooLarge
	}
	if n < 12+16 {
		return "", ErrBadAttachment
	}
	id := randToken(18)
	if err := os.Rename(tmp.Name(), s.avatarPath(id)); err != nil {
		return "", fmt.Errorf("store avatar: %w", err)
	}
	var old sql.NullString
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		if e := tx.QueryRowContext(ctx, `SELECT avatar_id FROM users WHERE id = ?`, userID).Scan(&old); e != nil {
			return fmt.Errorf("read avatar: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `UPDATE users SET avatar_id = ?, avatar_self = ? WHERE id = ?`, id, selfWrap, userID); e != nil {
			return fmt.Errorf("set avatar: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `DELETE FROM avatar_wraps WHERE user_id = ?`, userID); e != nil {
			return fmt.Errorf("drop avatar wraps: %w", e)
		}
		return nil
	})
	if err != nil {
		_ = os.Remove(s.avatarPath(id))
		return "", err
	}
	if old.Valid && ValidAttachmentID(old.String) {
		_ = os.Remove(s.avatarPath(old.String))
	}
	return id, nil
}

// ClearAvatar removes the user's picture.
func (s *Store) ClearAvatar(ctx context.Context, userID int64) error {
	var old sql.NullString
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		if e := tx.QueryRowContext(ctx, `SELECT avatar_id FROM users WHERE id = ?`, userID).Scan(&old); e != nil {
			return fmt.Errorf("read avatar: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `UPDATE users SET avatar_id = NULL, avatar_self = NULL WHERE id = ?`, userID); e != nil {
			return fmt.Errorf("clear avatar: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `DELETE FROM avatar_wraps WHERE user_id = ?`, userID); e != nil {
			return fmt.Errorf("drop avatar wraps: %w", e)
		}
		return nil
	})
	if err == nil && old.Valid && ValidAttachmentID(old.String) {
		_ = os.Remove(s.avatarPath(old.String))
	}
	return err
}

// SaveAvatarWrap stores the user's picture key wrapped for one conversation; only for their current picture.
func (s *Store) SaveAvatarWrap(ctx context.Context, convID string, userID int64, avatarID, wrap string) error {
	res, err := s.db.ExecContext(ctx, `INSERT INTO avatar_wraps (conv_id, user_id, avatar_id, wrap)
		SELECT ?1, ?2, ?3, ?4 FROM users WHERE id = ?2 AND avatar_id = ?3
		ON CONFLICT(conv_id, user_id) DO UPDATE SET avatar_id = excluded.avatar_id, wrap = excluded.wrap`, convID, userID, avatarID, wrap)
	if err != nil {
		return fmt.Errorf("save avatar wrap: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrBadAttachment
	}
	return nil
}

// OpenAvatar opens an encrypted picture for its owner or anyone who shares a conversation with them.
func (s *Store) OpenAvatar(ctx context.Context, id string, requesterID int64) (*os.File, error) {
	if !ValidAttachmentID(id) {
		return nil, ErrNotFound
	}
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM users u WHERE u.avatar_id = ?1 AND (u.id = ?2 OR EXISTS (
		SELECT 1 FROM conversations c WHERE (c.user_a = u.id AND c.user_b = ?2) OR (c.user_b = u.id AND c.user_a = ?2)))`, id, requesterID).Scan(&n)
	if err != nil {
		return nil, fmt.Errorf("check avatar: %w", err)
	}
	if n == 0 {
		return nil, ErrNotFound
	}
	f, err := os.Open(s.avatarPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("open avatar: %w", err)
	}
	return f, nil
}

// FillAvatars sets each conversation's peer picture (when wrapped for it) and whether the caller still owes a wrap.
func (s *Store) FillAvatars(ctx context.Context, convs []Conversation, userID int64) error {
	var mine sql.NullString
	if err := s.db.QueryRowContext(ctx, `SELECT avatar_id FROM users WHERE id = ?`, userID).Scan(&mine); err != nil {
		return fmt.Errorf("read own avatar: %w", err)
	}
	for i := range convs {
		c := &convs[i]
		var id, wrap string
		err := s.db.QueryRowContext(ctx, `SELECT w.avatar_id, w.wrap FROM avatar_wraps w JOIN users u ON u.id = w.user_id
			WHERE w.conv_id = ? AND w.user_id = ? AND u.avatar_id = w.avatar_id`, c.ID, c.PeerID).Scan(&id, &wrap)
		switch {
		case err == nil:
			c.Peer.Avatar = &AvatarRef{ID: id, Wrap: wrap}
		case !errors.Is(err, sql.ErrNoRows):
			return fmt.Errorf("read peer avatar: %w", err)
		}
		c.MyWrap = true
		if mine.Valid {
			var n int
			if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM avatar_wraps WHERE conv_id = ? AND user_id = ? AND avatar_id = ?`, c.ID, userID, mine.String).Scan(&n); err != nil {
				return fmt.Errorf("read own wrap: %w", err)
			}
			c.MyWrap = n > 0
		}
	}
	return nil
}
