package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func (p *person) setAvatar(data []byte, self string) (int, string) {
	p.e.t.Helper()
	req, _ := http.NewRequest("POST", p.e.ts.URL+"/api/me/avatar", bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Commu", "1")
	req.Header.Set("X-Commu-Avatar-Self", self)
	resp, err := p.http.Do(req)
	if err != nil {
		p.e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var out struct{ ID string }
	_ = json.Unmarshal(b, &out)
	return resp.StatusCode, out.ID
}

func TestProfilePictureReachesOnlyContacts(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	c := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)

	if code, _ := a.setAvatar(randBytes(70<<10), "x.y"); code != 413 {
		t.Fatalf("too big: %d", code)
	}
	code, id := a.setAvatar(randBytes(20000), "selfiv.selfct")
	if code != 201 || id == "" {
		t.Fatalf("set: %d", code)
	}
	if _, body := a.do("GET", "/api/me", nil); !strings.Contains(string(body), `"avatar":{"id":"`+id+`","self":"selfiv.selfct"}`) {
		t.Fatalf("me must carry the self wrap: %s", body)
	}
	if _, body := a.do("GET", "/api/conversations", nil); !strings.Contains(string(body), `"my_wrap":false`) {
		t.Fatalf("alice still owes a wrap for this conversation: %s", body)
	}
	if code, _ := a.do("PUT", "/api/conversations/"+conv+"/avatar-wrap", map[string]string{"avatar_id": rnd(18), "wrap": "a.b"}); code != 409 {
		t.Fatalf("a wrap for another picture: %d", code)
	}
	if code, _ := a.do("PUT", "/api/conversations/"+conv+"/avatar-wrap", map[string]string{"avatar_id": id, "wrap": "iv.ct"}); code != 204 {
		t.Fatalf("wrap: %d", code)
	}
	if _, body := b.do("GET", "/api/conversations", nil); !strings.Contains(string(body), `"avatar":{"id":"`+id+`","wrap":"iv.ct"}`) {
		t.Fatalf("bobby sees alice's picture ref: %s", body)
	}
	get := func(p *person) int {
		resp, err := p.http.Get(e.ts.URL + "/api/avatars/" + id)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if get(b) != 200 || get(a) != 200 {
		t.Fatal("the owner and a contact can fetch it")
	}
	if get(c) != 404 {
		t.Fatal("a stranger cannot")
	}
	// A new picture drops the old file and its wraps.
	_, id2 := a.setAvatar(randBytes(1000), "s.t")
	if _, body := b.do("GET", "/api/conversations", nil); strings.Contains(string(body), `"avatar"`) {
		t.Fatalf("old wraps must be gone: %s", body)
	}
	if resp, _ := b.http.Get(e.ts.URL + "/api/avatars/" + id); resp.StatusCode != 404 {
		t.Fatalf("old picture must be gone: %d", resp.StatusCode)
	}
	_ = id2
	if code, _ := a.do("DELETE", "/api/me/avatar", nil); code != 204 {
		t.Fatalf("clear: %d", code)
	}
	if _, body := a.do("GET", "/api/me", nil); strings.Contains(string(body), `"avatar"`) {
		t.Fatalf("cleared: %s", body)
	}
}
