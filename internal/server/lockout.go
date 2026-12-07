package server

import (
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Brute-force protection (PROTOCOL.md 6.1.1). Counters live in the database, so a restart does not reset them.
// One IP counter is shared by every kind of check (site password, invite, sign-in, device link), so switching
// between them gives an attacker no extra tries. A success never clears the IP counter: an attacker with an account
// of their own could otherwise reset it between guesses. It only clears the username counter.

type lockKey struct {
	key string
	max time.Duration
}

const (
	ipLockCap   = 24 * time.Hour
	userLockCap = time.Hour // short cap: an attacker can slow a member down, never lock them out for days
)

func ipLock(r *http.Request) lockKey { return lockKey{"ip:" + clientIP(r), ipLockCap} }
func userLock(name string) lockKey   { return lockKey{"user:" + name, userLockCap} }

// locked answers 429 and returns true when any of the keys is locked. Nothing is checked while locked.
func (s *Server) locked(w http.ResponseWriter, r *http.Request, keys ...lockKey) bool {
	var worst time.Duration
	for _, k := range keys {
		d, err := s.st.LockedFor(r.Context(), k.key)
		if err != nil {
			s.internal(w, "lockout check", err) // fail closed
			return true
		}
		worst = max(worst, d)
	}
	if worst <= 0 {
		return false
	}
	secs := int(math.Ceil(worst.Seconds()))
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	writeJSON(w, http.StatusTooManyRequests, struct {
		apiErr
		RetryAfter int `json:"retry_after"`
	}{apiErr{"slow_down", "Too many tries. Please wait before trying again."}, secs})
	return true
}

// failed counts one failure on every key and logs it (IP and kind only, never what was typed).
func (s *Server) failed(r *http.Request, kind string, keys ...lockKey) {
	ip := clientIP(r)
	s.log.Warn("auth failure", "kind", kind, "ip", ip)
	for _, k := range keys {
		lock, err := s.st.RecordFailure(r.Context(), k.key, k.max)
		if err != nil {
			s.log.Error("record failure", "kind", kind, "err", err)
			continue
		}
		if lock > 0 {
			scope, _, _ := strings.Cut(k.key, ":")
			s.log.Warn("locked after repeated failures", "kind", kind, "ip", ip, "scope", scope, "for", lock.String())
		}
	}
}

// succeeded forgets the failures of the given keys.
func (s *Server) succeeded(r *http.Request, keys ...lockKey) {
	for _, k := range keys {
		if err := s.st.ClearFailures(r.Context(), k.key); err != nil {
			s.log.Error("clear failures", "err", err)
		}
	}
}
