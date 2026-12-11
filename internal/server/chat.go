package server

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"commu/internal/store"
	"github.com/pion/turn/v4"
)

const (
	maxCiphertext = 48 << 10 // 48 KiB of base64, ~36 KiB of padded plaintext (long code snippets)
	maxMessageAtt = 30       // attachment ids one message may link (10 items, each with a thumbnail, plus a preview picture)
)

// member loads the conversation if the caller belongs to it; strangers get a plain 404.
func (s *Server) member(w http.ResponseWriter, r *http.Request) (*store.Conversation, bool) {
	c, err := s.st.ConversationFor(r.Context(), r.PathValue("id"), sessionOf(r).UserID)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such conversation.")
		return nil, false
	}
	if err != nil {
		s.internal(w, "load conversation", err)
		return nil, false
	}
	return c, true
}

func (s *Server) handleConversations(w http.ResponseWriter, r *http.Request) {
	list, err := s.st.Conversations(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "list conversations", err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleMessages(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	msgs, err := s.st.Messages(r.Context(), c.ID, sessionOf(r).UserID, before, limit)
	if err != nil {
		s.internal(w, "list messages", err)
		return
	}
	writeJSON(w, http.StatusOK, msgs)
}

func (s *Server) handleSend(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	sess := sessionOf(r)
	var body struct {
		IV  string   `json:"iv"`
		CT  string   `json:"ct"`
		Att []string `json:"att"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if _, ok := decodeLen(body.IV, 12); !ok || !validB64(body.CT, maxCiphertext) || len(body.Att) > maxMessageAtt {
		apiError(w, http.StatusBadRequest, "bad_request", "That message could not be sent.")
		return
	}
	for _, id := range body.Att {
		if !store.ValidAttachmentID(id) {
			apiError(w, http.StatusBadRequest, "bad_attachment", "A photo or video of that message is missing. Please send it again.")
			return
		}
	}
	m, err := s.st.AddMessage(r.Context(), c.ID, sess.UserID, sess.Username, body.IV, body.CT, body.Att)
	if errors.Is(err, store.ErrBadAttachment) {
		apiError(w, http.StatusBadRequest, "bad_attachment", "A photo or video of that message is missing. Please send it again.")
		return
	}
	if err != nil {
		s.internal(w, "add message", err)
		return
	}
	ev := map[string]any{"t": "msg", "conv": c.ID, "message": m}
	s.hub.Send(c.PeerID, ev)
	s.notify(c.PeerID, notice{Kind: "msg", Conv: c.ID})
	s.hub.SendExcept(sess.UserID, 0, ev) // the sender's own sockets too (other tabs and devices); clients dedupe by message id
	writeJSON(w, http.StatusCreated, map[string]any{"id": m.ID, "at": m.At})
}

func (s *Server) handleRead(w http.ResponseWriter, r *http.Request)      { s.receipt(w, r, true) }
func (s *Server) handleDelivered(w http.ResponseWriter, r *http.Request) { s.receipt(w, r, false) }

// receipt records how far the caller has received (or read) the conversation and tells the peer, for the ticks.
func (s *Server) receipt(w http.ResponseWriter, r *http.Request, read bool) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	var body struct {
		Upto int64 `json:"upto"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	mark := s.st.MarkDelivered
	if read {
		mark = s.st.MarkRead
	}
	rc, err := mark(r.Context(), c.ID, sessionOf(r).UserID, body.Upto)
	if err != nil {
		s.internal(w, "mark receipt", err)
		return
	}
	s.hub.Send(c.PeerID, map[string]any{"t": "receipt", "conv": c.ID, "delivered": rc.Delivered, "read": rc.Read})
	noContent(w)
}

func (s *Server) clearConversation(r *http.Request, c *store.Conversation) error {
	sess := sessionOf(r)
	marker, err := s.st.Clear(r.Context(), c.ID, sess.UserID, sess.Username)
	if err != nil {
		return err
	}
	ev := map[string]any{"t": "clear", "conv": c.ID, "by": sess.Username, "message": marker}
	s.hub.Send(c.PeerID, ev)
	s.hub.Send(sess.UserID, ev)
	return nil
}

func (s *Server) handleClear(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	if err := s.clearConversation(r, c); err != nil {
		s.internal(w, "clear conversation", err)
		return
	}
	noContent(w)
}

func (s *Server) handleClearAll(w http.ResponseWriter, r *http.Request) {
	ids, err := s.st.ConversationIDs(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "list conversations", err)
		return
	}
	for _, id := range ids {
		c, err := s.st.ConversationFor(r.Context(), id, sessionOf(r).UserID)
		if err != nil {
			s.internal(w, "load conversation", err)
			return
		}
		if err := s.clearConversation(r, c); err != nil {
			s.internal(w, "clear conversation", err)
			return
		}
	}
	noContent(w)
}

func (s *Server) handleSessions(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	list, err := s.st.ListSessions(r.Context(), sess.UserID, sess.ID)
	if err != nil {
		s.internal(w, "list sessions", err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	id, ok := pathID(r)
	if !ok || id == sess.ID {
		apiError(w, http.StatusNotFound, "not_found", "No such device.")
		return
	}
	if err := s.st.DeleteSession(r.Context(), sess.UserID, id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			apiError(w, http.StatusNotFound, "not_found", "No such device.")
			return
		}
		s.internal(w, "delete session", err)
		return
	}
	s.hub.KickSession(id, "session_ended")
	noContent(w)
}

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	st, err := s.st.Stats(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "stats", err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// handleICE hands out STUN/TURN servers with time-limited credentials (TURN REST scheme).
func (s *Server) handleICE(w http.ResponseWriter, r *http.Request) {
	const ttl = 6 * time.Hour
	type ice struct {
		URLs       []string `json:"urls"`
		Username   string   `json:"username,omitempty"`
		Credential string   `json:"credential,omitempty"`
	}
	out := struct {
		ICEServers []ice `json:"iceServers"`
		TTL        int   `json:"ttl"`
	}{ICEServers: []ice{}, TTL: int(ttl.Seconds())}
	if s.cfg.TurnEnable {
		user, pass, err := turn.GenerateLongTermTURNRESTCredentials(s.cfg.TurnSecret, "u"+strconv.FormatInt(sessionOf(r).UserID, 10), ttl)
		if err != nil {
			s.internal(w, "turn credentials", err)
			return
		}
		host := s.cfg.TurnPublicIP + ":" + strconv.Itoa(s.cfg.TurnPort)
		out.ICEServers = append(out.ICEServers, ice{
			URLs:     []string{"stun:" + host, "turn:" + host + "?transport=udp"},
			Username: user, Credential: pass,
		})
	}
	writeJSON(w, http.StatusOK, out)
}

// handleEdit replaces the ciphertext of the caller's own recent message (PROTOCOL.md 4); both members see it live.
func (s *Server) handleEdit(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	mid, err := strconv.ParseInt(r.PathValue("mid"), 10, 64)
	if err != nil || mid <= 0 {
		apiError(w, http.StatusNotFound, "not_found", "No such message.")
		return
	}
	var body struct {
		IV string `json:"iv"`
		CT string `json:"ct"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if _, ok := decodeLen(body.IV, 12); !ok || !validB64(body.CT, maxCiphertext) {
		apiError(w, http.StatusBadRequest, "bad_request", "That message could not be saved.")
		return
	}
	sess := sessionOf(r)
	m, err := s.st.EditMessage(r.Context(), c.ID, mid, sess.UserID, body.IV, body.CT)
	if errors.Is(err, store.ErrNotEditable) {
		apiError(w, http.StatusForbidden, "not_editable", "That message cannot be edited any more.")
		return
	}
	if err != nil {
		s.internal(w, "edit message", err)
		return
	}
	ev := map[string]any{"t": "edit", "conv": c.ID, "message": m}
	s.hub.Send(c.PeerID, ev)
	s.hub.Send(sess.UserID, ev)
	writeJSON(w, http.StatusOK, m)
}
