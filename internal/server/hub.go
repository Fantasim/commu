package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// client is one open websocket.
type client struct {
	userID    int64
	username  string
	sessionID int64
	out       chan []byte
	conn      *websocket.Conn
	visible   bool // the page is on screen (reported by the client); guarded by Hub.mu
}

// Hub tracks open sockets per user and delivers events to them.
type Hub struct {
	mu     sync.RWMutex
	byUser map[int64]map[*client]struct{}
}

// NewHub creates an empty hub.
func NewHub() *Hub { return &Hub{byUser: map[int64]map[*client]struct{}{}} }

func (h *Hub) add(c *client) (first bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	set := h.byUser[c.userID]
	if set == nil {
		set = map[*client]struct{}{}
		h.byUser[c.userID] = set
	}
	set[c] = struct{}{}
	return len(set) == 1
}

func (h *Hub) remove(c *client) (last bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	set := h.byUser[c.userID]
	delete(set, c)
	if len(set) == 0 {
		delete(h.byUser, c.userID)
		return true
	}
	return false
}

// Online reports whether the user has at least one open socket.
func (h *Hub) Online(userID int64) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.byUser[userID]) > 0
}

// setVisible records whether a socket's page is on screen (PROTOCOL.md 9).
func (h *Hub) setVisible(c *client, v bool) {
	h.mu.Lock()
	c.visible = v
	h.mu.Unlock()
}

// VisibleSessions returns the user's sessions that have Commu on screen right now: no push for those.
func (h *Hub) VisibleSessions(userID int64) map[int64]bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := map[int64]bool{}
	for c := range h.byUser[userID] {
		if c.visible {
			out[c.sessionID] = true
		}
	}
	return out
}

// Send delivers v to every socket of the user. Slow sockets are dropped, never waited on.
func (h *Hub) Send(userID int64, v any) { h.SendExcept(userID, -1, v) }

// SendExcept is Send but skips sockets that belong to the given session id (0 skips nobody).
func (h *Hub) SendExcept(userID, exceptSession int64, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.byUser[userID] {
		if exceptSession > 0 && c.sessionID == exceptSession {
			continue
		}
		select {
		case c.out <- data:
		default:
			go c.conn.Close(websocket.StatusPolicyViolation, "too slow")
		}
	}
}

// KickSession tells sockets of a session to go back to sign-in, then closes them.
func (h *Hub) KickSession(sessionID int64, reason string) {
	h.kick(func(c *client) bool { return c.sessionID == sessionID }, reason)
}

// KickUserExcept signs out every socket of a user but those of one session (after a password change).
func (h *Hub) KickUserExcept(userID, keepSession int64, reason string) {
	h.kick(func(c *client) bool { return c.userID == userID && c.sessionID != keepSession }, reason)
}

// KickUser does the same for every session of a user.
func (h *Hub) KickUser(userID int64, reason string) {
	h.kick(func(c *client) bool { return c.userID == userID }, reason)
}

func (h *Hub) kick(match func(*client) bool, reason string) {
	msg, _ := json.Marshal(map[string]string{"t": "bye", "reason": reason})
	h.mu.RLock()
	var hit []*client
	for _, set := range h.byUser {
		for c := range set {
			if match(c) {
				hit = append(hit, c)
			}
		}
	}
	h.mu.RUnlock()
	for _, c := range hit {
		select {
		case c.out <- msg:
		default:
		}
		go func(c *client) {
			time.Sleep(300 * time.Millisecond)
			c.conn.Close(websocket.StatusNormalClosure, reason)
		}(c)
	}
}

