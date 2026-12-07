package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"time"

	"commu/internal/push"
	"commu/internal/store"
)

// Notifications (PROTOCOL.md 9). A push carries only {"t": kind, "c": conversation id}, encrypted for the browser by
// the Web Push standard; the notification the phone shows is generic ("You have a new message"), never a name or
// text. Devices that have Commu on screen get no push: they already show it.

type pushSender interface {
	Send(ctx context.Context, sub push.Subscription, msg push.Message) error
}

type notice struct {
	Kind string // msg | call | missed | chat | request
	Conv string // conversation to open on tap ("" for a request)
}

// initPush loads (or makes) the server's VAPID key; without it notifications are simply off.
func (s *Server) initPush() {
	keys, err := push.LoadOrCreateKeys(filepath.Join(s.cfg.DataDir, "push-vapid.pem"))
	if err != nil {
		s.log.Error("push keys unavailable, notifications are off", "err", err)
		return
	}
	s.pushKeys = keys
	scheme := "https://"
	if s.cfg.DevMode {
		scheme = "http://"
	}
	s.pusher = push.NewSender(keys, scheme+s.cfg.PublicHost)
}

// notify pushes to the user's devices that turned notifications on and do not have Commu on screen. It returns at
// once (sending happens in the background) and reports whether at least one device was notified.
func (s *Server) notify(userID int64, n notice) bool {
	if s.pusher == nil {
		return false
	}
	subs, err := s.st.PushSubs(context.Background(), userID)
	if err != nil || len(subs) == 0 {
		return false
	}
	visible := s.hub.VisibleSessions(userID)
	payload, _ := json.Marshal(map[string]string{"t": n.Kind, "c": n.Conv})
	msg := push.Message{Payload: payload, TTL: 24 * time.Hour, Urgency: "normal", Topic: n.Kind}
	switch n.Kind {
	case "call":
		msg.TTL, msg.Urgency = 45*time.Second, "high" // a ring is useless later
	case "missed", "msg":
		msg.Urgency = "high"
	}
	sent := false
	for _, sub := range subs {
		if visible[sub.SessionID] {
			continue
		}
		sent = true
		go func(sub store.PushSub) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			err := s.pusher.Send(ctx, push.Subscription{Endpoint: sub.Endpoint, P256dh: sub.P256dh, Auth: sub.Auth}, msg)
			switch {
			case errors.Is(err, push.ErrGone), errors.Is(err, push.ErrBadEndpoint):
				_ = s.st.DeletePushSubID(context.Background(), sub.ID)
			case err != nil:
				s.log.Warn("push not delivered", "kind", n.Kind) // never the endpoint: it is a capability
			}
		}(sub)
	}
	return sent
}

func (s *Server) handlePushKey(w http.ResponseWriter, _ *http.Request) {
	if s.pushKeys == nil {
		apiError(w, http.StatusServiceUnavailable, "no_push", "Notifications are not available on this server.")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"key": b64u.EncodeToString(s.pushKeys.PublicKey())})
}

func (s *Server) handlePushSubscribe(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Endpoint string `json:"endpoint"`
		P256dh   string `json:"p256dh"`
		Auth     string `json:"auth"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	p256dh, okK := decodeLen(body.P256dh, 65)
	auth, okA := decodeLen(body.Auth, 16)
	if !okK || !okA || p256dh[0] != 4 || len(body.Endpoint) > 1024 || !s.validEndpoint(body.Endpoint) {
		apiError(w, http.StatusBadRequest, "bad_request", "This browser's notification details are not valid.")
		return
	}
	sess := sessionOf(r)
	if err := s.st.SavePushSub(r.Context(), sess.UserID, sess.ID, body.Endpoint, p256dh, auth); err != nil {
		s.internal(w, "save push subscription", err)
		return
	}
	noContent(w)
}

func (s *Server) handlePushUnsubscribe(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Endpoint string `json:"endpoint"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if err := s.st.DeletePushSub(r.Context(), sessionOf(r).UserID, body.Endpoint); err != nil {
		s.internal(w, "delete push subscription", err)
		return
	}
	noContent(w)
}

// handlePushTest sends a test notification to this device only (even with Commu on screen), so a member can see that
// notifications work. Limited like requests to avoid misuse.
func (s *Server) handlePushTest(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	key := "pushtest:" + b64u.EncodeToString([]byte{byte(sess.ID), byte(sess.ID >> 8), byte(sess.ID >> 16)})
	if s.askLim.Blocked(key) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tests. Please wait a little.")
		return
	}
	s.askLim.Fail(key)
	if s.pusher == nil {
		apiError(w, http.StatusServiceUnavailable, "no_push", "Notifications are not available on this server.")
		return
	}
	subs, err := s.st.PushSubs(r.Context(), sess.UserID)
	if err != nil {
		s.internal(w, "list push subscriptions", err)
		return
	}
	payload, _ := json.Marshal(map[string]string{"t": "test"})
	for _, sub := range subs {
		if sub.SessionID != sess.ID {
			continue
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		err := s.pusher.Send(ctx, push.Subscription{Endpoint: sub.Endpoint, P256dh: sub.P256dh, Auth: sub.Auth}, push.Message{Payload: payload, TTL: time.Minute, Urgency: "high"})
		cancel()
		if errors.Is(err, push.ErrGone) || errors.Is(err, push.ErrBadEndpoint) {
			_ = s.st.DeletePushSubID(r.Context(), sub.ID)
			apiError(w, http.StatusGone, "push_gone", "This device's notifications stopped working. Turn them off and on again.")
			return
		}
		if err != nil {
			apiError(w, http.StatusBadGateway, "push_failed", "The notification service did not take it. Please try again later.")
			return
		}
		noContent(w)
		return
	}
	apiError(w, http.StatusNotFound, "not_found", "Notifications are not on for this device.")
}
