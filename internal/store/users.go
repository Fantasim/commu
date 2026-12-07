package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// User is a row of the users table (secrets are hashed or wrapped client-side).
type User struct {
	ID        int64
	Username  string
	KdfSalt   string
	KdfIter   int
	AuthSalt  []byte
	AuthHash  []byte
	Pub       string
	WrapPass  string
	InvitedBy sql.NullInt64
	CreatedAt int64
	// Profile picture (PROTOCOL.md 4.3): encrypted file id and its key wrapped for the owner's devices.
	AvatarID   sql.NullString
	AvatarSelf sql.NullString

	// ConvID is set by CreateUser when the account came from a member's invite: inviting someone means you want
	// to talk to them, so the conversation between the new member and the inviter exists from the start.
	ConvID string
}

// NewProof builds (salt, SHA-256(salt||proof)) for a client-supplied proof.
func NewProof(proof []byte) (salt, hash []byte) {
	salt = make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		panic("crypto/rand failed: " + err.Error())
	}
	return salt, hashProof(salt, proof)
}

func hashProof(salt, proof []byte) []byte {
	h := sha256.New()
	h.Write(salt)
	h.Write(proof)
	return h.Sum(nil)
}

// CheckProof compares a proof with the stored hash in constant time.
func CheckProof(salt, hash, proof []byte) bool {
	return subtle.ConstantTimeCompare(hashProof(salt, proof), hash) == 1
}

const userCols = `id, username, kdf_salt, kdf_iter, auth_salt, auth_hash, pub, wrap_pass, invited_by, created_at, avatar_id, avatar_self`

func scanUser(r interface{ Scan(...any) error }) (*User, error) {
	var u User
	err := r.Scan(&u.ID, &u.Username, &u.KdfSalt, &u.KdfIter, &u.AuthSalt, &u.AuthHash,
		&u.Pub, &u.WrapPass, &u.InvitedBy, &u.CreatedAt, &u.AvatarID, &u.AvatarSelf)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("scan user: %w", err)
	}
	return &u, nil
}

// UserByName finds a user by (already lower-cased) username.
func (s *Store) UserByName(ctx context.Context, name string) (*User, error) {
	return scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE username = ?`, name))
}

// UserByID finds a user by id.
func (s *Store) UserByID(ctx context.Context, id int64) (*User, error) {
	return scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = ?`, id))
}

// CreateUser consumes the invite and creates the account in one transaction.
func (s *Store) CreateUser(ctx context.Context, u *User, inviteCode string) error {
	inviteCode = strings.ToUpper(strings.TrimSpace(inviteCode))
	return withTx(ctx, s.db, func(tx *sql.Tx) error {
		var createdBy sql.NullInt64
		var usedAt sql.NullInt64
		var expires int64
		err := tx.QueryRowContext(ctx, `SELECT created_by, expires_at, used_at FROM invites WHERE code = ?`, inviteCode).
			Scan(&createdBy, &expires, &usedAt)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (usedAt.Valid || expires < nowMs())) {
			return ErrBadInvite
		}
		if err != nil {
			return fmt.Errorf("read invite: %w", err)
		}
		u.InvitedBy = createdBy
		u.CreatedAt = nowMs()
		res, err := tx.ExecContext(ctx, `INSERT INTO users (username, kdf_salt, kdf_iter, auth_salt, auth_hash, pub, wrap_pass, invited_by, created_at)
			VALUES (?,?,?,?,?,?,?,?,?)`,
			u.Username, u.KdfSalt, u.KdfIter, u.AuthSalt, u.AuthHash, u.Pub, u.WrapPass, u.InvitedBy, u.CreatedAt)
		if err != nil {
			if strings.Contains(err.Error(), "UNIQUE") {
				return ErrNameTaken
			}
			return fmt.Errorf("insert user: %w", err)
		}
		u.ID, _ = res.LastInsertId()
		if _, err := tx.ExecContext(ctx, `UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?`, u.ID, nowMs(), inviteCode); err != nil {
			return fmt.Errorf("use invite: %w", err)
		}
		if createdBy.Valid {
			a, b := orderPair(u.ID, createdBy.Int64)
			u.ConvID = randToken(16)
			if _, err := tx.ExecContext(ctx, `INSERT INTO conversations (id, user_a, user_b, created_at) VALUES (?,?,?,?)`, u.ConvID, a, b, nowMs()); err != nil {
				return fmt.Errorf("conversation with inviter: %w", err)
			}
		}
		return nil
	})
}

// Session is what the server needs to know about a signed-in request.
type Session struct {
	ID       int64
	UserID   int64
	Username string
}