type inbound struct {
	T     string          `json:"t"`
	Conv  string          `json:"conv"`
	Cid   string          `json:"cid"`
	Video bool            `json:"video"`
	Env   json.RawMessage `json:"env"`
	V     *bool           `json:"v"` // "visible": the page is on screen or not
	Stop  bool            `json:"stop"`
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: []string{s.cfg.PublicHost}})
	if err != nil {
		s.log.Warn("websocket rejected", "err", err)
		return
	}
	conn.SetReadLimit(64 << 10)
	c := &client{userID: sess.UserID, username: sess.Username, sessionID: sess.ID, out: make(chan []byte, 64), conn: conn}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	first := s.hub.add(c)
	peers, _ := s.st.PeerIDs(ctx, c.userID)
	for pid, pname := range peers {
		if s.hub.Online(pid) {
			c.out <- mustJSON(map[string]any{"t": "presence", "username": pname, "online": true})
		}
		if first {
			s.hub.Send(pid, map[string]any{"t": "presence", "username": c.username, "online": true})
		}
	}
	defer func() {
		conn.CloseNow()
		if s.hub.remove(c) {
			for pid := range peers {
				s.hub.Send(pid, map[string]any{"t": "presence", "username": c.username, "online": false})
			}
		}
	}()

	go func() { // writer: events and pings
		tick := time.NewTicker(25 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case data := <-c.out:
				wctx, wcancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, data)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			case <-tick.C:
				pctx, pcancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Ping(pctx)
				pcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	count, windowStart := 0, time.Now()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if time.Since(windowStart) > 10*time.Second {
			count, windowStart = 0, time.Now()
		}
		if count++; count > 300 {
			conn.Close(websocket.StatusPolicyViolation, "slow down")
			return
		}
		var in inbound
		if json.Unmarshal(data, &in) != nil {
			continue
		}
		if in.T == "visible" && in.V != nil {
			s.hub.setVisible(c, *in.V)
			continue
		}
		if in.T == "typing" {
			s.relayTyping(ctx, c, in)
			continue
		}
		s.relayCall(ctx, c, in)
	}
}

// relayTyping passes "is typing" (or "stopped") to the other member of the conversation. Nothing is stored; the
// server learns only that someone is typing, never what (PROTOCOL.md 7).
func (s *Server) relayTyping(ctx context.Context, from *client, in inbound) {
	if in.Conv == "" || len(in.Conv) > 64 {
		return
	}
	conv, err := s.st.ConversationFor(ctx, in.Conv, from.userID)
	if err != nil {
		return
	}
	ev := map[string]any{"t": "typing", "conv": conv.ID, "from": from.username}
	if in.Stop {
		ev["stop"] = true
	}
	s.hub.Send(conv.PeerID, ev)
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

// relayCall forwards call signalling to the other member of the conversation, and to nobody else.
func (s *Server) relayCall(ctx context.Context, from *client, in inbound) {
	switch in.T {
	case "call.invite", "call.accept", "call.decline", "call.end", "call.signal":
	default:
		return
	}
	if in.Cid == "" || len(in.Cid) > 64 || len(in.Env) > 32<<10 {
		return
	}
	conv, err := s.st.ConversationFor(ctx, in.Conv, from.userID)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			s.log.Debug("call relay refused", "err", err)
		}
		return
	}
	if !s.hub.Online(conv.PeerID) {
		if in.T == "call.invite" || in.T == "call.signal" {
			ev := map[string]any{"t": "call.end", "conv": conv.ID, "cid": in.Cid, "from": conv.Peer.Username, "reason": "offline"}
			if in.T == "call.invite" && s.notify(conv.PeerID, notice{Kind: "missed", Conv: conv.ID}) {
				ev["notified"] = true // their phone was told they missed a call
			}
			s.hub.Send(from.userID, ev)
		}
		return
	}
	if in.T == "call.invite" {
		s.notify(conv.PeerID, notice{Kind: "call", Conv: conv.ID}) // rings on screen too; this reaches a phone in a pocket
	}
	ev := map[string]any{"t": in.T, "conv": conv.ID, "cid": in.Cid, "from": from.username}
	if in.T == "call.invite" {
		ev["video"] = in.Video
	}
	if in.T == "call.signal" && len(in.Env) > 0 {
		ev["env"] = in.Env
	}
	s.hub.Send(conv.PeerID, ev)
	if in.T == "call.accept" || in.T == "call.decline" || in.T == "call.end" {
		s.hub.SendExcept(from.userID, from.sessionID, ev) // other devices of the same person stop ringing
	}
}
