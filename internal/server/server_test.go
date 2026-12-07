package server

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"commu/internal/config"
	"commu/internal/store"
)

type env struct {
	t   *testing.T
	ts  *httptest.Server
	st  *store.Store
	srv *Server
}

func newEnv(t *testing.T) *env {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	cfg := config.Config{GatePassword: "door-pass", Secret: strings.Repeat("s", 40), DevMode: true, PublicHost: "example.test"}
	srv := New(cfg, st, fstest.MapFS{"index.html": {Data: []byte("<html>shell</html>")}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &env{t: t, ts: ts, st: st, srv: srv}
}

type person struct {
	e    *env
	http *http.Client
	name string
	id   int64
}

func (e *env) newClient() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (e *env) do(c *http.Client, method, path string, body any) (int, []byte) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.ts.URL+path, rd)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet {
		req.Header.Set("X-Commu", "1")
	}
	resp, err := c.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

func rnd(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b64u.EncodeToString(b)
}

func (e *env) register(name, invite string) *person {
	e.t.Helper()
	c := e.newClient()
	if code, _ := e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"}); code != 204 {
		e.t.Fatalf("gate: %d", code)
	}
	pub := make([]byte, 65)
	pub[0] = 4
	_, _ = rand.Read(pub[1:])
	code, body := e.do(c, "POST", "/api/register", map[string]any{
		"invite": invite, "username": name, "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(100), "rk_auth": rnd(32), "wrap_rk": rnd(100),
	})
	if code != 201 {
		e.t.Fatalf("register %s: %d %s", name, code, body)
	}
	var m meJSON
	_ = json.Unmarshal(body, &m)
	return &person{e: e, http: c, name: name, id: m.User.ID}
}

func (e *env) operatorInvite() string {
	inv, err := e.st.CreateInvite(nil2ctx(), 0)
	if err != nil {
		e.t.Fatal(err)
	}
	return inv.Code
}

func (p *person) do(method, path string, body any) (int, []byte) {
	return p.e.do(p.http, method, path, body)
}

func befriend(t *testing.T, a, b *person) string {
	t.Helper()
	code, body := a.do("POST", "/api/requests", map[string]string{"username": b.name})
	if code != 201 {
		t.Fatalf("request: %d %s", code, body)
	}
	var rq struct{ ID int64 }
	_ = json.Unmarshal(body, &rq)
	code, body = b.do("POST", "/api/requests/"+itoa(rq.ID)+"/accept", nil)
	if code != 200 {
		t.Fatalf("accept: %d %s", code, body)
	}
	var c store.Conversation
	_ = json.Unmarshal(body, &c)
	return c.ID
}

func TestGateIsRequired(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	if code, _ := e.do(c, "GET", "/api/conversations", nil); code != 401 {
		t.Fatalf("expected 401 without gate, got %d", code)
	}
	if code, _ := e.do(c, "POST", "/api/gate", map[string]string{"password": "wrong"}); code != 401 {
		t.Fatalf("wrong password should be 401, got %d", code)
	}
	if code, _ := e.do(c, "GET", "/healthz", nil); code != 200 {
		t.Fatalf("healthz must stay open, got %d", code)
	}
}

func TestGateLockout(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	for i := 0; i < 5; i++ {
		e.do(c, "POST", "/api/gate", map[string]string{"password": "nope"})
	}
	if code, _ := e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"}); code != 429 {
		t.Fatalf("expected lockout (429) after 5 failures, got %d", code)
	}
}