// SessionInfo is a row shown in the settings screen.
type SessionInfo struct {
	ID        int64  `json:"id"`
	Label     string `json:"label"`
	CreatedAt int64  `json:"created_at"`
	LastSeen  int64  `json:"last_seen"`
	Current   bool   `json:"current"`
}

// CreateSession stores a new session and returns the cookie token.
func (s *Store) CreateSession(ctx context.Context, userID int64, label string) (string, error) {
	token := randToken(32)
	now := nowMs()
	if _, err := s.db.ExecContext(ctx, `INSERT INTO sessions (user_id, token_hash, label, created_at, last_seen, expires_at) VALUES (?,?,?,?,?,?)`,
		userID, tokenHash(token), label, now, now, now+SessionTTL.Milliseconds()); err != nil {
		return "", fmt.Errorf("insert session: %w", err)
	}
	return token, nil
}

func tokenHash(token string) []byte {
	h := sha256.Sum256([]byte(token))
	return h[:]
}

// SessionByToken resolves a cookie token, sliding its last_seen forward.
func (s *Store) SessionByToken(ctx context.Context, token string) (*Session, error) {
	var ss Session
	var expires int64
	err := s.db.QueryRowContext(ctx, `SELECT s.id, s.user_id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
		tokenHash(token)).Scan(&ss.ID, &ss.UserID, &ss.Username, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read session: %w", err)
	}
	if expires < nowMs() {
		_ = s.DeleteSession(ctx, ss.UserID, ss.ID)
		return nil, ErrNotFound
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE sessions SET last_seen = ? WHERE id = ? AND last_seen < ?`, nowMs(), ss.ID, nowMs()-60_000); err != nil {
		return nil, fmt.Errorf("touch session: %w", err)
	}
	return &ss, nil
}

// ListSessions lists a user's sessions.
func (s *Store) ListSessions(ctx context.Context, userID, currentID int64) ([]SessionInfo, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, label, created_at, last_seen FROM sessions WHERE user_id = ? ORDER BY last_seen DESC`, userID)
	if err != nil {
		return nil, fmt.Errorf("list sessions: %w", err)
	}
	defer rows.Close()
	out := []SessionInfo{}
	for rows.Next() {
		var si SessionInfo
		if err := rows.Scan(&si.ID, &si.Label, &si.CreatedAt, &si.LastSeen); err != nil {
			return nil, fmt.Errorf("scan session: %w", err)
		}
		si.Current = si.ID == currentID
		out = append(out, si)
	}
	return out, rows.Err()
}

// DeleteSession removes one session of a user.
func (s *Store) DeleteSession(ctx context.Context, userID, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE id = ? AND user_id = ?`, id, userID)
	if err != nil {
		return fmt.Errorf("delete session: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// PurgeExpired removes dead sessions, invites and links.
func (s *Store) PurgeExpired(ctx context.Context) error {
	now := nowMs()
	for _, q := range []string{
		`DELETE FROM sessions WHERE expires_at < ?`,
		`DELETE FROM invites WHERE used_at IS NULL AND expires_at < ?`,
		`DELETE FROM links WHERE expires_at < ?`,
		`DELETE FROM device_links WHERE expires_at < ?`,
	} {
		if _, err := s.db.ExecContext(ctx, q, now); err != nil {
			return fmt.Errorf("purge: %w", err)
		}
	}
	if err := purgeFailures(ctx, s.db); err != nil {
		return err
	}
	return s.purgeAttachments(ctx)
}

// InviteInfo says whether the code is open (unused, not expired) and who made it ("" = the operator).
func (s *Store) InviteInfo(ctx context.Context, code string) (inviter string, err error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	err = s.db.QueryRowContext(ctx, `SELECT COALESCE(u.username, '') FROM invites i LEFT JOIN users u ON u.id = i.created_by
		WHERE i.code = ? AND i.used_at IS NULL AND i.expires_at > ?`, code, nowMs()).Scan(&inviter)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrBadInvite
	}
	if err != nil {
		return "", fmt.Errorf("invite info: %w", err)
	}
	return inviter, nil
}

// ChangePassword stores the material of a new password and ends every other session of the user.
func (s *Store) ChangePassword(ctx context.Context, userID, keepSession int64, kdfSalt string, kdfIter int, authSalt, authHash []byte, wrapPass string) error {
	return withTx(ctx, s.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `UPDATE users SET kdf_salt = ?, kdf_iter = ?, auth_salt = ?, auth_hash = ?, wrap_pass = ? WHERE id = ?`,
			kdfSalt, kdfIter, authSalt, authHash, wrapPass, userID); err != nil {
			return fmt.Errorf("update password: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = ? AND id <> ?`, userID, keepSession); err != nil {
			return fmt.Errorf("end other sessions: %w", err)
		}
		return nil
	})
}
