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
		strings.Repeat(`<link rel=alternate type=application/json+oembed href=`, 10<<10),
		`<link rel="alternate" type="application/json+oembed" href="` + huge,
	}
	rng := rand.New(rand.NewSource(1))
	alphabet := []byte("<>!-/='\" \tmetaMETAtitleproperycn:og&;#xlinkrelhrefalternate")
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
			h.oembedURL()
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

// testPNGColor returns a distinct small PNG so tests can tell pictures apart.
func testPNGColor(t *testing.T, r uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(0, 0, color.RGBA{R: r, G: 7, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func pngHandler(pic []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write(pic)
	}
}

func jsonHandler(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, body)
	}
}

func TestJSRadixString(t *testing.T) {
	// Expected values printed by node (V8).
	cases := []struct {
		v    float64
		want string
	}{
		{0.5, "0.i"},
		{1.0 / 3, "0.c"},
		{123.456, "3f.gez4w97ry"},
		{1e-7, "0.000061oezo085tl"},
		{35.99999999999999, "z.zzzzzzzzz"},
		{0.1, "0.3lllllllllm"},
		{1 << 60, "8rc4kbdvss00"},
		{1e21, "5v1j4f4ds7c000"},
		{7.5, "7.i"},
		{-7.5, "-7.i"},
		{0, "0"},
	}
	for _, c := range cases {
		if got := jsRadixString(c.v, 36); got != c.want {
			t.Errorf("toString36(%v) = %q, want %q", c.v, got, c.want)
		}
	}
	tokens := map[string]string{
		"20":                  "6dq1a2xwd93",
		"1":                   "bhi2ay3f28n",
		"1234567890":          "6iio5bzbwyw",
		"1460323737035677698": "3jfqq1vhqna",
		"1866166734612058449": "4iuqhgzxbmd",
		"1585341984679469056": "3uchycv2wqc",
		"9007199254740993":    "saoujnx4as",
		"999999999999999999":  "2f9lc2ug9mm",
	}
	for id, want := range tokens {
		if got := syndicationToken(id); got != want {
			t.Errorf("token(%s) = %q, want %q", id, got, want)
		}
	}
}

func TestYouTubeID(t *testing.T) {
	const id = "dQw4w9WgXcQ"
	valid := []string{
		"https://www.youtube.com/watch?v=" + id,
		"https://youtube.com/watch?v=" + id + "&t=42s&list=PL123",
		"https://m.youtube.com/watch?feature=share&v=" + id,
		"https://music.youtube.com/watch?v=" + id,
		"https://WWW.YouTube.com/watch?v=" + id,
		"https://youtu.be/" + id,
		"https://youtu.be/" + id + "?si=AbCdEfGhIjK12345",
		"https://www.youtube.com/shorts/" + id,
		"https://youtube.com/shorts/" + id + "?feature=share",
		"https://www.youtube.com/live/" + id + "?si=x",
		"https://www.youtube.com/embed/" + id,
		"https://www.youtube-nocookie.com/embed/" + id,
		"https://www.youtube.com/v/" + id,
		"https://www.youtube.com/watch/?v=" + id,
	}
	for _, raw := range valid {
		u, _ := url.Parse(raw)
		if got, ok := youtubeID(u); !ok || got != id {
			t.Errorf("%s: got %q %v", raw, got, ok)
		}
	}
	invalid := []string{
		"https://www.youtube.com/watch?v=short",
		"https://www.youtube.com/watch?v=" + id + "X",
		"https://www.youtube.com/watch?v=dQw4w9WgXc%21",
		"https://www.youtube.com/watch?v=../../x/abcd",
		"https://www.youtube.com/watch",
		"https://www.youtube.com/",
		"https://www.youtube.com/@channel",
		"https://www.youtube.com/playlist?list=PL0123456789",
		"https://www.youtube.com/embed/videoseries?list=PL1",
		"https://www.youtube.com/shorts/" + id + "/extra",
		"https://youtu.be/",
		"https://youtu.be/" + id + "/more",
		"https://youtu.be/abc%2Fdefghi",
		"https://notyoutube.com/watch?v=" + id,
		"https://youtube.com.evil.example/watch?v=" + id,
		"https://example.com/watch?v=" + id,
	}
	for _, raw := range invalid {
		u, _ := url.Parse(raw)
		if got, ok := youtubeID(u); ok {
			t.Errorf("%s: accepted %q", raw, got)
		}
	}
}

