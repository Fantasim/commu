package gifs

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

// fakeGiphy answers like the API; media URLs point back at itself.
func fakeGiphy(t *testing.T, status *atomic.Int32) (*Client, *atomic.Int32) {
	calls := &atomic.Int32{}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/v1/gifs/"):
			calls.Add(1)
			if r.URL.Query().Get("api_key") != "secret-key" {
				w.WriteHeader(403)
				return
			}
			if s := status.Load(); s != 0 {
				w.WriteHeader(int(s))
				return
			}
			m := srv.URL + "/media/"
			fmt.Fprintf(w, `{"data":[
			 {"id":"abc123","title":"Hello GIF","alt_text":"","images":{
			   "fixed_width_downsampled":{"width":"200","height":"150","webp":"%[1]sa.webp"},
			   "original":{"width":"400","height":"300","mp4":"%[1]sa.mp4","mp4_size":"1000"},
			   "fixed_width":{"width":"200","height":"150","mp4":"%[1]sa-small.mp4"}}},
			 {"id":"evil1","title":"x","images":{
			   "fixed_width_downsampled":{"width":"200","height":"150","webp":"https://evil.example/a.webp"},
			   "original":{"mp4":"https://evil.example/a.mp4"}}}
			],"pagination":{"total_count":1,"count":2,"offset":0}}`, m)
		case r.URL.Path == "/media/a.webp":
			w.Write([]byte("WEBP"))
		case r.URL.Path == "/media/a.mp4":
			w.Write([]byte("MP4"))
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	c := New("secret-key")
	c.base = srv.URL + "/v1/gifs/"
	base, _ := url.Parse(srv.URL)
	c.allow = func(u *url.URL) bool { return u.Host == base.Host }
	return c, calls
}

func TestListCachesAndSkipsForeignHosts(t *testing.T) {
	status := &atomic.Int32{}
	c, calls := fakeGiphy(t, status)
	ctx := context.Background()
	gifs, next, err := c.List(ctx, "  Hello  ", 0)
	if err != nil || len(gifs) != 1 || gifs[0].ID != "abc123" || gifs[0].W != 200 || next != 0 {
		t.Fatalf("list: %v %v %d", gifs, err, next)
	}
	if _, _, err := c.List(ctx, "hello", 0); err != nil || calls.Load() != 1 {
		t.Fatalf("the same search must come from the cache: %d calls", calls.Load())
	}
	if b, err := c.Preview(ctx, "abc123"); err != nil || string(b) != "WEBP" {
		t.Fatalf("preview: %q %v", b, err)
	}
	if b, err := c.Video(ctx, "abc123"); err != nil || string(b) != "MP4" {
		t.Fatalf("video: %q %v", b, err)
	}
	if _, err := c.Video(ctx, "evil1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a GIF with media on another host is never listed nor fetched: %v", err)
	}
	if _, err := c.Preview(ctx, "neverlisted"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown id: %v", err)
	}
}

func TestBudgetAndBusy(t *testing.T) {
	status := &atomic.Int32{}
	c, calls := fakeGiphy(t, status)
	c.budget = 3
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		if _, _, err := c.List(ctx, fmt.Sprintf("word%d", i), 0); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := c.List(ctx, "one more", 0); !errors.Is(err, ErrBusy) || calls.Load() != 3 {
		t.Fatalf("over budget: %v, %d calls", err, calls.Load())
	}
	if _, _, err := c.List(ctx, "word1", 0); err != nil {
		t.Fatalf("cached searches still work: %v", err)
	}
	c2, _ := fakeGiphy(t, status)
	status.Store(429)
	if _, _, err := c2.List(ctx, "x", 0); !errors.Is(err, ErrBusy) {
		t.Fatalf("429 is busy: %v", err)
	}
	status.Store(0)
	if _, _, err := c2.List(ctx, "y", 0); !errors.Is(err, ErrBusy) {
		t.Fatalf("after a 429 it pauses: %v", err)
	}
}

func TestErrorsNeverHoldTheKey(t *testing.T) {
	c := New("secret-key")
	c.base = "http://127.0.0.1:1/v1/gifs/" // nothing listens
	_, _, err := c.List(context.Background(), "x", 0)
	if err == nil || strings.Contains(err.Error(), "secret-key") {
		t.Fatalf("error must not contain the key: %v", err)
	}
}

func TestAllowedMedia(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://media.giphy.com/a.gif": true, "https://media2.giphy.com/a.mp4": true, "https://i.giphy.com/a.webp": true,
		"http://media.giphy.com/a.gif": false, "https://media.giphy.com.evil.io/a": false, "https://evil.io/a": false,
		"https://media.giphy.com:8443/a": false, "https://u:p@media.giphy.com/a": false,
	} {
		u, _ := url.Parse(raw)
		if allowedMedia(u) != want {
			t.Errorf("%s: want %v", raw, want)
		}
	}
	if New("  ") != nil {
		t.Error("no key, no client")
	}
}
