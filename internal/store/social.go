package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// Invite is an open invite code.
type Invite struct {
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expires_at"`
}

// CreateInvite creates an invite. createdBy = 0 means the operator (no member limit).
func (s *Store) CreateInvite(ctx context.Context, createdBy int64) (*Invite, error) {
	var inv Invite
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		var by any
		if createdBy != 0 {
			var n int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM invites WHERE created_by = ? AND used_at IS NULL AND expires_at > ?`, createdBy, nowMs()).Scan(&n); err != nil {
				return fmt.Errorf("count invites: %w", err)
			}
			if n >= MaxOpenInvites {
				return ErrInviteLimit
			}
			by = createdBy
		}
		inv = Invite{Code: inviteCode(), ExpiresAt: nowMs() + InviteTTL.Milliseconds()}
		if _, err := tx.ExecContext(ctx, `INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?,?,?,?)`, inv.Code, by, nowMs(), inv.ExpiresAt); err != nil {
			return fmt.Errorf("insert invite: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &inv, nil
}

// ListInvites lists a member's open invites.
func (s *Store) ListInvites(ctx context.Context, userID int64) ([]Invite, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT code, expires_at FROM invites WHERE created_by = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at`, userID, nowMs())
	if err != nil {
		return nil, fmt.Errorf("list invites: %w", err)
	}
	defer rows.Close()
	out := []Invite{}
	for rows.Next() {
		var i Invite
		if err := rows.Scan(&i.Code, &i.ExpiresAt); err != nil {
			return nil, fmt.Errorf("scan invite: %w", err)
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// DeleteInvite cancels an open invite owned by the user.
func (s *Store) DeleteInvite(ctx context.Context, userID int64, code string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM invites WHERE code = ? AND created_by = ? AND used_at IS NULL`, strings.ToUpper(code), userID)
	if err != nil {
		return fmt.Errorf("delete invite: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// CreateLink makes a single-use contact link token.
func (s *Store) CreateLink(ctx context.Context, ownerID int64) (token string, expires int64, err error) {
	token = randToken(18)
	expires = nowMs() + LinkTTL.Milliseconds()
	if _, err = s.db.ExecContext(ctx, `INSERT INTO links (token, owner_id, created_at, expires_at) VALUES (?,?,?,?)`, token, ownerID, nowMs(), expires); err != nil {
		return "", 0, fmt.Errorf("insert link: %w", err)
	}
	return token, expires, nil
}

// RedeemLink consumes a link and files a request from the redeemer to the link's owner.
// The owner is returned so the caller can notify them.
func (s *Store) RedeemLink(ctx context.Context, token string, redeemerID int64) (reqID, ownerID int64, ownerName string, err error) {
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		var used sql.NullInt64
		var expires int64
		e := tx.QueryRowContext(ctx, `SELECT l.owner_id, l.expires_at, l.used_at, u.username FROM links l JOIN users u ON u.id = l.owner_id WHERE l.token = ?`, token).
			Scan(&ownerID, &expires, &used, &ownerName)
		if errors.Is(e, sql.ErrNoRows) || (e == nil && (used.Valid || expires < nowMs())) {
			return ErrBadLink
		}
		if e != nil {
			return fmt.Errorf("read link: %w", e)
		}
		if ownerID == redeemerID {
			return ErrSelf
		}
		id, e := createRequestTx(ctx, tx, redeemerID, ownerID)
		if e != nil {
			return e
		}
		reqID = id
		if _, e := tx.ExecContext(ctx, `UPDATE links SET used_at = ? WHERE token = ?`, nowMs(), token); e != nil {
			return fmt.Errorf("use link: %w", e)
		}
		return nil
	})
	return
}

// Request is a pending contact request.
type Request struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	At       int64  `json:"at"`
}

func createRequestTx(ctx context.Context, tx *sql.Tx, from, to int64) (int64, error) {
	if from == to {
		return 0, ErrSelf
	}
	a, b := orderPair(from, to)
	var n int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM conversations WHERE user_a = ? AND user_b = ?`, a, b).Scan(&n); err != nil {
		return 0, fmt.Errorf("check conversation: %w", err)
	}
	if n > 0 {
		return 0, ErrConnected
	}
	// A request already waiting in the other direction: tell the caller instead of creating a duplicate.
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM requests WHERE ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))`, from, to, to, from).Scan(&n); err != nil {
		return 0, fmt.Errorf("check requests: %w", err)
	}
	if n > 0 {
		return 0, ErrRequested
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO requests (from_id, to_id, created_at) VALUES (?,?,?)`, from, to, nowMs())
	if err != nil {
		return 0, fmt.Errorf("insert request: %w", err)
	}
	id, _ := res.LastInsertId()
	return id, nil
}

// CreateRequest files a contact request by exact username.
func (s *Store) CreateRequest(ctx context.Context, from int64, toName string) (reqID, toID int64, err error) {
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		e := tx.QueryRowContext(ctx, `SELECT id FROM users WHERE username = ?`, toName).Scan(&toID)
		if errors.Is(e, sql.ErrNoRows) {
			return ErrNotFound
		}
		if e != nil {
			return fmt.Errorf("find user: %w", e)
		}
		reqID, e = createRequestTx(ctx, tx, from, toID)
		return e
	})
	return
}