func TestTweetID(t *testing.T) {
	ok := map[string][2]string{
		"https://x.com/jack/status/20":                            {"jack", "20"},
		"https://twitter.com/jack/status/20?s=20&t=abc":           {"jack", "20"},
		"https://mobile.twitter.com/Some_User/status/123/photo/1": {"Some_User", "123"},
		"https://www.x.com/a/statuses/1866166734612058449":        {"a", "1866166734612058449"},
		"https://x.com/i/web/status/42":                           {"i", "42"},
	}
	for raw, want := range ok {
		u, _ := url.Parse(raw)
		user, id, good := tweetID(u)
		if !good || user != want[0] || id != want[1] {
			t.Errorf("%s: got %q %q %v", raw, user, id, good)
		}
	}
	for _, raw := range []string{
		"https://x.com/jack",
		"https://x.com/jack/status/",
		"https://x.com/jack/status/abc",
		"https://x.com/jack/status/99999999999999999999",
		"https://x.com/home",
		"https://x.com/a-b/status/1",
		"https://x.com.evil.example/jack/status/20",
		"https://example.com/jack/status/20",
	} {
		u, _ := url.Parse(raw)
		if _, _, good := tweetID(u); good {
			t.Errorf("%s accepted", raw)
		}
	}
}

// providerFetcher points every provider endpoint at srv.
func providerFetcher(srv *httptest.Server) *Fetcher {
	f := loopbackFetcher()
	f.youtubeOEmbed = srv.URL + "/yt/oembed?url=%s&format=json"
	f.ytThumb = srv.URL + "/vi/%s/%s.jpg"
	f.xSyndication = srv.URL + "/tweet-result?id=%s&lang=en"
	f.xOEmbed = srv.URL + "/x/oembed?url=%s&omit_script=1&dnt=true"
	return f
}

func TestYouTubeProvider(t *testing.T) {
	const id = "dQw4w9WgXcQ"
	hq, maxres := testPNGColor(t, 1), testPNGColor(t, 2)
	for _, withMaxres := range []bool{false, true} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/yt/oembed":
				if got := r.URL.Query().Get("url"); got != "https://www.youtube.com/watch?v="+id {
					t.Errorf("oembed asked for %q", got)
				}
				jsonHandler(`{"title":"Rick Astley &amp; friends — Never Gonna Give You Up","author_name":"Rick Astley","type":"video","width":200}`)(w, r)
			case "/vi/" + id + "/hqdefault.jpg":
				pngHandler(hq)(w, r)
			case "/vi/" + id + "/maxresdefault.jpg":
				if !withMaxres {
					http.NotFound(w, r)
					return
				}
				pngHandler(maxres)(w, r)
			default:
				t.Errorf("unexpected request %s", r.URL)
				http.NotFound(w, r)
			}
		})
		res, err := providerFetcher(srv).Fetch(context.Background(), "https://youtu.be/"+id+"?si=Share123")
		if err != nil {
			t.Fatal(err)
		}
		want := hq
		if withMaxres {
			want = maxres
		}
		if res.Title != "Rick Astley & friends — Never Gonna Give You Up" || res.Author != "Rick Astley" ||
			res.Site != "YouTube" || res.Kind != KindVideo || !res.Large ||
			res.URL != "https://www.youtube.com/watch?v="+id {
			t.Errorf("result %+v", res)
		}
		if !bytes.Equal(res.Image, want) || res.ImageType != "image/png" {
			t.Errorf("maxres %v: wrong picture (%d bytes)", withMaxres, len(res.Image))
		}
		if res.Embed == nil || *res.Embed != (Embed{Provider: "youtube", ID: id}) {
			t.Errorf("embed %+v", res.Embed)
		}
	}
}

