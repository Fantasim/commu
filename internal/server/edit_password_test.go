package server

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"commu/internal/store"
)

func TestEditOwnRecentMessageOnly(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	conv := befriend(t, a, b)
	_, body := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(40)})
	var sent struct{ ID int64 }
	_ = json.Unmarshal(body, &sent)
	path := "/api/conversations/" + conv + "/messages/" + itoa(sent.ID)
	wb := b.dial(t)

	newIV, newCT := rnd(12), rnd(60)
	code, body := a.do("PUT", path, map[string]string{"iv": newIV, "ct": newCT})
	if code != 200 || !strings.Contains(string(body), `"edited_at":`) || !strings.Contains(string(body), newCT) {
		t.Fatalf("edit: %d %s", code, body)
	}
	if ev := readUntil(t, wb, "edit"); ev["conv"] != conv {
		t.Fatalf("bobby gets the edit live: %v", ev)
	}
	if _, body := b.do("GET", "/api/conversations/"+conv+"/messages", nil); !strings.Contains(string(body), newCT) {
		t.Fatalf("the stored message is the new one: %s", body)
	}
	if code, _ := b.do("PUT", path, map[string]string{"iv": rnd(12), "ct": rnd(40)}); code != 403 {
		t.Fatalf("bobby cannot edit alice's message: %d", code)
	}
	old := store.EditWindow
	t.Cleanup(func() { store.EditWindow = old })
	store.EditWindow = -time.Second // everything is too old now
	if code, _ := a.do("PUT", path, map[string]string{"iv": rnd(12), "ct": rnd(40)}); code != 403 {
		t.Fatalf("too old to edit: %d", code)
	}
}

func TestChangePasswordNeedsTheCurrentOneAndEndsOtherSessions(t *testing.T) {
	e := newEnv(t)
	c := e.newClient()
	pub := make([]byte, 65)
	pub[0] = 4
	auth := rnd(32)
	if code, _ := e.do(c, "POST", "/api/register", map[string]any{
		"invite": e.operatorInvite(), "username": "alice", "kdf": map[string]any{"salt": rnd(16), "iter": 600000},
		"auth": auth, "pub": b64u.EncodeToString(pub), "wrap_pass": rnd(10),
	}); code != 201 {
		t.Fatal("register")
	}
	other := e.newClient() // a second device
	if code, _ := e.do(other, "POST", "/api/login", map[string]string{"username": "alice", "auth": auth}); code != 200 {
		t.Fatal("login on a second device")
	}
	newAuth := rnd(32)
	change := map[string]any{"old_auth": rnd(32), "kdf": map[string]any{"salt": rnd(16), "iter": 600000}, "auth": newAuth, "wrap_pass": rnd(20)}
	if code, _ := e.do(c, "POST", "/api/me/password", change); code != 401 {
		t.Fatalf("a wrong current password must be refused: %d", code)
	}
	change["old_auth"] = auth
	if code, _ := e.do(c, "POST", "/api/me/password", change); code != 204 {
		t.Fatalf("change: %d", code)
	}
	if code, _ := e.do(c, "GET", "/api/me", nil); code != 200 {
		t.Fatalf("this device stays signed in: %d", code)
	}
	if code, _ := e.do(other, "GET", "/api/me", nil); code != 401 {
		t.Fatalf("the other device is signed out: %d", code)
	}
	if code, _ := e.do(e.newClient(), "POST", "/api/login", map[string]string{"username": "alice", "auth": auth}); code != 401 {
		t.Fatalf("the old password no longer works: %d", code)
	}
	if code, _ := e.do(e.newClient(), "POST", "/api/login", map[string]string{"username": "alice", "auth": newAuth}); code != 200 {
		t.Fatalf("the new one does: %d", code)
	}
	_ = context.Background
}
