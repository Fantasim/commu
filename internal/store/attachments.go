package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Attachment limits (PROTOCOL.md 4.1 and 6.3). Variables so tests can lower them.
var (
	MaxAttachment  int64 = 100 << 20 // one encrypted file
	MaxUserFiles   int64 = 4 << 30   // everything one member has uploaded and not yet deleted
	UnlinkedMaxAge       = 24 * time.Hour

	ErrTooLarge      = errors.New("attachment too large")
	ErrStorageFull   = errors.New("storage full")
	ErrBadAttachment = errors.New("bad attachment")

	attIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{24}$`)
)

// ValidAttachmentID reports whether id has the shape of an attachment id (it is also a file name).
func ValidAttachmentID(id string) bool { return attIDRe.MatchString(id) }

func (s *Store) attPath(id string) string { return filepath.Join(s.dir, "attachments", id) }

// SaveAttachment streams an encrypted upload to disk and records it as an unlinked attachment of the conversation.
func (s *Store) SaveAttachment(ctx context.Context, convID string, uploaderID int64, body io.Reader) (string, int64, error) {
	var used int64
	if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(SUM(size), 0) FROM attachments WHERE uploader_id = ?`, uploaderID).Scan(&used); err != nil {
		return "", 0, fmt.Errorf("storage used: %w", err)
	}
	if used >= MaxUserFiles {
		return "", 0, ErrStorageFull
	}
	tmp, err := os.CreateTemp(filepath.Join(s.dir, "attachments"), ".up-*")
	if err != nil {
		return "", 0, fmt.Errorf("create upload file: %w", err)
	}
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmp.Name())
		}
	}()
	size, err := io.Copy(tmp, io.LimitReader(body, MaxAttachment+1))
	if cerr := tmp.Close(); err == nil && cerr != nil {
		err = cerr
	}
	if err != nil {
		return "", 0, fmt.Errorf("write upload: %w", err) // the caller recognises its own body-size limit error
	}
	if size > MaxAttachment {
		return "", 0, ErrTooLarge
	}
	if size < 12+16 { // iv + tag: anything smaller cannot be an encrypted file
		return "", 0, ErrBadAttachment
	}
	if used+size > MaxUserFiles {
		return "", 0, ErrStorageFull
	}
	id := randToken(18)
	if err := os.Rename(tmp.Name(), s.attPath(id)); err != nil {
		return "", 0, fmt.Errorf("store upload: %w", err)
	}
	keep = true
	if _, err := s.db.ExecContext(ctx, `INSERT INTO attachments (id, conv_id, uploader_id, size, created_at) VALUES (?,?,?,?,?)`,
		id, convID, uploaderID, size, nowMs()); err != nil {
		_ = os.Remove(s.attPath(id))
		return "", 0, fmt.Errorf("record upload: %w", err)
	}
	return id, size, nil
}

// OpenAttachment opens an encrypted file for a member of its conversation; anyone else gets ErrNotFound.
func (s *Store) OpenAttachment(ctx context.Context, id string, userID int64) (*os.File, error) {
	if !ValidAttachmentID(id) {
		return nil, ErrNotFound
	}
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM attachments a JOIN conversations c ON c.id = a.conv_id
		WHERE a.id = ?1 AND (c.user_a = ?2 OR c.user_b = ?2)`, id, userID).Scan(&n)
	if err != nil {
		return nil, fmt.Errorf("check attachment: %w", err)
	}
	if n == 0 {
		return nil, ErrNotFound
	}
	f, err := os.Open(s.attPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("open attachment: %w", err)
	}
	return f, nil
}

// deleteAttachmentRows deletes matching rows inside tx and returns their ids, so the caller removes the files after
// the commit (a file is only removed once nothing can point to it any more).
func deleteAttachmentRows(ctx context.Context, tx *sql.Tx, where string, args ...any) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id FROM attachments WHERE `+where, args...)
	if err != nil {
		return nil, fmt.Errorf("list attachments: %w", err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan attachment: %w", err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	if _, err := tx.ExecContext(ctx, `DELETE FROM attachments WHERE `+where, args...); err != nil {
		return nil, fmt.Errorf("delete attachments: %w", err)
	}
	return ids, nil
}

func (s *Store) removeFiles(ids []string) {
	for _, id := range ids {
		if ValidAttachmentID(id) {
			_ = os.Remove(s.attPath(id))
		}
	}
}

// purgeAttachments removes uploads never used by a message, and files on disk that no row knows (a crash between
// writing and recording, or a deleted conversation), plus stale partial uploads.
func (s *Store) purgeAttachments(ctx context.Context) error {
	var ids []string
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		var err error
		ids, err = deleteAttachmentRows(ctx, tx, `message_id IS NULL AND created_at < ?`, nowMs()-UnlinkedMaxAge.Milliseconds())
		return err
	})
	if err != nil {
		return err
	}
	s.removeFiles(ids)
	entries, err := os.ReadDir(filepath.Join(s.dir, "attachments"))
	if err != nil {
		return fmt.Errorf("read attachments dir: %w", err)
	}
	for _, e := range entries {
		name := e.Name()
		info, err := e.Info()
		if err != nil || time.Since(info.ModTime()) < time.Hour {
			continue // too fresh: may be an upload being recorded right now
		}
		if strings.HasPrefix(name, ".up-") {
			_ = os.Remove(filepath.Join(s.dir, "attachments", name))
			continue
		}
		if !ValidAttachmentID(name) {
			continue
		}
		var n int
		if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM attachments WHERE id = ?`, name).Scan(&n); err == nil && n == 0 {
			_ = os.Remove(s.attPath(name))
		}
	}
	return nil
}
