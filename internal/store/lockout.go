package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Lockout policy (PROTOCOL.md 6.1.1): up to FreeFails failures are free; the FreeFails-th and each later failure lock
// the key for 1, 2, 4, 8... minutes, capped by the caller. A key forgets its failures after FailMemory without one.
const (
	FreeFails  = 5
	FailMemory = 24 * time.Hour
	firstLock  = time.Minute
)

// LockedFor reports how long the key stays locked (0 = free to try).
func (s *Store) LockedFor(ctx context.Context, key string) (time.Duration, error) {
	var until int64
	err := s.db.QueryRowContext(ctx, `SELECT locked_until FROM auth_failures WHERE key = ?`, key).Scan(&until)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("read lockout: %w", err)
	}
	if left := until - nowMs(); left > 0 {
		return time.Duration(left) * time.Millisecond, nil
	}
	return 0, nil
}

// RecordFailure counts one failure and returns the lock it causes (0 while failures are still free).
func (s *Store) RecordFailure(ctx context.Context, key string, maxLock time.Duration) (time.Duration, error) {
	var lock time.Duration
	err := withTx(ctx, s.db, func(tx *sql.Tx) error {
		now := nowMs()
		var fails int
		var last int64
		e := tx.QueryRowContext(ctx, `SELECT fails, last_at FROM auth_failures WHERE key = ?`, key).Scan(&fails, &last)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return fmt.Errorf("read failures: %w", e)
		}
		if now-last > FailMemory.Milliseconds() {
			fails = 0
		}
		fails++
		lock = LockDuration(fails, maxLock)
		if _, e := tx.ExecContext(ctx, `INSERT INTO auth_failures (key, fails, last_at, locked_until) VALUES (?,?,?,?)
			ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, last_at = excluded.last_at, locked_until = excluded.locked_until`,
			key, fails, now, now+lock.Milliseconds()); e != nil {
			return fmt.Errorf("write failures: %w", e)
		}
		return nil
	})
	return lock, err
}

// LockDuration is the lock caused by the n-th failure in a row.
func LockDuration(fails int, maxLock time.Duration) time.Duration {
	if fails < FreeFails {
		return 0
	}
	d := firstLock
	for i := FreeFails; i < fails && d < maxLock; i++ {
		d *= 2
	}
	return min(d, maxLock)
}

// ClearFailures forgets a key (after a success).
func (s *Store) ClearFailures(ctx context.Context, key string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM auth_failures WHERE key = ?`, key); err != nil {
		return fmt.Errorf("clear failures: %w", err)
	}
	return nil
}

// purgeFailures drops counters that are no longer locked and old enough to be forgotten.
func purgeFailures(ctx context.Context, db *sql.DB) error {
	now := nowMs()
	if _, err := db.ExecContext(ctx, `DELETE FROM auth_failures WHERE locked_until < ? AND last_at < ?`, now, now-FailMemory.Milliseconds()); err != nil {
		return fmt.Errorf("purge failures: %w", err)
	}
	return nil
}
