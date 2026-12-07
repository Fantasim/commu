package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"commu/internal/store"
)

func (s *Server) handleInvites(w http.ResponseWriter, r *http.Request) {
	list, err := s.st.ListInvites(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "list invites", err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleInviteCreate(w http.ResponseWriter, r *http.Request) {
	inv, err := s.st.CreateInvite(r.Context(), sessionOf(r).UserID)
	if errors.Is(err, store.ErrInviteLimit) {
		apiError(w, http.StatusConflict, "invite_limit", "You already have 3 open invites.")
		return
	}
	if err != nil {
		s.internal(w, "create invite", err)
		return
	}
	writeJSON(w, http.StatusCreated, inv)
}

func (s *Server) handleInviteDelete(w http.ResponseWriter, r *http.Request) {
	if err := s.st.DeleteInvite(r.Context(), sessionOf(r).UserID, r.PathValue("code")); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			apiError(w, http.StatusNotFound, "not_found", "No such invite.")
			return
		}
		s.internal(w, "delete invite", err)
		return
	}
	noContent(w)
}

func (s *Server) requestErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		apiError(w, http.StatusNotFound, "no_such_user", "Nobody has that exact name.")
	case errors.Is(err, store.ErrSelf):
		apiError(w, http.StatusBadRequest, "self", "That is you.")
	case errors.Is(err, store.ErrConnected):
		apiError(w, http.StatusConflict, "already_connected", "You already have a conversation with them.")
	case errors.Is(err, store.ErrRequested):
		apiError(w, http.StatusConflict, "already_requested", "A request between you two is already waiting.")
	case errors.Is(err, store.ErrBadLink):
		apiError(w, http.StatusNotFound, "bad_link", "That link is not valid or has expired.")
	default:
		s.internal(w, "request", err)
	}
}

func (s *Server) handleRequestCreate(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	if s.askLim.Blocked("ask:" + strconv.FormatInt(sess.UserID, 10)) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many requests. Please try again later.")
		return
	}
	var body struct {
		Username string `json:"username"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	s.askLim.Fail("ask:" + strconv.FormatInt(sess.UserID, 10))
	name := strings.ToLower(strings.TrimSpace(body.Username))
	if !usernameRe.MatchString(name) {
		apiError(w, http.StatusNotFound, "no_such_user", "Nobody has that exact name.")
		return
	}
	id, toID, err := s.st.CreateRequest(r.Context(), sess.UserID, name)
	if err != nil {
		s.requestErr(w, err)
		return
	}
	s.hub.Send(toID, map[string]any{"t": "request", "id": id, "username": sess.Username})
	s.notify(toID, notice{Kind: "request"})
	writeJSON(w, http.StatusCreated, map[string]any{"id": id})
}

func (s *Server) handleLinkCreate(w http.ResponseWriter, r *http.Request) {
	token, exp, err := s.st.CreateLink(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "create link", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "expires_at": exp})
}

func (s *Server) handleLinkRedeem(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	var body struct {
		Token string `json:"token"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	id, ownerID, _, err := s.st.RedeemLink(r.Context(), strings.TrimSpace(body.Token), sess.UserID)
	if err != nil {
		s.requestErr(w, err)
		return
	}
	s.hub.Send(ownerID, map[string]any{"t": "request", "id": id, "username": sess.Username})
	s.notify(ownerID, notice{Kind: "request"})
	writeJSON(w, http.StatusCreated, map[string]any{"id": id})
}

func (s *Server) handleRequests(w http.ResponseWriter, r *http.Request) {
	in, out, err := s.st.ListRequests(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "list requests", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"incoming": in, "outgoing": out})
}

func pathID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id, err == nil && id > 0
}

func (s *Server) handleRequestAccept(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	id, ok := pathID(r)
	if !ok {
		apiError(w, http.StatusNotFound, "not_found", "No such request.")
		return
	}
	convID, fromID, err := s.st.AcceptRequest(r.Context(), id, sess.UserID)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such request.")
		return
	}
	if err != nil {
		s.internal(w, "accept request", err)
		return
	}
	mine, err := s.st.ConversationFor(r.Context(), convID, sess.UserID)
	if err != nil {
		s.internal(w, "read new conversation", err)
		return
	}
	if theirs, err := s.st.ConversationFor(r.Context(), convID, fromID); err == nil {
		s.hub.Send(fromID, map[string]any{"t": "request.accepted", "id": id, "conversation": theirs})
	}
	writeJSON(w, http.StatusOK, mine)
}

func (s *Server) handleRequestDecline(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		apiError(w, http.StatusNotFound, "not_found", "No such request.")
		return
	}
	if err := s.st.DeclineRequest(r.Context(), id, sessionOf(r).UserID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			apiError(w, http.StatusNotFound, "not_found", "No such request.")
			return
		}
		s.internal(w, "decline request", err)
		return
	}
	noContent(w)
}

func (s *Server) handleRequestCancel(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		apiError(w, http.StatusNotFound, "not_found", "No such request.")
		return
	}
	if err := s.st.CancelRequest(r.Context(), id, sessionOf(r).UserID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			apiError(w, http.StatusNotFound, "not_found", "No such request.")
			return
		}
		s.internal(w, "cancel request", err)
		return
	}
	noContent(w)
}

// handleInviteAccept: a member opens someone's invite link. The chat starts at once (or the existing one opens) and
// the link is used up (PROTOCOL.md 6.2).
func (s *Server) handleInviteAccept(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	convID, inviterID, existed, err := s.st.AcceptInvite(r.Context(), r.PathValue("code"), sess.UserID)
	switch {
	case errors.Is(err, store.ErrBadInvite):
		apiError(w, http.StatusBadRequest, "bad_invite", "This invitation does not work any more. Ask for a new link.")
		return
	case errors.Is(err, store.ErrSelf):
		apiError(w, http.StatusBadRequest, "own_invite", "This is your own invitation link. Send it to the person you want to chat with.")
		return
	case err != nil:
		s.internal(w, "accept invite", err)
		return
	}
	mine, err := s.st.ConversationFor(r.Context(), convID, sess.UserID)
	if err != nil {
		s.internal(w, "read conversation", err)
		return
	}
	if !existed {
		if theirs, err := s.st.ConversationFor(r.Context(), convID, inviterID); err == nil {
			s.hub.Send(inviterID, map[string]any{"t": "conversation.new", "conversation": theirs, "by": sess.Username})
			s.notify(inviterID, notice{Kind: "chat", Conv: convID})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": mine, "existed": existed})
}
