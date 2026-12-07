package server

import (
	"context"
	"errors"
	"net/http"

	"commu/internal/store"
)

// Profile pictures (PROTOCOL.md 4.3): encrypted in the browser, keys wrapped per conversation; the server stores
// ciphertext and decides only who may fetch it.

// convView is a conversation as one member sees it, with the peer's picture when it is wrapped for them.
func (s *Server) convView(ctx context.Context, convID string, userID int64) (*store.Conversation, error) {
	c, err := s.st.ConversationFor(ctx, convID, userID)
	if err != nil {
		return nil, err
	}
	one := []store.Conversation{*c}
	if err := s.st.FillAvatars(ctx, one, userID); err != nil {
		return nil, err
	}
	return &one[0], nil
}

func (s *Server) handleAvatarSet(w http.ResponseWriter, r *http.Request) {
	self := r.Header.Get("X-Commu-Avatar-Self")
	if r.Header.Get("Content-Type") != "application/octet-stream" || self == "" || len(self) > 200 {
		apiError(w, http.StatusBadRequest, "bad_request", "That picture could not be saved.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxAvatar)
	id, err := s.st.SetAvatar(r.Context(), sessionOf(r).UserID, r.Body, self)
	var mbe *http.MaxBytesError
	switch {
	case err == nil:
		writeJSON(w, http.StatusCreated, map[string]string{"id": id})
	case errors.As(err, &mbe), errors.Is(err, store.ErrTooLarge):
		apiError(w, http.StatusRequestEntityTooLarge, "too_large", "That picture is too big.")
	case errors.Is(err, store.ErrBadAttachment):
		apiError(w, http.StatusBadRequest, "bad_request", "That picture could not be saved.")
	default:
		s.internal(w, "set avatar", err)
	}
}

func (s *Server) handleAvatarClear(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	if err := s.st.ClearAvatar(r.Context(), sess.UserID); err != nil {
		s.internal(w, "clear avatar", err)
		return
	}
	if ids, err := s.st.ConversationIDs(r.Context(), sess.UserID); err == nil {
		for _, id := range ids {
			if c, err := s.st.ConversationFor(r.Context(), id, sess.UserID); err == nil {
				s.hub.Send(c.PeerID, map[string]any{"t": "avatar", "conv": c.ID, "avatar": nil})
			}
		}
	}
	noContent(w)
}

func (s *Server) handleAvatarWrap(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	var body struct {
		AvatarID string `json:"avatar_id"`
		Wrap     string `json:"wrap"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if !store.ValidAttachmentID(body.AvatarID) || body.Wrap == "" || len(body.Wrap) > 200 {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	err := s.st.SaveAvatarWrap(r.Context(), c.ID, sessionOf(r).UserID, body.AvatarID, body.Wrap)
	if errors.Is(err, store.ErrBadAttachment) {
		apiError(w, http.StatusConflict, "stale_avatar", "That picture was replaced.")
		return
	}
	if err != nil {
		s.internal(w, "save avatar wrap", err)
		return
	}
	s.hub.Send(c.PeerID, map[string]any{"t": "avatar", "conv": c.ID, "avatar": store.AvatarRef{ID: body.AvatarID, Wrap: body.Wrap}})
	noContent(w)
}

func (s *Server) handleAvatarGet(w http.ResponseWriter, r *http.Request) {
	f, err := s.st.OpenAvatar(r.Context(), r.PathValue("id"), sessionOf(r).UserID)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such picture.")
		return
	}
	if err != nil {
		s.internal(w, "open avatar", err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		s.internal(w, "stat avatar", err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(w, r, "", info.ModTime(), f)
}