func TestCSRFHeaderRequired(t *testing.T) {
	e := newEnv(t)
	req, _ := http.NewRequest("POST", e.ts.URL+"/api/gate", strings.NewReader(`{"password":"door-pass"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 without X-Commu, got %d", resp.StatusCode)
	}
}

func TestInviteIsSingleUse(t *testing.T) {
	e := newEnv(t)
	inv := e.operatorInvite()
	e.register("alice", inv)
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	pub := make([]byte, 65)
	pub[0] = 4
	code, _ := e.do(c, "POST", "/api/register", map[string]any{
		"invite": inv, "username": "bobby", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10), "rk_auth": rnd(32), "wrap_rk": rnd(10),
	})
	if code != 400 {
		t.Fatalf("reused invite must be refused, got %d", code)
	}
}

func TestMemberInviteLimitAndRecordedInviter(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	for i := 0; i < 3; i++ {
		if code, _ := a.do("POST", "/api/invites", nil); code != 201 {
			t.Fatalf("invite %d: %d", i, code)
		}
	}
	if code, _ := a.do("POST", "/api/invites", nil); code != 409 {
		t.Fatalf("4th invite must be refused, got %d", code)
	}
	_, body := a.do("GET", "/api/invites", nil)
	var list []store.Invite
	_ = json.Unmarshal(body, &list)
	b := e.register("bobby", list[0].Code)
	u, err := e.st.UserByID(nil2ctx(), b.id)
	if err != nil || !u.InvitedBy.Valid || u.InvitedBy.Int64 != a.id {
		t.Fatalf("inviter not recorded: %+v %v", u, err)
	}
}

func TestLoginProofAndNoEnumeration(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	code1, b1 := e.do(c, "POST", "/api/login", map[string]string{"username": "ghost", "auth": rnd(32)})
	e.register("alice", e.operatorInvite())
	code2, b2 := e.do(c, "POST", "/api/login", map[string]string{"username": "alice", "auth": rnd(32)})
	if code1 != 401 || code2 != 401 || string(b1) != string(b2) {
		t.Fatalf("unknown user and wrong proof must look the same: %d %s / %d %s", code1, b1, code2, b2)
	}
	_, k1 := e.do(c, "GET", "/api/kdf?username=ghost", nil)
	_, k2 := e.do(c, "GET", "/api/kdf?username=ghost", nil)
	if string(k1) != string(k2) {
		t.Fatalf("fake salt must be stable")
	}
}

func TestRequestAcceptMessageClear(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	cc := e.register("carol", e.operatorInvite())

	if code, _ := a.do("POST", "/api/requests", map[string]string{"username": "nobody"}); code != 404 {
		t.Fatalf("unknown username: %d", code)
	}
	if code, _ := a.do("POST", "/api/requests", map[string]string{"username": "alice"}); code != 400 {
		t.Fatalf("self request: %d", code)
	}
	conv := befriend(t, a, b)

	// Nothing exists before acceptance for carol; she cannot see or use the conversation.
	if code, _ := cc.do("GET", "/api/conversations/"+conv+"/messages", nil); code != 404 {
		t.Fatalf("stranger must get 404, got %d", code)
	}
	if code, _ := cc.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(40)}); code != 404 {
		t.Fatalf("stranger send must get 404, got %d", code)
	}
	if code, _ := cc.do("POST", "/api/conversations/"+conv+"/clear", nil); code != 404 {
		t.Fatalf("stranger clear must get 404, got %d", code)
	}

	if code, _ := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(5), "ct": rnd(40)}); code != 400 {
		t.Fatalf("bad iv length must be refused, got %d", code)
	}
	for i := 0; i < 3; i++ {
		if code, _ := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(40)}); code != 201 {
			t.Fatalf("send: %d", code)
		}
	}
	_, body := b.do("GET", "/api/conversations", nil)
	var list []store.Conversation
	_ = json.Unmarshal(body, &list)
	if len(list) != 1 || list[0].Unread != 3 || list[0].Peer.Username != "alice" {
		t.Fatalf("bobby should see 3 unread from alice: %s", body)
	}
	b.do("POST", "/api/conversations/"+conv+"/read", map[string]int64{"upto": list[0].Last.ID})
	_, body = b.do("GET", "/api/conversations", nil)
	_ = json.Unmarshal(body, &list)
	if list[0].Unread != 0 {
		t.Fatalf("unread should be 0 after read: %s", body)
	}

	// Either side can clear, and it clears for both.
	if code, _ := b.do("POST", "/api/conversations/"+conv+"/clear", nil); code != 204 {
		t.Fatalf("clear: %d", code)
	}
	_, body = a.do("GET", "/api/conversations/"+conv+"/messages", nil)
	var msgs []store.Message
	_ = json.Unmarshal(body, &msgs)
	if len(msgs) != 1 || msgs[0].Kind != "clear" || msgs[0].Sender != "bobby" {
		t.Fatalf("expected a single clear marker by bobby, got %s", body)
	}
}

func TestDeclinedRequestCannotBeRepeated(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	_, body := a.do("POST", "/api/requests", map[string]string{"username": "bobby"})
	var rq struct{ ID int64 }
	_ = json.Unmarshal(body, &rq)
	if code, _ := b.do("POST", "/api/requests/"+itoa(rq.ID)+"/decline", nil); code != 204 {
		t.Fatalf("decline: %d", code)
	}
	if code, _ := a.do("POST", "/api/requests", map[string]string{"username": "bobby"}); code != 409 {
		t.Fatalf("repeat after decline must be refused, got %d", code)
	}
	_, body = b.do("GET", "/api/requests", nil)
	if strings.Contains(string(body), "alice") {
		t.Fatalf("declined request must disappear: %s", body)
	}
}

func TestRecoveryResetsPassphraseAndEndsSessions(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	pub := make([]byte, 65)
	pub[0] = 4
	rk := rnd(32)
	code, _ := e.do(c, "POST", "/api/register", map[string]any{
		"invite": e.operatorInvite(), "username": "alice", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10), "rk_auth": rk, "wrap_rk": rnd(10),
	})
	if code != 201 {
		t.Fatalf("register: %d", code)
	}
	if code, _ := e.do(c, "GET", "/api/stats", nil); code != 200 {
		t.Fatalf("signed in: %d", code)
	}
	other := e.newClient()
	e.do(other, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	if code, _ := e.do(other, "POST", "/api/recover/start", map[string]string{"username": "alice", "rk_auth": rnd(32)}); code != 401 {
		t.Fatalf("wrong recovery key: %d", code)
	}
	if code, _ := e.do(other, "POST", "/api/recover/start", map[string]string{"username": "alice", "rk_auth": rk}); code != 200 {
		t.Fatalf("recover start: %d", code)
	}
	newAuth := rnd(32)
	if code, _ := e.do(other, "POST", "/api/recover/finish", map[string]any{
		"username": "alice", "rk_auth": rk, "kdf": map[string]any{"salt": rnd(16), "iter": 600000}, "auth": newAuth, "wrap_pass": rnd(10),
	}); code != 200 {
		t.Fatalf("recover finish: %d", code)
	}
	if code, _ := e.do(c, "GET", "/api/stats", nil); code != 401 {
		t.Fatalf("old session must be ended, got %d", code)
	}
	if code, _ := e.do(other, "GET", "/api/stats", nil); code != 200 {
		t.Fatalf("new session works: %d", code)
	}
}

func TestStaticFallbackAndHeaders(t *testing.T) {
	e := newEnv(t)
	resp, err := http.Get(e.ts.URL + "/some/spa/route")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(b), "shell") {
		t.Fatalf("SPA fallback missing: %q", b)
	}
	if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "default-src 'self'") {
		t.Fatalf("CSP header missing")
	}
	if resp2, _ := http.Get(e.ts.URL + "/missing.js"); resp2.StatusCode != 404 {
		t.Fatalf("missing asset should 404, got %d", resp2.StatusCode)
	}
}

func TestInviteLinkOpensTheDoorWithoutThePassword(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	if code, _ := e.do(c, "GET", "/api/kdf?username=louis", nil); code != 401 {
		t.Fatalf("door must be closed first, got %d", code)
	}
	if code, _ := e.do(c, "POST", "/api/join", map[string]string{"code": "NOPE-NOPE"}); code != 400 {
		t.Fatalf("bad code must be refused, got %d", code)
	}
	code, body := e.do(c, "POST", "/api/join", map[string]string{"code": e.operatorInvite()})
	if code != 200 || !strings.Contains(string(body), `"inviter":""`) {
		t.Fatalf("join with operator invite: %d %s", code, body)
	}
	if code, _ := e.do(c, "GET", "/api/kdf?username=louis", nil); code != 200 {
		t.Fatalf("door must be open after a valid invite, got %d", code)
	}
	if code, _ := e.do(c, "GET", "/api/conversations", nil); code != 401 {
		t.Fatalf("the invite opens the door only, not the app: %d", code)
	}
}

func TestJoinLockout(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	for i := 0; i < 10; i++ {
		e.do(c, "POST", "/api/join", map[string]string{"code": "BAD0-BAD0"})
	}
	if code, _ := e.do(c, "POST", "/api/join", map[string]string{"code": e.operatorInvite()}); code != 429 {
		t.Fatalf("expected lockout after 10 failures, got %d", code)
	}
}

func TestMemberInviteBecomesPendingRequestToInviter(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	_, _ = a.do("POST", "/api/invites", nil)
	_, body := a.do("GET", "/api/invites", nil)
	var list []store.Invite
	_ = json.Unmarshal(body, &list)

	c := e.newClient()
	code, jb := e.do(c, "POST", "/api/join", map[string]string{"code": list[0].Code})
	if code != 200 || !strings.Contains(string(jb), `"inviter":"alice"`) {
		t.Fatalf("join: %d %s", code, jb)
	}
	pub := make([]byte, 65)
	pub[0] = 4
	code, rb := e.do(c, "POST", "/api/register", map[string]any{
		"invite": list[0].Code, "username": "maya", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10), "rk_auth": rnd(32), "wrap_rk": rnd(10),
	})
	if code != 201 || !strings.Contains(string(rb), `"connect":"alice"`) {
		t.Fatalf("register: %d %s", code, rb)
	}
	_, body = a.do("GET", "/api/requests", nil)
	if !strings.Contains(string(body), `"username":"maya"`) {
		t.Fatalf("alice must see maya's request waiting: %s", body)
	}
	// Still her choice: nothing exists until she accepts.
	_, body = a.do("GET", "/api/conversations", nil)
	if strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("no conversation before accept: %s", body)
	}
}