func TestYouTubeEmbeddingDisabledAndMissing(t *testing.T) {
	const id = "abcdefghijk"
	status := http.StatusUnauthorized
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/yt/oembed":
			http.Error(w, "no", status)
		case "/vi/" + id + "/hqdefault.jpg":
			pngHandler(testPNG(t))(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	f := providerFetcher(srv)
	res, err := f.youtube(context.Background(), id)
	if err != nil || res.Embed != nil || res.Image == nil || res.Kind != KindVideo {
		t.Fatalf("embedding disabled: res %+v err %v", res, err)
	}
	status = http.StatusNotFound
	if _, err := f.youtube(context.Background(), id); err == nil {
		t.Error("missing video gave a result instead of falling back")
	}
}

const synJSON = `{
	"__typename": "Tweet",
	"id_str": "1866166734612058449",
	"created_at": "2024-12-09T16:30:05.000Z",
	"text": "Fish &amp; chips &lt;3\nsecond line   with   spaces‮ https://t.co/RealLink1 https://t.co/MediaLnk1",
	"user": {"name": "Jack D", "screen_name": "jack", "profile_image_url_https": "x"},
	"entities": {"media": [{"url": "https://t.co/MediaLnk1"}]},
	"mediaDetails": [
		{"type": "photo", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/1.png"},
		{"type": "photo", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/2.png"},
		{"type": "photo", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/broken.png"},
		{"type": "video", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/3.png"},
		{"type": "photo", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/4.png"},
		{"type": "photo", "url": "https://t.co/MediaLnk1", "media_url_https": "%[1]s/m/5.png"}
	],
	"photos": [{"url": "%[1]s/m/1.png"}],
	"video": {"poster": "%[1]s/m/3.png"},
	"favorite_count": 12
}`

func TestTweetSyndication(t *testing.T) {
	pics := map[string][]byte{}
	for i := 1; i <= 5; i++ {
		pics[fmt.Sprintf("/m/%d.png", i)] = testPNGColor(t, uint8(i))
	}
	var srvURL string
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/tweet-result":
			q := r.URL.Query()
			if q.Get("id") != "1866166734612058449" || q.Get("token") != "4iuqhgzxbmd" {
				t.Errorf("syndication query %q", r.URL.RawQuery)
			}
			jsonHandler(fmt.Sprintf(synJSON, srvURL))(w, r)
		case pics[r.URL.Path] != nil:
			pngHandler(pics[r.URL.Path])(w, r)
		case r.URL.Path == "/m/broken.png":
			htmlPage(w, "<html>nope</html>")
		default:
			t.Errorf("unexpected request %s", r.URL)
			http.NotFound(w, r)
		}
	})
	srvURL = srv.URL
	res, err := providerFetcher(srv).Fetch(context.Background(), "https://twitter.com/jack/status/1866166734612058449/photo/1")
	if err != nil {
		t.Fatal(err)
	}
	wantText := "Fish & chips <3\nsecond line with spaces https://t.co/RealLink1"
	if res.Text != wantText {
		t.Errorf("text %q", res.Text)
	}
	if res.Description != "Fish & chips <3 second line with spaces https://t.co/RealLink1" {
		t.Errorf("description %q", res.Description)
	}
	if res.Author != "Jack D" || res.Handle != "@jack" || res.Title != "Jack D on X" || res.Site != "X" ||
		res.Kind != KindPost || !res.Large || res.Published != "2024-12-09T16:30:05Z" ||
		res.URL != "https://x.com/jack/status/1866166734612058449" || res.Embed != nil {
		t.Errorf("result %+v", res)
	}
	if !bytes.Equal(res.Image, pics["/m/1.png"]) {
		t.Error("main picture is not the first photo")
	}
	// 1, 2, broken (dropped), 3 are the four asked for; 4 and 5 are beyond the limit.
	if len(res.Extra) != 2 || !bytes.Equal(res.Extra[0].Bytes, pics["/m/2.png"]) ||
		!bytes.Equal(res.Extra[1].Bytes, pics["/m/3.png"]) || res.Extra[1].Type != "image/png" {
		t.Errorf("extra: %d pictures", len(res.Extra))
	}
}

