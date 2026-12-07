package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// DeviceLinkTTL is how long a QR device link works (PROTOCOL.md 3.1).
var DeviceLinkTTL = 10 * time.Minute

// ErrBadDeviceLink means the link is unknown, used, expired, or its proof is wrong.
var ErrBadDeviceLink = errors.New("bad device link")

// CreateDeviceLink stores a one-time device link, replacing the user's other open one.
func (s *Store) CreateDeviceLink(ctx context.Context, userID int64, id string, auth []byte, wrap string) (expires int64, err error) {
	salt, hash := NewProof(auth)
	expires = nowMs() + DeviceLinkTTL.Milliseconds()
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM device_links WHERE user_id = ?`, userID); err != nil {
			return fmt.Errorf("drop old device links: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO device_links (id, user_id, auth_salt, auth_hash, wrap, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`,
			id, userID, salt, hash, wrap, nowMs(), expires); err != nil {
			return fmt.Errorf("insert device link: %w", err)
		}
		return nil
	})
	return expires, err
}

// DeleteDeviceLink cancels a user's open device link.
func (s *Store) DeleteDeviceLink(ctx context.Context, userID int64, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM device_links WHERE id = ? AND user_id = ?`, id, userID); err != nil {
		return fmt.Errorf("delete device link: %w", err)
	}
	return nil
}

// ClaimDeviceLink checks the proof and consumes the link in one transaction. It returns the account and the wrapped
// private key. A wrong proof does not consume the link (the owner's real phone can still use it).
func (s *Store) ClaimDeviceLink(ctx context.Context, id string, auth []byte) (u *User, wrap string, err error) {
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		var userID, expires int64
		var salt, hash []byte
		e := tx.QueryRowContext(ctx, `SELECT user_id, auth_salt, auth_hash, wrap, expires_at FROM device_links WHERE id = ?`, id).
			Scan(&userID, &salt, &hash, &wrap, &expires)
		if errors.Is(e, sql.ErrNoRows) {
			CheckProof(make([]byte, 16), make([]byte, 32), auth) // keep timing similar
			return ErrBadDeviceLink
		}
		if e != nil {
			return fmt.Errorf("read device link: %w", e)
		}
		if expires < nowMs() || !CheckProof(salt, hash, auth) {
			return ErrBadDeviceLink
		}
		if _, e := tx.ExecContext(ctx, `DELETE FROM device_links WHERE id = ?`, id); e != nil {
			return fmt.Errorf("use device link: %w", e)
		}
		u, e = scanUser(tx.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = ?`, userID))
		return e
	})
	if err != nil {
		return nil, "", err
	}
	return u, wrap, nil
}
