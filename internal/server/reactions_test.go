package server

import (
	"encoding/json"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"

	"commu/internal/store"
)

func sendMsg(t *testing.T, p *person, conv string, att ...string) int64 {
	t.Helper()
	body := map[string]any{"iv": rnd(12), "ct": rnd(40)}
	if len(att) > 0 {
		body["att"] = att
	}
	code, b := p.do("POST", "/api/conversations/"+conv+"/messages", body)
	if code != 201 {
		t.Fatalf("send: %d %s", code, b)
	}
	var out struct{ ID int64 }
	_ = json.Unmarshal(b, &out)
	return out.ID
}

func listMsgs(t *testing.T, p *person, conv string) []store.Message {
	t.Helper()
	code, b := p.do("GET", "/api/conversations/"+conv+"/messages", nil)
	if code != 200 {
		t.Fatalf("list: %d %s", code, b)
	}
	var out []store.Message
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestDeleteRemovesTheMessageEntirely(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	c := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)

	_, att := a.upload(conv, randBytes(3000))
	mid := sendMsg(t, a, conv, att)
	keep := sendMsg(t, b, conv)
	path := "/api/conversations/" + conv + "/messages/" + strconv.FormatInt(mid, 10)
	_, _ = b.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": rnd(48)})
	_, _ = b.do("PUT", path+"/saved", nil)

	if code, _ := b.do("DELETE", path, nil); code != 403 {
		t.Fatalf("bobby cannot delete alice's message: %d", code)
	}
	if code, _ := c.do("DELETE", path, nil); code != 404 {
		t.Fatalf("carol is not a member: %d", code)
	}
	if code, b := a.do("DELETE", path, nil); code != 204 {
		t.Fatalf("delete: %d %s", code, b)
	}
	if code, _ := a.do("DELETE", path, nil); code != 403 {
		t.Fatalf("deleting twice: %d", code)
	}
	for _, m := range listMsgs(t, b, conv) {
		if m.ID == mid {
			t.Fatal("the deleted message is still listed")
		}
	}
	if code, _ := b.do("GET", path, nil); code != 404 {
		t.Fatalf("reading a deleted message: %d", code)
	}
	if _, err := os.Stat(e.attFile(att)); !os.IsNotExist(err) {
		t.Fatalf("its file must be gone from disk: %v", err)
	}
	if code, _, _ := b.download(att); code != 404 {
		t.Fatalf("its file must not be served: %d", code)
	}
	if code, body := b.do("GET", "/api/conversations/"+conv+"/saved", nil); code != 200 || strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("saved list after delete: %d %s", code, body)
	}
	if code, _ := b.do("GET", "/api/conversations/"+conv+"/messages/"+strconv.FormatInt(keep, 10), nil); code != 200 {
		t.Fatalf("the other message stays: %d", code)
	}
}

func TestReactionsAndSavedMarks(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	c := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)
	mid := sendMsg(t, a, conv)
	path := "/api/conversations/" + conv + "/messages/" + strconv.FormatInt(mid, 10)

	if code, _ := b.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": rnd(400)}); code != 400 {
		t.Fatalf("an oversized reaction is refused: %d", code)
	}
	if code, _ := c.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": rnd(48)}); code != 404 {
		t.Fatalf("carol cannot react: %d", code)
	}
	if code, _ := b.do("PUT", "/api/conversations/"+conv+"/messages/999999/reaction", map[string]any{"iv": rnd(12), "ct": rnd(48)}); code != 404 {
		t.Fatalf("no such message: %d", code)
	}
	ct1, ct2 := rnd(48), rnd(48)
	if code, body := b.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": ct1}); code != 204 {
		t.Fatalf("react: %d %s", code, body)
	}
	if code, _ := b.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": ct2}); code != 204 {
		t.Fatalf("change reaction: %d", code)
	}
	if code, _ := a.do("PUT", path+"/reaction", map[string]any{"iv": rnd(12), "ct": rnd(48)}); code != 204 {
		t.Fatalf("alice reacts to her own: %d", code)
	}
	if code, _ := a.do("PUT", path+"/saved", nil); code != 204 {
		t.Fatalf("save: %d", code)
	}
	ms := listMsgs(t, a, conv)
	m := ms[len(ms)-1]
	if m.ID != mid || len(m.Reactions) != 2 || m.Reactions[0].User != "bobby" || m.Reactions[0].CT != ct2 || !m.Saved {
		t.Fatalf("alice sees: %+v", m)
	}
	if ms := listMsgs(t, b, conv); ms[len(ms)-1].Saved {
		t.Fatal("alice's saved mark is hers only")
	}
	if code, _ := b.do("DELETE", path+"/reaction", nil); code != 204 {
		t.Fatalf("remove reaction: %d", code)
	}
	code, body := a.do("GET", "/api/conversations/"+conv+"/saved", nil)
	var saved []store.Message
	_ = json.Unmarshal(body, &saved)
	if code != 200 || len(saved) != 1 || saved[0].ID != mid || len(saved[0].Reactions) != 1 || saved[0].Reactions[0].User != "alice" {
		t.Fatalf("saved list: %d %s", code, body)
	}
	if code, _ := a.do("DELETE", path+"/saved", nil); code != 204 {
		t.Fatalf("unsave: %d", code)
	}
	if code, body := a.do("GET", "/api/conversations/"+conv+"/saved", nil); code != 200 || strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("saved list after unsave: %d %s", code, body)
	}
	// Clearing the history takes reactions and marks with it.
	_, _ = a.do("PUT", path+"/saved", nil)
	if code, _ := a.do("POST", "/api/conversations/"+conv+"/clear", nil); code != 204 {
		t.Fatalf("clear: %d", code)
	}
	if code, body := a.do("GET", "/api/conversations/"+conv+"/saved", nil); strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("saved list after clear: %d %s", code, body)
	}
}

func TestStateAndVersionFileAgree(t *testing.T) {
	e := newEnv(t)
	code, body := e.do(e.newClient(), "GET", "/api/state", nil)
	var st struct{ Web string }
	_ = json.Unmarshal(body, &st)
	if code != 200 {
		t.Fatalf("state: %d", code)
	}
	code, js := e.do(e.newClient(), "GET", "/js/version.js", nil)
	if st.Web == "" || code != 200 || !strings.Contains(string(js), `"`+st.Web+`"`) {
		t.Fatalf("version.js %d %q must carry %q", code, js, st.Web)
	}
	req, _ := http.NewRequest("POST", e.ts.URL+"/api/refresh", nil)
	req.Header.Set("X-Commu", "1")
	resp, err := e.newClient().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 204 || resp.Header.Get("Clear-Site-Data") != `"cache"` {
		t.Fatalf("refresh: %d %q", resp.StatusCode, resp.Header.Get("Clear-Site-Data"))
	}
}