func TestTweetExtraLimit(t *testing.T) {
	var srvURL string
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/tweet-result" {
			var media []string
			for i := range 6 {
				media = append(media, fmt.Sprintf(`{"type":"photo","media_url_https":"%s/p/%d.png"}`, srvURL, i))
			}
			jsonHandler(`{"text":"look https://t.co/abc","user":{"name":"A","screen_name":"a"},"created_at":"Wed Mar 21 20:50:14 +0000 2006","mediaDetails":[`+strings.Join(media, ",")+`]}`)(w, r)
			return
		}
		pngHandler(testPNG(t))(w, r)
	})
	srvURL = srv.URL
	res, err := providerFetcher(srv).tweet(context.Background(), "a", "5")
	if err != nil {
		t.Fatal(err)
	}
	if res.Image == nil || len(res.Extra) != maxExtraImages {
		t.Errorf("image %d bytes, %d extra", len(res.Image), len(res.Extra))
	}
	if res.Text != "look" || res.Published != "2006-03-21T20:50:14Z" {
		t.Errorf("text %q, published %q", res.Text, res.Published)
	}
}

func TestTweetFallbackToPublishOEmbed(t *testing.T) {
	var synCalls []string
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/tweet-result":
			synCalls = append(synCalls, r.URL.RawQuery)
			http.NotFound(w, r)
		case "/x/oembed":
			if got := r.URL.Query().Get("url"); got != "https://twitter.com/jack/status/20" {
				t.Errorf("oembed asked for %q", got)
			}
			jsonHandler(`{"author_name":"jack","author_url":"https://twitter.com/jack","html":"<blockquote class=\"twitter-tweet\"><p lang=\"en\" dir=\"ltr\">just setting up my <a href=\"https://t.co/x\">twttr</a> &amp; more<br>line two <a href=\"https://t.co/p\">pic.twitter.com/AbC123</a></p>&mdash; jack (@jack) <a href=\"https://twitter.com/jack/status/20\">March 21, 2006</a></blockquote>\n"}`)(w, r)
		default:
			t.Errorf("unexpected request %s", r.URL)
			http.NotFound(w, r)
		}
	})
	res, err := providerFetcher(srv).Fetch(context.Background(), "https://x.com/jack/status/20")
	if err != nil {
		t.Fatal(err)
	}
	if len(synCalls) != 2 || !strings.Contains(synCalls[0], "token=") || strings.Contains(synCalls[1], "token=") {
		t.Errorf("syndication calls %q", synCalls)
	}
	if res.Text != "just setting up my twttr & more\nline two" || res.Author != "jack" || res.Handle != "@jack" ||
		res.Title != "jack on X" || res.Kind != KindPost || res.Large || res.Image != nil ||
		res.URL != "https://x.com/jack/status/20" {
		t.Errorf("result %+v", res)
	}
}

