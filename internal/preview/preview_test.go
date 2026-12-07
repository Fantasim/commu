package preview

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

// loopbackFetcher returns a Fetcher that may reach httptest servers (loopback, any port).
func loopbackFetcher() *Fetcher {
	f := New()
	f.allowIP = func(ip net.IP) bool { return ip.IsLoopback() || publicIP(ip) }
	f.allowPort = func(string) bool { return true }
	return f
}

func serve(t *testing.T, h http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv
}

func htmlPage(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprint(w, body)
}

func testPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(1, 1, color.RGBA{R: 200, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestOGPreferredAndImageResolved(t *testing.T) {
	pic := testPNG(t)
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" {
			t.Errorf("cookie sent: %q", r.Header.Get("Cookie"))
		}
		switch r.URL.Path {
		case "/page":
			if ua := r.Header.Get("User-Agent"); ua != userAgent {
				t.Errorf("user agent %q", ua)
			}
			http.SetCookie(w, &http.Cookie{Name: "track", Value: "1"})
			htmlPage(w, `<!doctype html><html><head>
				<title>Plain title</title>
				<meta name="twitter:title" content="Twitter title">
				<meta property="og:title" content="  OG
					title  ">
				<meta name="description" content="Plain description">
				<meta name="twitter:description" content="Twitter description">
				<meta property="og:site_name" content="Example Site">
				<meta property="og:image" content="/media/pic.png?x=1&amp;y=2">
			</head><body><meta property="og:title" content="ignored"></body></html>`)
		case "/media/pic.png":
			if r.URL.RawQuery != "x=1&y=2" {
				t.Errorf("image query %q", r.URL.RawQuery)
			}
			w.Header().Set("Content-Type", "image/png")
			w.Write(pic)
		default:
			http.NotFound(w, r)
		}
	})
	res, err := loopbackFetcher().Fetch(context.Background(), srv.URL+"/page#frag")
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "OG title" {
		t.Errorf("title %q", res.Title)
	}
	if res.Description != "Twitter description" {
		t.Errorf("description %q", res.Description)
	}
	if res.Site != "Example Site" {
		t.Errorf("site %q", res.Site)
	}
	if res.URL != srv.URL+"/page" {
		t.Errorf("url %q", res.URL)
	}
	if !bytes.Equal(res.Image, pic) || res.ImageType != "image/png" {
		t.Errorf("image %d bytes, type %q", len(res.Image), res.ImageType)
	}
}

