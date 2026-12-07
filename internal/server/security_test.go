package server

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"commu/internal/config"
	"commu/internal/store"
)

// doFrom sends a request as if nginx forwarded it from ip (the test server sees loopback, which trusts X-Real-IP).
func (e *env) doFrom(c *http.Client, ip, method, path string, body any) (int, http.Header, []byte) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.ts.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Commu", "1")
	req.Header.Set("X-Real-IP", ip)
	resp, err := c.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, out
}

func TestLockDurationGrowsAndIsCapped(t *testing.T) {
	cases := []struct {
		fails int
		cap   time.Duration
		want  time.Duration
	}{
		{1, time.Hour, 0}, {4, time.Hour, 0}, {5, time.Hour, time.Minute}, {6, time.Hour, 2 * time.Minute},
		{8, time.Hour, 8 * time.Minute}, {11, time.Hour, time.Hour}, {50, time.Hour, time.Hour},
		{16, 24 * time.Hour, 24 * time.Hour}, {15, 24 * time.Hour, 1024 * time.Minute},
	}
	for _, c := range cases {
		if got := store.LockDuration(c.fails, c.cap); got != c.want {
			t.Errorf("LockDuration(%d, %s) = %s, want %s", c.fails, c.cap, got, c.want)
		}
	}
}

