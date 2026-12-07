package server

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"commu/internal/store"
)

func (p *person) upload(conv string, data []byte) (int, string) {
	p.e.t.Helper()
	req, _ := http.NewRequest("POST", p.e.ts.URL+"/api/conversations/"+conv+"/attachments", bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Commu", "1")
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

func (p *person) download(id string) (int, []byte, http.Header) {
	p.e.t.Helper()
	resp, err := p.http.Get(p.e.ts.URL + "/api/attachments/" + id)
	if err != nil {
		p.e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b, resp.Header
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

func (e *env) attFile(id string) string {
	return filepath.Join(e.dataDir, "attachments", id)
}

func TestAttachmentUploadReadLinkAndClear(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	c := e.register("carol", e.operatorInvite())
	conv := befriend(t, a, b)

	blob := randBytes(5000)
	code, id := a.upload(conv, blob)
	if code != 201 || !store.ValidAttachmentID(id) {
		t.Fatalf("upload: %d %q", code, id)
	}
	if code, got, h := b.download(id); code != 200 || !bytes.Equal(got, blob) || !strings.Contains(h.Get("Cache-Control"), "immutable") {
		t.Fatalf("bobby (member) must read the exact bytes: %d len=%d %v", code, len(got), h)
	}
	if code, _, _ := c.download(id); code != 404 {
		t.Fatalf("carol is not in the conversation: %d", code)
	}
	if code, _ := c.upload(conv, blob); code != 404 {
		t.Fatalf("carol cannot upload into it: %d", code)
	}
	// Only the uploader can link it, once.
	if code, _ := b.do("POST", "/api/conversations/"+conv+"/messages", map[string]any{"iv": rnd(12), "ct": rnd(40), "att": []string{id}}); code != 400 {
		t.Fatalf("bobby cannot claim alice's upload: %d", code)
	}
	if code, body := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]any{"iv": rnd(12), "ct": rnd(40), "att": []string{id}}); code != 201 {
		t.Fatalf("send with attachment: %d %s", code, body)
	}
	if code, _ := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]any{"iv": rnd(12), "ct": rnd(40), "att": []string{id}}); code != 400 {
		t.Fatalf("an attachment links to one message only: %d", code)
	}
	_, st := a.do("GET", "/api/stats", nil)
	if !strings.Contains(string(st), `"files":1`) {
		t.Fatalf("stats count the file: %s", st)
	}
	// Clearing deletes the file for both, on disk too.
	if code, _ := b.do("POST", "/api/conversations/"+conv+"/clear", nil); code != 204 {
		t.Fatalf("clear: %d", code)
	}
	if code, _, _ := a.download(id); code != 404 {
		t.Fatalf("file must be gone after clear: %d", code)
	}
	if _, err := os.Stat(e.attFile(id)); !os.IsNotExist(err) {
		t.Fatalf("file must be removed from disk: %v", err)
	}
}

func TestAttachmentLimits(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	conv := befriend(t, a, b)
	oldMax, oldQuota := store.MaxAttachment, store.MaxUserFiles
	t.Cleanup(func() { store.MaxAttachment, store.MaxUserFiles = oldMax, oldQuota })
	store.MaxAttachment, store.MaxUserFiles = 4096, 10000

	if code, _ := a.upload(conv, randBytes(4097)); code != 413 {
		t.Fatalf("over the size limit: %d", code)
	}
	if code, _ := a.upload(conv, randBytes(10)); code != 400 {
		t.Fatalf("too small to be encrypted: %d", code)
	}
	for i := 0; i < 2; i++ {
		if code, _ := a.upload(conv, randBytes(4000)); code != 201 {
			t.Fatalf("upload %d: %d", i, code)
		}
	}
	if code, _ := a.upload(conv, randBytes(4000)); code != 507 {
		t.Fatalf("over the quota: %d", code)
	}
	if code, _ := b.upload(conv, randBytes(4000)); code != 201 {
		t.Fatalf("the quota is per member: %d", code)
	}
	entries, _ := os.ReadDir(filepath.Join(e.dataDir, "attachments"))
	for _, en := range entries {
		if strings.HasPrefix(en.Name(), ".up-") {
			t.Fatalf("refused uploads must leave no partial file: %s", en.Name())
		}
	}
}

func TestUnlinkedAttachmentsArePurged(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	conv := befriend(t, a, b)
	_, unused := a.upload(conv, randBytes(100))
	_, used := a.upload(conv, randBytes(100))
	a.do("POST", "/api/conversations/"+conv+"/messages", map[string]any{"iv": rnd(12), "ct": rnd(40), "att": []string{used}})
	old := store.UnlinkedMaxAge
	t.Cleanup(func() { store.UnlinkedMaxAge = old })
	store.UnlinkedMaxAge = -1 // everything unlinked counts as old
	if err := e.st.PurgeExpired(nil2ctx()); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := a.download(unused); code != 404 {
		t.Fatalf("an upload no message uses must be purged: %d", code)
	}
	if code, _, _ := a.download(used); code != 200 {
		t.Fatalf("a used attachment stays: %d", code)
	}
}

func TestPreviewRefusesInternalAddressesAndNeedsASession(t *testing.T) {
	e := newEnv(t)
	a := e.register("alice", e.operatorInvite())
	for _, u := range []string{"http://127.0.0.1:1/", "http://localhost/", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd", "http://10.1.2.3/"} {
		if code, body := a.do("GET", "/api/preview?url="+u, nil); code != 400 || !strings.Contains(string(body), "bad_link") {
			t.Fatalf("%s must be refused: %d %s", u, code, body)
		}
	}
	c := e.newClient()
	e.do(c, "POST", "/api/gate", map[string]string{"password": "door-pass"})
	if code, _ := e.do(c, "GET", "/api/preview?url=https://example.com/", nil); code != 401 {
		t.Fatalf("previews are for members only: %d", code)
	}
}