func TestOEmbedDiscovery(t *testing.T) {
	thumb := testPNGColor(t, 9)
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/video":
			htmlPage(w, `<head><title>Page title</title>
				<link rel="stylesheet" href="/s.css">
				<link rel="Alternate" type="application/json+oembed" href="/oe?u=1&amp;f=json" title="x">
				<link rel="alternate" type="application/json+oembed" href="/second">
				<meta property="og:site_name" content="">
			</head>`)
		case "/oe":
			if r.URL.RawQuery != "u=1&f=json" {
				t.Errorf("oembed query %q", r.URL.RawQuery)
			}
			jsonHandler(`{"type":"video","version":"1.0","title":"Ignored, page has one","author_name":"Some Artist",
				"provider_name":"Vidsite","thumbnail_url":"/thumb.png","width":640,"height":360}`)(w, r)
		case "/thumb.png":
			pngHandler(thumb)(w, r)
		case "/complete":
			htmlPage(w, `<head><meta property="og:title" content="T"><meta property="og:image" content="/thumb.png">
				<link rel="alternate" type="application/json+oembed" href="/never"></head>`)
		case "/bad-json":
			htmlPage(w, `<head><title>Kept</title><link rel="alternate" type="application/json+oembed" href="/junk"></head>`)
		case "/junk":
			jsonHandler(`{"title": 12, "type": ["x"]`)(w, r)
		case "/private":
			htmlPage(w, `<head><title>Private</title><link rel="alternate" type="application/json+oembed" href="http://169.254.169.254/oembed"></head>`)
		default:
			t.Errorf("unexpected request %s", r.URL)
			http.NotFound(w, r)
		}
	})
	f := loopbackFetcher()
	res, err := f.Fetch(context.Background(), srv.URL+"/video")
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "Page title" || res.Author != "Some Artist" || res.Site != "Vidsite" || res.Kind != KindVideo ||
		!res.Large || !bytes.Equal(res.Image, thumb) || res.Embed != nil {
		t.Errorf("result %+v", res)
	}
	res, err = f.Fetch(context.Background(), srv.URL+"/complete")
	if err != nil || res.Title != "T" || res.Image == nil || res.Kind != KindLink {
		t.Errorf("complete page: %+v %v", res, err)
	}
	for _, p := range []string{"/bad-json", "/private"} {
		res, err = f.Fetch(context.Background(), srv.URL+p)
		if err != nil || res.Title == "" || res.Kind != KindLink || res.Large {
			t.Errorf("%s: %+v %v", p, res, err)
		}
	}
}

func TestGenericLargeKindAuthor(t *testing.T) {
	pic := testPNG(t)
	pages := map[string]string{
		"/card":     `<meta name="twitter:card" content="summary_large_image"><meta property="og:image" content="/p.png">`,
		"/wide":     `<meta property="og:image" content="/p.png"><meta property="og:image:width" content="1200">`,
		"/narrow":   `<meta property="og:image" content="/p.png"><meta property="og:image:width" content="300"><meta name="twitter:card" content="summary">`,
		"/noimage":  `<meta name="twitter:card" content="summary_large_image">`,
		"/video":    `<meta property="og:type" content="video.other"><meta property="article:author" content="https://facebook.com/x"><meta name="author" content="Jane Doe">`,
		"/urlonly":  `<meta name="author" content="www.example.com/jane">`,
		"/article":  `<meta property="og:type" content="article"><meta property="article:author" content="Bob">`,
		"/badwidth": `<meta property="og:image" content="/p.png"><meta property="og:image:width" content="wide">`,
	}
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/p.png" {
			pngHandler(pic)(w, r)
			return
		}
		htmlPage(w, "<head><title>t</title>"+pages[r.URL.Path]+"</head>")
	})
	want := map[string]struct {
		large  bool
		kind   string
		author string
	}{
		"/card":     {true, KindLink, ""},
		"/wide":     {true, KindLink, ""},
		"/narrow":   {false, KindLink, ""},
		"/noimage":  {false, KindLink, ""},
		"/video":    {false, KindVideo, "Jane Doe"},
		"/urlonly":  {false, KindLink, ""},
		"/article":  {false, KindLink, "Bob"},
		"/badwidth": {false, KindLink, ""},
	}
	for p, w := range want {
		res, err := loopbackFetcher().Fetch(context.Background(), srv.URL+p)
		if err != nil {
			t.Fatal(err)
		}
		if res.Large != w.large || res.Kind != w.kind || res.Author != w.author {
			t.Errorf("%s: large %v kind %q author %q", p, res.Large, res.Kind, res.Author)
		}
	}
}