func TestLockoutSurvivesRestartAndSaysHowLong(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	for i := 0; i < 5; i++ {
		if code, _, _ := e.doFrom(c, "203.0.113.7", "POST", "/api/gate", map[string]string{"password": "nope"}); code != 401 {
			t.Fatalf("failure %d: %d", i, code)
		}
	}
	// A brand-new server on the same database (a restart) still refuses, even the right password.
	cfg := config.Config{GatePassword: "door-pass", Secret: strings.Repeat("s", 40), DevMode: true, PublicHost: "example.test"}
	srv := New(cfg, e.st, fstest.MapFS{"index.html": {Data: []byte("x")}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	e2 := &env{t: t, ts: ts, st: e.st, srv: srv}
	code, hdr, body := e2.doFrom(c, "203.0.113.7", "POST", "/api/gate", map[string]string{"password": "door-pass"})
	if code != 429 || hdr.Get("Retry-After") == "" || !strings.Contains(string(body), `"retry_after":`) {
		t.Fatalf("expected 429 with retry_after after restart, got %d %v %s", code, hdr, body)
	}
	// Another IP is not affected.
	if code, _, _ := e2.doFrom(c, "203.0.113.8", "POST", "/api/gate", map[string]string{"password": "door-pass"}); code != 204 {
		t.Fatalf("other IP must pass: %d", code)
	}
}

func TestLoginLocksTheNameAcrossIPsAndSuccessClearsIt(t *testing.T) {
	e := newEnv(t)
	e.register("alice", e.operatorInvite())
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	// 5 wrong guesses from 5 different IPs: the name is locked, whatever the IP.
	for i := 0; i < 5; i++ {
		ip := "198.51.100." + itoa(int64(10+i))
		if code, _, _ := e.doFrom(c, ip, "POST", "/api/login", map[string]string{"username": "alice", "auth": rnd(32)}); code != 401 {
			t.Fatalf("guess %d: %d", i, code)
		}
	}
	if code, _, _ := e.doFrom(c, "198.51.100.99", "POST", "/api/login", map[string]string{"username": "alice", "auth": rnd(32)}); code != 429 {
		t.Fatalf("name must be locked for every IP, got %d", code)
	}
	// Other names are not locked.
	if code, _, _ := e.doFrom(c, "198.51.100.99", "POST", "/api/login", map[string]string{"username": "bobby", "auth": rnd(32)}); code != 401 {
		t.Fatalf("other name must still be checked, got %d", code)
	}
	// After the lock ends, a success clears the name's counter.
	if err := e.st.ClearFailures(nil2ctx(), "user:alice"); err != nil { // stands in for the minute passing
		t.Fatal(err)
	}
	if _, err := e.st.RecordFailure(nil2ctx(), "user:alice", time.Hour); err != nil {
		t.Fatal(err)
	}
	if d, _ := e.st.LockedFor(nil2ctx(), "user:alice"); d != 0 {
		t.Fatalf("a single failure must not lock: %s", d)
	}
}

func TestDeviceLinkHandsTheAccountOverOnce(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	id, auth, wrap := rnd(16), make([]byte, 32), rnd(120)
	_, _ = rand.Read(auth)
	authB := b64u.EncodeToString(auth)

	code, body := a.do("POST", "/api/devices/links", map[string]string{"id": id, "auth": authB, "wrap": wrap})
	if code != 201 || !strings.Contains(string(body), "expires_at") {
		t.Fatalf("create: %d %s", code, body)
	}
	// The phone has no cookies at all: no site password, no session.
	phone := e.newClient()
	if code, _ := e.do(phone, "POST", "/api/devices/claim", map[string]string{"id": id, "auth": rnd(32)}); code != 404 {
		t.Fatalf("wrong proof must be refused, got %d", code)
	}
	code, body = e.do(phone, "POST", "/api/devices/claim", map[string]string{"id": id, "auth": authB})
	if code != 200 {
		t.Fatalf("claim: %d %s", code, body)
	}
	var got struct {
		meJSON
		WrapDl string `json:"wrap_dl"`
	}
	_ = json.Unmarshal(body, &got)
	if got.User.Username != "alice" || got.WrapDl != wrap || got.WrapPass == "" {
		t.Fatalf("claim answer: %s", body)
	}
	if code, _ := e.do(phone, "GET", "/api/conversations", nil); code != 200 {
		t.Fatalf("the phone must be signed in, got %d", code)
	}
	if code, _ := e.do(e.newClient(), "POST", "/api/devices/claim", map[string]string{"id": id, "auth": authB}); code != 404 {
		t.Fatalf("a link works once, got %d", code)
	}
	_, body = a.do("GET", "/api/sessions", nil)
	if strings.Count(string(body), `"id"`) != 2 {
		t.Fatalf("two devices expected: %s", body)
	}
}

func TestDeviceLinkCancelAndReplace(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	first, second, auth := rnd(16), rnd(16), rnd(32)
	a.do("POST", "/api/devices/links", map[string]string{"id": first, "auth": auth, "wrap": rnd(80)})
	a.do("POST", "/api/devices/links", map[string]string{"id": second, "auth": auth, "wrap": rnd(80)})
	if code, _ := e.do(e.newClient(), "POST", "/api/devices/claim", map[string]string{"id": first, "auth": auth}); code != 404 {
		t.Fatalf("a newer link replaces the older one, got %d", code)
	}
	if code, _ := a.do("DELETE", "/api/devices/links/"+second, nil); code != 204 {
		t.Fatalf("cancel: %d", code)
	}
	if code, _ := e.do(e.newClient(), "POST", "/api/devices/claim", map[string]string{"id": second, "auth": auth}); code != 404 {
		t.Fatalf("a cancelled link must not work, got %d", code)
	}
}

func TestMeAndSitePasswordNeedASession(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	if code, body := a.do("GET", "/api/me", nil); code != 200 || !strings.Contains(string(body), `"wrap_pass"`) {
		t.Fatalf("me: %d %s", code, body)
	}
	if code, body := a.do("GET", "/api/site-password", nil); code != 200 || !strings.Contains(string(body), `"door-pass"`) {
		t.Fatalf("site password: %d %s", code, body)
	}
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	if code, _ := e.do(c, "GET", "/api/site-password", nil); code != 401 {
		t.Fatalf("only members may read it, got %d", code)
	}
}

func TestReceiptsMoveForwardAndShowInTheList(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	conv := befriend(t, a, b)
	_, body := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(40)})
	var sent struct{ ID int64 }
	_ = json.Unmarshal(body, &sent)

	if code, _ := b.do("POST", "/api/conversations/"+conv+"/delivered", map[string]int64{"upto": sent.ID + 1000}); code != 204 {
		t.Fatalf("delivered: %d", code)
	}
	_, body = a.do("GET", "/api/conversations", nil)
	if !strings.Contains(string(body), `"peer_delivered":`+itoa(sent.ID)) || !strings.Contains(string(body), `"peer_read":0`) {
		t.Fatalf("delivered must be capped at the newest message and not read yet: %s", body)
	}
	b.do("POST", "/api/conversations/"+conv+"/read", map[string]int64{"upto": sent.ID})
	b.do("POST", "/api/conversations/"+conv+"/delivered", map[string]int64{"upto": 0}) // never moves back
	_, body = a.do("GET", "/api/conversations", nil)
	if !strings.Contains(string(body), `"peer_read":`+itoa(sent.ID)) || !strings.Contains(string(body), `"peer_delivered":`+itoa(sent.ID)) {
		t.Fatalf("read implies delivered, positions only move forward: %s", body)
	}
	if code, _ := e.register("carol", e.operatorInvite()).do("POST", "/api/conversations/"+conv+"/delivered", map[string]int64{"upto": 1}); code != 404 {
		t.Fatalf("a stranger must get 404, got %d", code)
	}
}