func TestFallbacks(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		htmlPage(w, `<HTML><HEAD><TITLE> Just a &lt;title&gt; </TITLE>
			<META NAME=Description CONTENT='Plain &amp; simple'></HEAD>`)
	})
	res, err := loopbackFetcher().Fetch(context.Background(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "Just a <title>" || res.Description != "Plain & simple" {
		t.Errorf("got %q / %q", res.Title, res.Description)
	}
	u, _ := url.Parse(srv.URL)
	if res.Site != u.Hostname() {
		t.Errorf("site %q, want host", res.Site)
	}
	if res.Image != nil {
		t.Error("unexpected image")
	}
}

func TestScanEntitiesQuotesAndTrim(t *testing.T) {
	long := strings.Repeat("é", 500)
	doc := `<head>
		<meta property="og:title" content="Tom &amp; Jerry &quot;live&quot; &eacute;t&#233; &#x2603;">
		<meta content='single quoted' property='og:description'>
		<meta property=og:site_name content=Unquoted>
		<title>` + long + `</title></head>`
	h := scanHead([]byte(doc))
	if got := h.first(maxTitleRunes, "og:title"); got != `Tom & Jerry "live" été ☃` {
		t.Errorf("entities: %q", got)
	}
	if got := h.first(maxDescRunes, "og:description"); got != "single quoted" {
		t.Errorf("single quotes: %q", got)
	}
	if got := h.first(maxSiteRunes, "og:site_name"); got != "Unquoted" {
		t.Errorf("unquoted: %q", got)
	}
	title := h.first(maxTitleRunes, "<title>")
	if n := len([]rune(title)); n != maxTitleRunes || !strings.HasSuffix(title, "…") {
		t.Errorf("trimmed title has %d runes: %q", n, title)
	}
	desc := clean(strings.Repeat("word ", 200), maxDescRunes)
	if n := len([]rune(desc)); n > maxDescRunes || !strings.HasSuffix(desc, "…") {
		t.Errorf("trimmed description has %d runes", n)
	}
	if got := clean("caf\xe9 \x93ok\x94", 100); got != "café “ok”" {
		t.Errorf("legacy encoding: %q", got)
	}
	if got := clean("a‮b\x00c\n\n d", 100); got != "ab c d" {
		t.Errorf("controls: %q", got)
	}
}

func TestImageDroppedPreviewKept(t *testing.T) {
	pic := testPNG(t)
	big := append(append([]byte{}, pic...), make([]byte, maxImageBytes+10)...)
	cases := map[string]http.HandlerFunc{
		"html as image": func(w http.ResponseWriter, r *http.Request) {
			htmlPage(w, "<html>not an image</html>")
		},
		"mislabelled": func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			fmt.Fprint(w, "<svg xmlns='http://www.w3.org/2000/svg'></svg>")
		},
		"svg": func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/svg+xml")
			fmt.Fprint(w, "<svg xmlns='http://www.w3.org/2000/svg'></svg>")
		},
		"oversized with length": func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			w.Write(big)
		},
		"oversized chunked": func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			for off := 0; off < len(big); off += 64 << 10 {
				w.Write(big[off:min(off+64<<10, len(big))])
				w.(http.Flusher).Flush()
			}
		},
		"not found": http.NotFound,
	}
	for name, img := range cases {
		t.Run(name, func(t *testing.T) {
			srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/img" {
					img(w, r)
					return
				}
				htmlPage(w, `<head><meta property="og:title" content="Kept"><meta property="og:image" content="img"></head>`)
			})
			res, err := loopbackFetcher().Fetch(context.Background(), srv.URL+"/a/")
			if err != nil {
				t.Fatal(err)
			}
			if res.Title != "Kept" || res.Image != nil || res.ImageType != "" {
				t.Errorf("title %q, image %d bytes %q", res.Title, len(res.Image), res.ImageType)
			}
		})
	}
}

func TestNotHTML(t *testing.T) {
	for _, ct := range []string{"application/json", "image/png", "text/plain", ""} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", ct)
			fmt.Fprint(w, "<html><title>x</title></html>")
		})
		_, err := loopbackFetcher().Fetch(context.Background(), srv.URL)
		if !errors.Is(err, ErrNotHTML) {
			t.Errorf("content type %q: err %v", ct, err)
		}
	}
}

func TestXHTMLAccepted(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xhtml+xml")
		fmt.Fprint(w, "<html><head><title>X</title></head></html>")
	})
	res, err := loopbackFetcher().Fetch(context.Background(), srv.URL)
	if err != nil || res.Title != "X" {
		t.Fatalf("res %+v err %v", res, err)
	}
}

func redirectServer(t *testing.T) *httptest.Server {
	return serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" {
			t.Errorf("cookie sent on redirect: %q", r.Header.Get("Cookie"))
		}
		if n, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/r/")); err == nil {
			if n == 0 {
				htmlPage(w, "<title>Landed</title>")
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "c", Value: "1", Path: "/"})
			http.Redirect(w, r, fmt.Sprintf("/r/%d", n-1), http.StatusFound)
			return
		}
		if to := r.URL.Query().Get("to"); to != "" {
			http.Redirect(w, r, to, http.StatusFound)
			return
		}
		http.NotFound(w, r)
	})
}

func TestRedirectLimit(t *testing.T) {
	srv := redirectServer(t)
	f := loopbackFetcher()
	res, err := f.Fetch(context.Background(), srv.URL+"/r/3")
	if err != nil {
		t.Fatalf("3 redirects: %v", err)
	}
	if res.Title != "Landed" || res.URL != srv.URL+"/r/0" {
		t.Errorf("got %q at %q", res.Title, res.URL)
	}
	if _, err := f.Fetch(context.Background(), srv.URL+"/r/4"); err == nil {
		t.Error("4 redirects accepted")
	}
}