// Provider endpoints get exactly the same address rules as the pasted link.
func TestProvidersStrict(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("strict fetcher reached the local server: %s", r.URL)
		jsonHandler(`{"title":"leak"}`)(w, r)
	})
	u, _ := url.Parse(srv.URL)
	for _, base := range []string{srv.URL, "http://localhost:" + u.Port()} {
		f := New()
		f.allowPort = func(string) bool { return true } // only the address rule stands in the way
		f.youtubeOEmbed = base + "/yt/oembed?url=%s"
		f.ytThumb = base + "/vi/%s/%s.jpg"
		f.xSyndication = base + "/tweet-result?id=%s"
		f.xOEmbed = base + "/x/oembed?url=%s"
		if _, err := f.youtube(context.Background(), "dQw4w9WgXcQ"); !errors.Is(err, ErrBlocked) {
			t.Errorf("%s youtube: err %v", base, err)
		}
		if _, err := f.tweet(context.Background(), "jack", "20"); !errors.Is(err, ErrBlocked) {
			t.Errorf("%s tweet: err %v", base, err)
		}
		var v map[string]any
		ou, _ := url.Parse(base + "/oembed")
		if err := f.fetchJSON(context.Background(), ou, maxOEmbedBytes, &v); !errors.Is(err, ErrBlocked) {
			t.Errorf("%s oembed: err %v", base, err)
		}
		if imgs := f.fetchImages(context.Background(), pictureURLs([]string{base + "/a.png"}, 4)); len(imgs) != 0 {
			t.Errorf("%s picture fetched", base)
		}
	}
	// Strict ports too: a provider base on a non-web port is refused before any dial.
	f := loopbackFetcher()
	f.allowPort = standardPort
	f.youtubeOEmbed = srv.URL + "/yt/oembed?url=%s"
	f.ytThumb = srv.URL + "/vi/%s/%s.jpg"
	if _, err := f.youtube(context.Background(), "dQw4w9WgXcQ"); !errors.Is(err, ErrBlocked) {
		t.Errorf("port check: err %v", err)
	}
}

func TestJSONLimits(t *testing.T) {
	big := `{"title":"` + strings.Repeat("a", maxJSONBytes) + `"}`
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/chunked" {
			w.Header().Set("Content-Type", "application/json")
			for off := 0; off < len(big); off += 32 << 10 {
				w.Write([]byte(big[off:min(off+32<<10, len(big))]))
				w.(http.Flusher).Flush()
			}
			return
		}
		jsonHandler(big)(w, r)
	})
	f := loopbackFetcher()
	for _, p := range []string{"/length", "/chunked"} {
		u, _ := url.Parse(srv.URL + p)
		var v map[string]any
		if err := f.fetchJSON(context.Background(), u, maxJSONBytes, &v); err == nil {
			t.Errorf("%s: oversized json accepted", p)
		}
	}
}

func TestCleanTextAndHelpers(t *testing.T) {
	if got := cleanText("  a\t\tb \r\n\n\n\n c‮\x00d  \n", 100); got != "a b\n\nc d" {
		t.Errorf("cleanText %q", got)
	}
	if got := cleanText(strings.Repeat("é", 2000), maxTextRunes); len([]rune(got)) != maxTextRunes {
		t.Errorf("cleanText kept %d runes", len([]rune(got)))
	}
	refs := pictureURLs([]string{
		"https://pbs.twimg.com/media/A.jpg", "https://pbs.twimg.com/media/A.jpg",
		"https://pbs.twimg.com/media/B?format=jpg&name=orig", "javascript:x", "",
		"https://example.com/c.png", "https://example.com/d.png",
	}, 3)
	var got []string
	for _, u := range refs {
		got = append(got, u.String())
	}
	want := []string{
		"https://pbs.twimg.com/media/A.jpg?name=small",
		"https://pbs.twimg.com/media/B?format=jpg&name=small",
		"https://example.com/c.png",
	}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("pictureURLs %q", got)
	}
	if got := stripMediaLinks("hi https://t.co/a https://t.co/b", nil); got != "hi https://t.co/a" {
		t.Errorf("strip without list %q", got)
	}
	if got := stripMediaLinks("hi https://t.co/a", map[string]bool{"https://t.co/b": true}); got != "hi https://t.co/a" {
		t.Errorf("strip kept the wrong link %q", got)
	}
	if got := blockquoteText(`<blockquote><p>a<br/>b &lt;3 <a href="x">link</a></p>tail</blockquote>`); got != "a\nb <3 link" {
		t.Errorf("blockquote %q", got)
	}
	for _, h := range []string{"", "<p", "<p>no end", "<blockquote>none</blockquote>", "<p>x<b</p>"} {
		blockquoteText(h)
	}
	if tweetTime("yesterday") != "" {
		t.Error("bad date accepted")
	}
}
