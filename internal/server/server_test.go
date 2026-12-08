package server

import (
	"bytes"
	"compress/gzip"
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
	t       *testing.T
	ts      *httptest.Server
	st      *store.Store
	srv     *Server
	dataDir string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	cfg := config.Config{Secret: strings.Repeat("s", 40), DevMode: true, PublicHost: "example.test", DataDir: dir}
	srv := New(cfg, st, fstest.MapFS{"index.html": {Data: []byte("<html>shell</html>")}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &env{t: t, ts: ts, st: st, srv: srv, dataDir: dir}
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
	pub := make([]byte, 65)
	pub[0] = 4
	_, _ = rand.Read(pub[1:])
	code, body := e.do(c, "POST", "/api/register", map[string]any{
		"invite": invite, "username": name, "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(100),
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

func TestNothingIsReadableWithoutASession(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	for _, p := range []string{"/api/conversations", "/api/requests", "/api/invites", "/api/me", "/api/stats", "/api/sessions"} {
		if code, _ := e.do(c, "GET", p, nil); code != 401 {
			t.Fatalf("%s without a session must be 401, got %d", p, code)
		}
	}
	if code, _ := e.do(c, "GET", "/api/kdf?username=louis", nil); code != 200 {
		t.Fatalf("sign-in parameters are public (fake for unknown names): %d", code)
	}
	if code, _ := e.do(c, "GET", "/healthz", nil); code != 200 {
		t.Fatalf("healthz must stay open, got %d", code)
	}
	if code, _ := e.do(c, "POST", "/api/gate", map[string]string{"password": "x"}); code != 404 {
		t.Fatalf("there is no site password any more: %d", code)
	}
}

func TestCSRFHeaderRequired(t *testing.T) {
	e := newEnv(t)
	req, _ := http.NewRequest("POST", e.ts.URL+"/api/login", strings.NewReader(`{"username":"alice","auth":"x"}`))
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
	pub := make([]byte, 65)
	pub[0] = 4
	code, _ := e.do(c, "POST", "/api/register", map[string]any{
		"invite": inv, "username": "bobby", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10),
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

func TestJoinSaysWhoInvitedOnly(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	if code, _ := e.do(c, "POST", "/api/join", map[string]string{"code": "NOPE-NOPE"}); code != 400 {
		t.Fatalf("bad code must be refused, got %d", code)
	}
	code, body := e.do(c, "POST", "/api/join", map[string]string{"code": e.operatorInvite()})
	if code != 200 || !strings.Contains(string(body), `"inviter":""`) {
		t.Fatalf("join with operator invite: %d %s", code, body)
	}
	if code, _ := e.do(c, "GET", "/api/conversations", nil); code != 401 {
		t.Fatalf("an invite is not a session: %d", code)
	}
}

func TestMemberOpensAnInviteLink(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	newInvite := func() string {
		_, body := a.do("POST", "/api/invites", nil)
		var inv store.Invite
		_ = json.Unmarshal(body, &inv)
		return inv.Code
	}
	code1 := newInvite()
	if code, body := a.do("POST", "/api/invites/"+code1+"/accept", nil); code != 400 || !strings.Contains(string(body), "own_invite") {
		t.Fatalf("own link: %d %s", code, body)
	}
	// A request bobby sent earlier is settled by the link.
	b.do("POST", "/api/requests", map[string]string{"username": "alice"})
	code, body := b.do("POST", "/api/invites/"+code1+"/accept", nil)
	if code != 200 || !strings.Contains(string(body), `"existed":false`) || !strings.Contains(string(body), `"username":"alice"`) {
		t.Fatalf("accept: %d %s", code, body)
	}
	if _, body := a.do("GET", "/api/conversations", nil); !strings.Contains(string(body), `"username":"bobby"`) {
		t.Fatalf("alice has the chat at once: %s", body)
	}
	if _, body := a.do("GET", "/api/requests", nil); strings.Contains(string(body), "bobby") {
		t.Fatalf("no request left between them: %s", body)
	}
	if _, body := a.do("GET", "/api/invites", nil); strings.Contains(string(body), code1) {
		t.Fatalf("the link is used up: %s", body)
	}
	if code, _ := b.do("POST", "/api/invites/"+code1+"/accept", nil); code != 400 {
		t.Fatalf("a used link does not work again: %d", code)
	}
	// Already chatting: the link opens the same chat and is removed.
	code2 := newInvite()
	code, body = b.do("POST", "/api/invites/"+code2+"/accept", nil)
	if code != 200 || !strings.Contains(string(body), `"existed":true`) {
		t.Fatalf("existing chat: %d %s", code, body)
	}
	if _, body := a.do("GET", "/api/invites", nil); strings.Contains(string(body), code2) {
		t.Fatalf("the link is removed when the chat already exists: %s", body)
	}
	if _, body := a.do("GET", "/api/conversations", nil); strings.Count(string(body), `"username":"bobby"`) != 1 {
		t.Fatalf("still one chat: %s", body)
	}
	// An operator invite is only for new accounts.
	if code, _ := b.do("POST", "/api/invites/"+e.operatorInvite()+"/accept", nil); code != 400 {
		t.Fatalf("operator invite for a member: %d", code)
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

func TestMemberInviteStartsTheConversationAtOnce(t *testing.T) {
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
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10),
	})
	if code != 201 || !strings.Contains(string(rb), `"conversation":{`) || !strings.Contains(string(rb), `"username":"alice"`) {
		t.Fatalf("register must return the conversation with alice: %d %s", code, rb)
	}
	// Ready on both sides, nothing to accept.
	_, body = a.do("GET", "/api/conversations", nil)
	if !strings.Contains(string(body), `"username":"maya"`) {
		t.Fatalf("alice must already have the conversation with maya: %s", body)
	}
	_, body = a.do("GET", "/api/requests", nil)
	if strings.Contains(string(body), "maya") {
		t.Fatalf("no request is left to accept: %s", body)
	}
	// An operator invite (from the command line) has no inviter, so no conversation.
	c2 := e.newClient()
	_, rb = e.do(c2, "POST", "/api/register", map[string]any{
		"invite": e.operatorInvite(), "username": "nora", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": rnd(32), "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10),
	})
	if strings.Contains(string(rb), `"conversation"`) {
		t.Fatalf("an operator invite starts no conversation: %s", rb)
	}
}

func TestStickersGetTheirOwnPolicy(t *testing.T) {
	e := newEnv(t)
	resp, err := http.Get(e.ts.URL + "/stickers/hello.svg")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "default-src 'none'") || !strings.Contains(csp, "script-src 'none'") {
		t.Fatalf("sticker policy: %q", csp)
	}
	resp2, _ := http.Get(e.ts.URL + "/")
	resp2.Body.Close()
	if strings.Contains(resp2.Header.Get("Content-Security-Policy"), "unsafe-inline") {
		t.Fatal("the app itself never allows inline style")
	}
}

func TestStaticIsGzippedWithETagsAndPreloads(t *testing.T) {
	root := fstest.MapFS{
		"index.html":     {Data: []byte("<html><head><title>x</title></head><body></body></html>")},
		"app.css":        {Data: []byte(strings.Repeat("body { color: red; }\n", 200))},
		"js/app.js":      {Data: []byte(strings.Repeat("export const a = 1;\n", 100))},
		"js/sw.js":       {Data: []byte("self.x = 1;")},
		"icons/a.png":    {Data: []byte("\x89PNG....")},
		"stickers/a.svg": {Data: []byte("<svg/>")},
	}
	files, err := loadStatic(root)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{files: files, static: root}
	get := func(p string, hdr map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", p, nil)
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		s.handleStatic(w, req)
		return w
	}
	w := get("/app.css", map[string]string{"Accept-Encoding": "gzip, br"})
	if w.Code != 200 || w.Header().Get("Content-Encoding") != "gzip" || w.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("css not gzipped: %d %v", w.Code, w.Header())
	}
	zr, err := gzip.NewReader(w.Body)
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := io.ReadAll(zr)
	if string(plain) != string(root["app.css"].Data) {
		t.Fatal("gzip body differs")
	}
	if w2 := get("/app.css", nil); w2.Header().Get("Content-Encoding") != "" || w2.Body.Len() != len(root["app.css"].Data) {
		t.Fatal("no gzip without Accept-Encoding")
	}
	if w3 := get("/app.css", map[string]string{"Accept-Encoding": "gzip;q=0"}); w3.Header().Get("Content-Encoding") != "" {
		t.Fatal("gzip;q=0 refuses gzip")
	}
	etag := w.Header().Get("ETag")
	if w4 := get("/app.css", map[string]string{"If-None-Match": etag}); w4.Code != 304 || w4.Body.Len() != 0 {
		t.Fatalf("unchanged file must answer 304: %d", w4.Code)
	}
	if w.Header().Get("Cache-Control") != "no-cache" || !strings.Contains(get("/stickers/a.svg", nil).Header().Get("Cache-Control"), "max-age") {
		t.Fatal("cache policy")
	}
	idx := get("/some/route", nil).Body.String()
	if !strings.Contains(idx, `<link rel="modulepreload" href="/js/app.js">`) || strings.Contains(idx, "js/sw.js") {
		t.Fatalf("index preloads: %s", idx)
	}
	if get("/missing.js", nil).Code != 404 {
		t.Fatal("missing file")
	}
	if ct := get("/js/app.js", nil).Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/javascript") {
		t.Fatalf("js type: %s", ct)
	}
}

func TestStillStickers(t *testing.T) {
	root := fstest.MapFS{
		"index.html":          {Data: []byte("<html><head></head></html>")},
		"stickers/wave.svg":   {Data: []byte(`<svg><style>.w{animation:wave 2s infinite}</style><path class="w"/></svg>`)},
		"stickers/index.json": {Data: []byte(`{"packs":[]}`)},
	}
	files, err := loadStatic(root)
	if err != nil {
		t.Fatal(err)
	}
	still, ok := files["stickers/still/wave.svg"]
	if !ok {
		t.Fatal("no still copy")
	}
	want := `<svg><style>.w{animation:wave 2s infinite}</style><path class="w"/><style>*{animation:none!important}</style></svg>`
	if string(still.body) != want {
		t.Fatalf("still body: %s", still.body)
	}
	if !strings.Contains(still.cache, "max-age") || still.ctype != "image/svg+xml" || still.etag == files["stickers/wave.svg"].etag {
		t.Fatalf("still headers: %+v", still)
	}
	if _, ok := files["stickers/still/index.json"]; ok {
		t.Fatal("only pictures get a still copy")
	}
	if string(files["stickers/wave.svg"].body) == want {
		t.Fatal("the moving sticker is left as it is")
	}
}