// ListRequests returns pending requests for a user (declined ones stay hidden from the sender).
func (s *Store) ListRequests(ctx context.Context, userID int64) (incoming, outgoing []Request, err error) {
	incoming, outgoing = []Request{}, []Request{}
	rows, err := s.db.QueryContext(ctx, `SELECT r.id, u.username, r.created_at FROM requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = ? AND r.status = 'pending' ORDER BY r.created_at`, userID)
	if err != nil {
		return nil, nil, fmt.Errorf("list incoming: %w", err)
	}
	for rows.Next() {
		var r Request
		if err := rows.Scan(&r.ID, &r.Username, &r.At); err != nil {
			rows.Close()
			return nil, nil, fmt.Errorf("scan incoming: %w", err)
		}
		incoming = append(incoming, r)
	}
	rows.Close()
	rows, err = s.db.QueryContext(ctx, `SELECT r.id, u.username, r.created_at FROM requests r JOIN users u ON u.id = r.to_id WHERE r.from_id = ? ORDER BY r.created_at`, userID)
	if err != nil {
		return nil, nil, fmt.Errorf("list outgoing: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var r Request
		if err := rows.Scan(&r.ID, &r.Username, &r.At); err != nil {
			return nil, nil, fmt.Errorf("scan outgoing: %w", err)
		}
		outgoing = append(outgoing, r)
	}
	return incoming, outgoing, rows.Err()
}

// AcceptRequest turns a pending request addressed to userID into a conversation.
func (s *Store) AcceptRequest(ctx context.Context, reqID, userID int64) (convID string, fromID int64, err error) {
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		var status string
		e := tx.QueryRowContext(ctx, `SELECT from_id, status FROM requests WHERE id = ? AND to_id = ?`, reqID, userID).Scan(&fromID, &status)
		if errors.Is(e, sql.ErrNoRows) || (e == nil && status != "pending") {
			return ErrNotFound
		}
		if e != nil {
			return fmt.Errorf("read request: %w", e)
		}
		a, b := orderPair(fromID, userID)
		convID = randToken(16)
		if _, e := tx.ExecContext(ctx, `INSERT INTO conversations (id, user_a, user_b, created_at) VALUES (?,?,?,?)`, convID, a, b, nowMs()); e != nil {
			return fmt.Errorf("insert conversation: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `DELETE FROM requests WHERE id = ?`, reqID); e != nil {
			return fmt.Errorf("delete request: %w", e)
		}
		return nil
	})
	return
}

// DeclineRequest hides a request; the sender is never told and cannot ask again.
func (s *Store) DeclineRequest(ctx context.Context, reqID, userID int64) error {
	res, err := s.db.ExecContext(ctx, `UPDATE requests SET status = 'declined' WHERE id = ? AND to_id = ? AND status = 'pending'`, reqID, userID)
	if err != nil {
		return fmt.Errorf("decline request: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// CancelRequest removes an outgoing request.
func (s *Store) CancelRequest(ctx context.Context, reqID, userID int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM requests WHERE id = ? AND from_id = ?`, reqID, userID)
	if err != nil {
		return fmt.Errorf("cancel request: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func orderPair(x, y int64) (int64, int64) {
	if x < y {
		return x, y
	}
	return y, x
}

// AcceptInvite is a member (already with an account) opening an invite link: the conversation with the inviter is
// created at once and the invite is removed. When they already have a conversation, the invite is just removed and
// existed is true. Opening one's own invite is ErrSelf and leaves it in place; an operator invite (no inviter) is only
// for new accounts, so it is ErrBadInvite here.
func (s *Store) AcceptInvite(ctx context.Context, code string, userID int64) (convID string, inviterID int64, existed bool, err error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	err = withTx(ctx, s.db, func(tx *sql.Tx) error {
		var by sql.NullInt64
		var expires int64
		var used sql.NullInt64
		e := tx.QueryRowContext(ctx, `SELECT created_by, expires_at, used_at FROM invites WHERE code = ?`, code).Scan(&by, &expires, &used)
		if errors.Is(e, sql.ErrNoRows) || (e == nil && (used.Valid || expires < nowMs() || !by.Valid)) {
			return ErrBadInvite
		}
		if e != nil {
			return fmt.Errorf("read invite: %w", e)
		}
		inviterID = by.Int64
		if inviterID == userID {
			return ErrSelf
		}
		a, b := orderPair(inviterID, userID)
		e = tx.QueryRowContext(ctx, `SELECT id FROM conversations WHERE user_a = ? AND user_b = ?`, a, b).Scan(&convID)
		switch {
		case e == nil:
			existed = true
		case errors.Is(e, sql.ErrNoRows):
			convID = randToken(16)
			if _, e := tx.ExecContext(ctx, `INSERT INTO conversations (id, user_a, user_b, created_at) VALUES (?,?,?,?)`, convID, a, b, nowMs()); e != nil {
				return fmt.Errorf("insert conversation: %w", e)
			}
		default:
			return fmt.Errorf("find conversation: %w", e)
		}
		// Any request still waiting between the two is settled by this.
		if _, e := tx.ExecContext(ctx, `DELETE FROM requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)`, inviterID, userID, userID, inviterID); e != nil {
			return fmt.Errorf("settle requests: %w", e)
		}
		if _, e := tx.ExecContext(ctx, `DELETE FROM invites WHERE code = ?`, code); e != nil {
			return fmt.Errorf("remove invite: %w", e)
		}
		return nil
	})
	return
}