func TestRedirectTargetsChecked(t *testing.T) {
	srv := redirectServer(t)
	u, _ := url.Parse(srv.URL)
	f := loopbackFetcher()
	f.allowPort = func(p string) bool { return p == u.Port() }
	for _, to := range []string{
		"ftp://127.0.0.1/file",
		"file:///etc/passwd",
		"http://127.0.0.1:8081/",
		"http://user:pw@" + u.Host + "/r/0",
	} {
		_, err := f.Fetch(context.Background(), srv.URL+"/?to="+url.QueryEscape(to))
		if !errors.Is(err, ErrBlocked) {
			t.Errorf("redirect to %s: err %v", to, err)
		}
	}
	// Strict addresses: a public page redirecting to a private one is refused.
	strict := New()
	strict.allowPort = f.allowPort
	_, err := strict.Fetch(context.Background(), srv.URL+"/?to="+url.QueryEscape("http://169.254.169.254/"))
	if !errors.Is(err, ErrBlocked) {
		t.Errorf("redirect to metadata: err %v", err)
	}
}

func TestLargeBodyPartlyRead(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<html><head><meta property="og:title" content="Early">`)
		pad := strings.Repeat("<p>padding</p>", 1024)
		for written := 0; written < 700<<10; written += len(pad) {
			if _, err := fmt.Fprint(w, pad); err != nil {
				return
			}
		}
		fmt.Fprint(w, `<meta property="og:description" content="Late"></head>`)
		for range 200 { // keep going: the client must stop on its own
			if _, err := fmt.Fprint(w, pad); err != nil {
				return
			}
		}
	})
	res, err := loopbackFetcher().Fetch(context.Background(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "Early" || res.Description != "" {
		t.Errorf("title %q, description %q", res.Title, res.Description)
	}
}

func TestStrictBlocksLocal(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("strict fetcher reached the local server")
		htmlPage(w, "<title>leak</title>")
	})
	u, _ := url.Parse(srv.URL)
	port := u.Port()
	f := New()
	for _, raw := range []string{
		"http://127.0.0.1:" + port + "/",
		"http://localhost:" + port + "/",
		"http://localhost/",
		"http://127.0.0.1/",
		"http://[::1]/",
		"http://[::ffff:127.0.0.1]/",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/",
		"http://0.0.0.0/",
		"https://[fe80::1%25eth0]/",
		"ftp://example.com/",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"http://user:pw@example.com/",
		"http://example.com:8080/",
		"http:///nohost",
		"http://example.com/" + strings.Repeat("a", maxURLLen),
	} {
		_, err := f.Fetch(context.Background(), raw)
		if !errors.Is(err, ErrBlocked) {
			t.Errorf("%s: err %v, want ErrBlocked", raw, err)
		}
	}
	// Port allowed, address strict: the dial-time check must refuse the socket.
	f.allowPort = func(string) bool { return true }
	for _, raw := range []string{srv.URL, "http://localhost:" + port + "/"} {
		if _, err := f.Fetch(context.Background(), raw); !errors.Is(err, ErrBlocked) {
			t.Errorf("dial check %s: err %v", raw, err)
		}
	}
}

func TestPublicIP(t *testing.T) {
	cases := map[string]bool{
		"1.1.1.1":                true,
		"8.8.8.8":                true,
		"93.184.216.34":          true,
		"2606:4700:4700::1111":   true,
		"2001:4860:4860::8888":   true,
		"::ffff:1.1.1.1":         true,
		"127.0.0.1":              false,
		"127.1.2.3":              false,
		"::1":                    false,
		"0.0.0.0":                false,
		"0.1.2.3":                false,
		"::":                     false,
		"10.1.2.3":               false,
		"172.16.0.1":             false,
		"172.31.255.255":         false,
		"192.168.1.1":            false,
		"100.64.0.1":             false,
		"100.127.255.254":        false,
		"169.254.169.254":        false,
		"192.0.0.8":              false,
		"192.0.2.1":              false,
		"198.18.0.1":             false,
		"198.19.255.255":         false,
		"198.51.100.7":           false,
		"203.0.113.9":            false,
		"224.0.0.1":              false,
		"239.255.255.250":        false,
		"240.0.0.1":              false,
		"255.255.255.255":        false,
		"fc00::1":                false,
		"fd12:3456::1":           false,
		"fe80::1":                false,
		"fec0::1":                false,
		"ff02::1":                false,
		"2001:db8::1":            false,
		"3fff::1":                false,
		"::ffff:127.0.0.1":       false,
		"::ffff:10.0.0.1":        false,
		"::ffff:169.254.169.254": false,
		"::127.0.0.1":            false,
		"64:ff9b::a00:1":         false,
		"2002:a00:1::1":          false,
		"2001::1":                false,
	}
	for s, want := range cases {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("bad test address %s", s)
		}
		if got := publicIP(ip); got != want {
			t.Errorf("publicIP(%s) = %v, want %v", s, got, want)
		}
		if v4 := ip.To4(); v4 != nil && publicIP(v4) != want {
			t.Errorf("publicIP(4-byte %s) disagrees", s)
		}
	}
	if publicIP(nil) || publicIP(net.IP{1, 2, 3}) {
		t.Error("malformed IP allowed")
	}
}

func TestTimeout(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	})
	f := loopbackFetcher()
	f.timeout = 200 * time.Millisecond
	start := time.Now()
	if _, err := f.Fetch(context.Background(), srv.URL); err == nil {
		t.Error("slow server accepted")
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("took %v", d)
	}
}

// hostile inputs must finish quickly and never panic.
func TestHostileHTML(t *testing.T) {
	huge := strings.Repeat("a", 400<<10)
	docs := []string{
		"",
		"<",
		"<meta",
		"<meta property=og:title content=",
		`<meta content="` + huge,
		`<meta property="og:title" content='` + huge,
		"<title>" + huge,
		"<script>" + strings.Repeat(`<meta property="og:title" content="x">`, 5000),
		"<!--" + huge,
		strings.Repeat("<", 500<<10),
		strings.Repeat("<meta ", 80<<10),
		strings.Repeat("<!--", 100<<10),
		strings.Repeat("</", 200<<10),
		strings.Repeat("<a b=c ", 70<<10),
		strings.Repeat("<a ='''", 70<<10),
		strings.Repeat("<title></title", 30<<10),
		"<" + huge + ">",
		"<meta " + strings.Repeat(`x="y" `, 60<<10) + `property="og:title" content="End">`,
		"\xff\xfe<\x00m\x00e\x00t\x00a\x00",
	}
	rng := rand.New(rand.NewSource(1))
	alphabet := []byte("<>!-/='\" \tmetaMETAtitleproperycn:og&;#x")
	for range 300 {
		b := make([]byte, rng.Intn(4096))
		for i := range b {
			b[i] = alphabet[rng.Intn(len(alphabet))]
		}
		docs = append(docs, string(b))
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for _, d := range docs {
			h := scanHead([]byte(d))
			h.first(maxTitleRunes, "og:title", "twitter:title", "<title>")
			h.first(maxDescRunes, "og:description", "description")
			h.imageURL()
		}
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("scanner too slow on hostile input")
	}
	last := scanHead([]byte("<meta " + strings.Repeat(`x="y" `, 1000) + `property="og:title" content="End">`))
	if got := last.first(maxTitleRunes, "og:title"); got != "End" {
		t.Errorf("many attributes: %q", got)
	}
	big := scanHead([]byte(`<meta property="og:title" content="` + huge + `">`))
	if got := big.first(maxTitleRunes, "og:title"); len([]rune(got)) != maxTitleRunes {
		t.Errorf("huge attribute gave %d runes", len([]rune(got)))
	}
}

func FuzzScanHead(f *testing.F) {
	f.Add([]byte(`<head><title>a</title><meta property="og:title" content="b"></head>`))
	f.Add([]byte(`<meta content='x`))
	f.Add([]byte(`<!--<title>`))
	f.Fuzz(func(t *testing.T, doc []byte) {
		h := scanHead(doc)
		h.first(maxTitleRunes, "og:title", "<title>")
		h.imageURL()
	})
}
