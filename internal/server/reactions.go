package server

import (
	"errors"
	"net/http"
	"strconv"

	"commu/internal/store"
)

const maxReactionCT = 256 // a padded emoji: 32 or 64 bytes of plaintext, plus the tag, in base64

// messageID reads {mid} from the path; a bad one gets the same 404 as a missing message.
func messageID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	mid, err := strconv.ParseInt(r.PathValue("mid"), 10, 64)
	if err != nil || mid <= 0 {
		apiError(w, http.StatusNotFound, "not_found", "No such message.")
		return 0, false
	}
	return mid, true
}

// handleMessage returns one message (a reply's quote, a saved message): 404 once it was deleted.
func (s *Server) handleMessage(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	mid, ok := messageID(w, r)
	if !ok {
		return
	}
	m, err := s.st.MessageByID(r.Context(), c.ID, mid, sessionOf(r).UserID)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such message.")
		return
	}
	if err != nil {
		s.internal(w, "read message", err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

// handleDelete removes the caller's own message for both people (PROTOCOL.md 4): nothing is left in its place.
func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	mid, ok := messageID(w, r)
	if !ok {
		return
	}
	sess := sessionOf(r)
	err := s.st.DeleteMessage(r.Context(), c.ID, mid, sess.UserID)
	if errors.Is(err, store.ErrNotDeletable) {
		apiError(w, http.StatusForbidden, "not_deletable", "Only your own messages can be deleted.")
		return
	}
	if err != nil {
		s.internal(w, "delete message", err)
		return
	}
	ev := map[string]any{"t": "delete", "conv": c.ID, "id": mid}
	s.hub.Send(c.PeerID, ev)
	s.hub.Send(sess.UserID, ev)
	noContent(w)
}

// handleReaction sets (PUT) or removes (DELETE) the caller's encrypted reaction to a message.
func (s *Server) handleReaction(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	mid, ok := messageID(w, r)
	if !ok {
		return
	}
	sess := sessionOf(r)
	ev := map[string]any{"t": "reaction", "conv": c.ID, "id": mid, "user": sess.Username}
	var err error
	if r.Method == http.MethodPut {
		var body struct {
			IV string `json:"iv"`
			CT string `json:"ct"`
		}
		if !readJSON(w, r, &body) {
			return
		}
		if _, ok := decodeLen(body.IV, 12); !ok || !validB64(body.CT, maxReactionCT) {
			apiError(w, http.StatusBadRequest, "bad_request", "That reaction could not be saved.")
			return
		}
		err = s.st.SetReaction(r.Context(), c.ID, mid, sess.UserID, body.IV, body.CT)
		ev["iv"], ev["ct"] = body.IV, body.CT
	} else {
		err = s.st.ClearReaction(r.Context(), c.ID, mid, sess.UserID)
	}
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such message.")
		return
	}
	if err != nil {
		s.internal(w, "set reaction", err)
		return
	}
	s.hub.Send(c.PeerID, ev)
	s.hub.Send(sess.UserID, ev)
	noContent(w)
}

// handleSaved marks (PUT) or unmarks (DELETE) a message as saved by the caller; only their other devices are told.
func (s *Server) handleSaved(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	mid, ok := messageID(w, r)
	if !ok {
		return
	}
	sess := sessionOf(r)
	on := r.Method == http.MethodPut
	err := s.st.SetSaved(r.Context(), c.ID, mid, sess.UserID, on)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such message.")
		return
	}
	if err != nil {
		s.internal(w, "set saved", err)
		return
	}
	s.hub.SendExcept(sess.UserID, sess.ID, map[string]any{"t": "saved", "conv": c.ID, "id": mid, "saved": on})
	noContent(w)
}

// handleSavedList lists the messages of a conversation the caller saved.
func (s *Server) handleSavedList(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	list, err := s.st.SavedMessages(r.Context(), c.ID, sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "list saved", err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

// handleRefresh tells the browser to drop its cached copy of the app (never its storage or cookies), so the next
// load is the version on the server (PROTOCOL.md 6.1).
func (s *Server) handleRefresh(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Clear-Site-Data", `"cache"`)
	w.Header().Set("Cache-Control", "no-store")
	noContent(w)
}
