package store

import (
	"context"
	"fmt"
)

// PushSub is one browser's Web Push subscription.
type PushSub struct {
	ID        int64
	SessionID int64
	Endpoint  string
	P256dh    []byte
	Auth      []byte
}

// SavePushSub stores (or moves to this session) a subscription.
func (s *Store) SavePushSub(ctx context.Context, userID, sessionID int64, endpoint string, p256dh, auth []byte) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO push_subs (user_id, session_id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?,?)
		ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth`,
		userID, sessionID, endpoint, p256dh, auth, nowMs())
	if err != nil {
		return fmt.Errorf("save push subscription: %w", err)
	}
	return nil
}

// DeletePushSub removes a user's subscription by endpoint.
func (s *Store) DeletePushSub(ctx context.Context, userID int64, endpoint string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?`, userID, endpoint); err != nil {
		return fmt.Errorf("delete push subscription: %w", err)
	}
	return nil
}

// DeletePushSubID removes a subscription the push service called dead.
func (s *Store) DeletePushSubID(ctx context.Context, id int64) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM push_subs WHERE id = ?`, id); err != nil {
		return fmt.Errorf("delete push subscription: %w", err)
	}
	return nil
}

// PushSubs lists a user's subscriptions.
func (s *Store) PushSubs(ctx context.Context, userID int64) ([]PushSub, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, session_id, endpoint, p256dh, auth FROM push_subs WHERE user_id = ?`, userID)
	if err != nil {
		return nil, fmt.Errorf("list push subscriptions: %w", err)
	}
	defer rows.Close()
	var out []PushSub
	for rows.Next() {
		var p PushSub
		if err := rows.Scan(&p.ID, &p.SessionID, &p.Endpoint, &p.P256dh, &p.Auth); err != nil {
			return nil, fmt.Errorf("scan push subscription: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
