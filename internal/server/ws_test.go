package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func (p *person) dial(t *testing.T) *websocket.Conn {
	t.Helper()
	u, _ := url.Parse(p.e.ts.URL)
	var cookies []string
	for _, c := range p.http.Jar.Cookies(u) {
		cookies = append(cookies, c.Name+"="+c.Value)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(p.e.ts.URL, "http")+"/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{strings.Join(cookies, "; ")}},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func readUntil(t *testing.T, c *websocket.Conn, typ string) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for %q: %v", typ, err)
		}
		var m map[string]any
		_ = json.Unmarshal(data, &m)
		if m["t"] == typ {
			return m
		}
	}
}

func send(t *testing.T, c *websocket.Conn, v any) {
	t.Helper()
	b, _ := json.Marshal(v)
	if err := c.Write(context.Background(), websocket.MessageText, b); err != nil {
		t.Fatal(err)
	}
}

func TestWebsocketNeedsSession(t *testing.T) {
	e := newEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(e.ts.URL, "http")+"/ws", nil)
	if err == nil || resp == nil || resp.StatusCode != 401 {
		t.Fatalf("expected 401, got %v %v", resp, err)
	}
}

func TestLiveMessageClearAndCallRelay(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	cc := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)

	wa, wb, wc := a.dial(t), b.dial(t), cc.dial(t)
	readUntil(t, wa, "presence") // bobby is online

	a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(30)})
	m := readUntil(t, wb, "msg")
	if m["conv"] != conv {
		t.Fatalf("wrong conv in live message: %v", m)
	}

	// Call: invite, signal and end reach only the other member.
	send(t, wa, map[string]any{"t": "call.invite", "conv": conv, "cid": "c1", "video": true})
	inv := readUntil(t, wb, "call.invite")
	if inv["from"] != "alice" || inv["video"] != true {
		t.Fatalf("bad invite: %v", inv)
	}
	send(t, wa, map[string]any{"t": "call.signal", "conv": conv, "cid": "c1", "env": map[string]string{"iv": "x", "ct": "y"}})
	sig := readUntil(t, wb, "call.signal")
	if sig["env"] == nil {
		t.Fatalf("env lost: %v", sig)
	}

	// Carol is not a member: her attempts go nowhere and she hears nothing.
	send(t, wc, map[string]any{"t": "call.invite", "conv": conv, "cid": "evil"})
	send(t, wa, map[string]any{"t": "call.end", "conv": conv, "cid": "c1"})
	end := readUntil(t, wb, "call.end")
	if end["cid"] != "c1" {
		t.Fatalf("carol's invite leaked to bobby: %v", end)
	}

	// Clear is delivered to both people.
	b.do("POST", "/api/conversations/"+conv+"/clear", nil)
	ca := readUntil(t, wa, "clear")
	if ca["by"] != "bobby" {
		t.Fatalf("bad clear event: %v", ca)
	}
	readUntil(t, wb, "clear")

	// An offline peer makes the caller hear call.end.
	wb.CloseNow()
	time.Sleep(200 * time.Millisecond)
	send(t, wa, map[string]any{"t": "call.invite", "conv": conv, "cid": "c2"})
	off := readUntil(t, wa, "call.end")
	if off["reason"] != "offline" {
		t.Fatalf("expected offline reason: %v", off)
	}
}

func TestRevokedSessionIsKicked(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	// A second session for the same person.
	u, _ := e.st.UserByID(context.Background(), a.id)
	_ = u
	tok, err := e.st.CreateSession(context.Background(), a.id, "Test")
	if err != nil {
		t.Fatal(err)
	}
	sess, _ := e.st.SessionByToken(context.Background(), tok)
	sessions, _ := e.st.ListSessions(context.Background(), a.id, 0)
	if len(sessions) != 2 {
		t.Fatalf("want 2 sessions, got %d", len(sessions))
	}
	if code, _ := a.do("DELETE", "/api/sessions/"+itoa(sess.ID), nil); code != 204 {
		t.Fatalf("revoke: %d", code)
	}
	if _, err := e.st.SessionByToken(context.Background(), tok); err == nil {
		t.Fatalf("revoked session must stop working")
	}
	cur, _ := e.st.ListSessions(context.Background(), a.id, 0)
	if len(cur) != 1 {
		t.Fatalf("want 1 session left, got %d", len(cur))
	}
	if code, _ := a.do("DELETE", "/api/sessions/"+itoa(cur[0].ID), nil); code != 404 {
		t.Fatalf("cannot revoke the current session through this route, got %d", code)
	}
}

func TestTypingIsRelayedToThePeerOnly(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	c := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)
	wa, wb, wc := a.dial(t), b.dial(t), c.dial(t)
	// A socket joins the hub just after its handshake: once alice sees bobby online, both are registered.
	if ev := readUntil(t, wa, "presence"); ev["username"] != "bobby" {
		t.Fatalf("presence: %v", ev)
	}
	send(t, wa, map[string]any{"t": "typing", "conv": conv})
	ev := readUntil(t, wb, "typing")
	if ev["from"] != "alice" || ev["conv"] != conv || ev["stop"] != nil {
		t.Fatalf("typing: %v", ev)
	}
	send(t, wa, map[string]any{"t": "typing", "conv": conv, "stop": true})
	if ev := readUntil(t, wb, "typing"); ev["stop"] != true {
		t.Fatalf("stop: %v", ev)
	}
	// carol is not in that conversation: her typing goes nowhere, and she hears nothing.
	send(t, wc, map[string]any{"t": "typing", "conv": conv})
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	for {
		_, data, err := wc.Read(ctx)
		if err != nil {
			break // nothing for carol
		}
		if strings.Contains(string(data), `"typing"`) {
			t.Fatalf("carol must not get typing events: %s", data)
		}
	}
}
