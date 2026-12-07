// Package preview fetches a web page on behalf of a member and extracts a link preview
// (title, description, site name, picture). Every request goes through a client that
// only reaches public addresses on the standard web ports, checked when the socket is
// dialled, so a link cannot make the server talk to itself or its private network.
package preview

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxURLLen      = 2048
	maxHTMLBytes   = 512 << 10
	maxImageBytes  = 2 << 20
	maxRedirects   = 3
	fetchTimeout   = 8 * time.Second
	imageTimeout   = 4 * time.Second
	dialTimeout    = 3 * time.Second
	tlsTimeout     = 4 * time.Second
	headerTimeout  = 5 * time.Second
	maxTitleRunes  = 200
	maxDescRunes   = 300
	maxSiteRunes   = 100
	userAgent      = "Mozilla/5.0 (compatible; CommuPreview/1.0)"
	acceptHTML     = "text/html,application/xhtml+xml"
	acceptImage    = "image/jpeg,image/png,image/gif,image/webp"
	maxHeaderBytes = 64 << 10
	maxJSONBytes   = 512 << 10
	maxOEmbedBytes = 256 << 10
	jsonTimeout    = 4 * time.Second
	maxTextRunes   = 1000
	maxExtraImages = 3
	largeMinWidth  = 600
	acceptJSON     = "application/json"
)

// Kinds of preview.
const (
	KindLink  = "link"
	KindVideo = "video"
	KindPost  = "post"
)

// Result is a link preview. Strings are plain text (entities decoded, whitespace
// collapsed, trimmed); the caller still escapes them when rendering.
type Result struct {
	URL         string // final URL after redirects, or the provider's canonical URL
	Title       string
	Description string
	Site        string // og:site_name / provider name, else the host
	Image       []byte // main picture; nil when none or when it failed
	ImageType   string // e.g. "image/jpeg"
	Kind        string // KindLink (default), KindVideo or KindPost
	Large       bool   // show the main picture big; only ever true when Image is set
	Author      string // channel name, account display name, article author
	Handle      string // e.g. "@jack" for X; empty otherwise
	Text        string // full post text for X (newlines kept, at most 1000 runes); empty otherwise
	Published   string // RFC 3339 date when known (posts), else ""
	Extra       []Image
	Embed       *Embed // a playable video the client may embed on tap; nil otherwise
}

// Image is an extra picture, checked exactly like Result.Image.
type Image struct {
	Bytes []byte
	Type  string // e.g. "image/jpeg"
}

// Embed names a video the client may play in place. Provider is "youtube" only for now,
// and ID then always matches ^[A-Za-z0-9_-]{11}$.
type Embed struct {
	Provider string
	ID       string
}

var (
	// ErrBlocked means the URL, a redirect target or a resolved address is not allowed.
	ErrBlocked = errors.New("preview: address not allowed")
	// ErrNotHTML means the link does not point to an HTML page.
	ErrNotHTML = errors.New("preview: not an html page")
)

var imageTypes = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/gif":  true,
	"image/webp": true,
}

// Fetcher fetches previews. It is safe for concurrent use.
type Fetcher struct {
	client       *http.Client
	allowIP      func(net.IP) bool // strict publicIP in production; tests allow loopback
	allowPort    func(string) bool // 80 and 443 in production; tests allow httptest ports
	timeout      time.Duration     // whole Fetch
	imageTimeout time.Duration     // image fetch, within the Fetch budget
	jsonTimeout  time.Duration     // one provider JSON request, within the Fetch budget

	// Provider endpoints (fmt formats), overridable by tests. Every request to them
	// still goes through the same safe client.
	youtubeOEmbed string // %s: query-escaped watch URL
	ytThumb       string // %s: video ID, %s: picture name (hqdefault, maxresdefault)
	xSyndication  string // %s: tweet ID; "&token=..." is appended
	xOEmbed       string // %s: query-escaped tweet URL
}

// New returns a Fetcher with production settings.
func New() *Fetcher {
	f := &Fetcher{
		allowIP:      publicIP,
		allowPort:    standardPort,
		timeout:      fetchTimeout,
		imageTimeout: imageTimeout,
		jsonTimeout:  jsonTimeout,

		youtubeOEmbed: "https://www.youtube.com/oembed?url=%s&format=json",
		ytThumb:       "https://i.ytimg.com/vi/%s/%s.jpg",
		xSyndication:  "https://cdn.syndication.twimg.com/tweet-result?id=%s&lang=en",
		xOEmbed:       "https://publish.twitter.com/oembed?url=%s&omit_script=1&dnt=true",
	}
	dialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
		Control:   f.control,
	}
	transport := &http.Transport{
		Proxy:                  nil,
		DialContext:            dialer.DialContext,
		ForceAttemptHTTP2:      true,
		TLSHandshakeTimeout:    tlsTimeout,
		ResponseHeaderTimeout:  headerTimeout,
		ExpectContinueTimeout:  time.Second,
		MaxResponseHeaderBytes: maxHeaderBytes,
		MaxIdleConns:           16,
		MaxIdleConnsPerHost:    2,
		IdleConnTimeout:        30 * time.Second,
	}
	f.client = &http.Client{
		Transport:     transport,
		CheckRedirect: f.checkRedirect,
		// No Jar: cookies are never stored nor sent.
	}
	return f
}

func (f *Fetcher) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) > maxRedirects {
		return fmt.Errorf("preview: more than %d redirects", maxRedirects)
	}
	if err := f.checkURL(req.URL); err != nil {
		return fmt.Errorf("preview: redirect: %w", err)
	}
	req.Header.Del("Cookie")
	req.Header.Del("Authorization")
	return nil
}

// Fetch downloads rawURL and returns its preview. YouTube videos and X posts are read from
// those services' public embed data; any other page (or a provider failure) from its own
// <head>, completed by its oEmbed JSON when needed. Failing to get a picture never fails
// the preview; it only leaves Image nil or drops it from Extra. Everything, providers
// included, goes through the same address-checked client within one time budget.
func (f *Fetcher) Fetch(ctx context.Context, rawURL string) (*Result, error) {
	rawURL = strings.TrimSpace(rawURL)
	if len(rawURL) > maxURLLen {
		return nil, fmt.Errorf("preview: url longer than %d characters: %w", maxURLLen, ErrBlocked)
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("preview: invalid url: %w: %w", ErrBlocked, err)
	}
	if err := f.checkURL(u); err != nil {
		return nil, fmt.Errorf("preview: %w", err)
	}
	u.Fragment, u.RawFragment = "", ""

	ctx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	// Known providers first; any failure falls back to the page itself.
	if id, ok := youtubeID(u); ok {
		if res, err := f.youtube(ctx, id); err == nil {
			return finish(res), nil
		}
	}
	if user, id, ok := tweetID(u); ok {
		if res, err := f.tweet(ctx, user, id); err == nil {
			return finish(res), nil
		}
	}
	res, err := f.generic(ctx, u)
	if err != nil {
		return nil, err
	}
	return finish(res), nil
}

// finish applies the rules every result follows.
func finish(res *Result) *Result {
	if res.Kind == "" {
		res.Kind = KindLink
	}
	if res.Image == nil {
		res.ImageType = ""
		res.Large = false
	}
	return res
}

// generic builds the preview from the page's own <head>, completed by its oEmbed JSON
// when the page lacks og:title or og:image.
func (f *Fetcher) generic(ctx context.Context, u *url.URL) (*Result, error) {
	doc, final, err := f.fetchPage(ctx, u)
	if err != nil {
		return nil, err
	}
	h := scanHead(doc)
	res := &Result{
		URL:         final.String(),
		Title:       h.first(maxTitleRunes, "og:title", "twitter:title", "<title>"),
		Description: h.first(maxDescRunes, "og:description", "twitter:description", "description"),
		Site:        h.first(maxSiteRunes, "og:site_name"),
		Kind:        KindLink,
	}
	ownSite := res.Site != ""
	if res.Site == "" {
		res.Site = final.Hostname()
	}
	if strings.HasPrefix(strings.ToLower(h.first(maxSiteRunes, "og:type")), "video") {
		res.Kind = KindVideo
	}
	if strings.EqualFold(h.first(maxSiteRunes, "twitter:card"), "summary_large_image") {
		res.Large = true
	}
	if w, err := strconv.Atoi(h.first(maxSiteRunes, "og:image:width")); err == nil && w >= largeMinWidth {
		res.Large = true
	}
	for _, k := range []string{"article:author", "author"} {
		if a := h.first(maxSiteRunes, k); a != "" && !looksLikeURL(a) {
			res.Author = a
			break
		}
	}

	var imgRef *url.URL
	if ref := h.imageURL(); ref != "" {
		imgRef, _ = final.Parse(ref)
	}
	if ref := h.oembedURL(); ref != "" && (h.first(maxTitleRunes, "og:title") == "" || h.imageURL() == "") {
		if ou, err := final.Parse(ref); err == nil {
			thumb := f.discoveredOEmbed(ctx, ou, res, ownSite)
			if imgRef == nil {
				imgRef = thumb
			}
		}
	}
	if imgRef != nil {
		res.Image, res.ImageType = f.fetchImage(ctx, imgRef)
	}
	return res, nil
}

// discoveredOEmbed fills what the page left empty from its oEmbed JSON and returns the
// thumbnail it names, if any. Failures leave res as it was.
func (f *Fetcher) discoveredOEmbed(ctx context.Context, u *url.URL, res *Result, ownSite bool) *url.URL {
	var o map[string]any
	if err := f.fetchJSON(ctx, u, maxOEmbedBytes, &o); err != nil {
		return nil
	}
	if res.Title == "" {
		res.Title = clean(jsonString(o, "title"), maxTitleRunes)
	}
	if res.Author == "" {
		if a := clean(jsonString(o, "author_name"), maxSiteRunes); !looksLikeURL(a) {
			res.Author = a
		}
	}
	if p := clean(jsonString(o, "provider_name"), maxSiteRunes); p != "" && !ownSite {
		res.Site = p
	}
	ref := jsonString(o, "thumbnail_url")
	switch strings.ToLower(jsonString(o, "type")) {
	case "video":
		res.Kind, res.Large = KindVideo, true
	case "photo":
		if s := jsonString(o, "url"); s != "" {
			ref = s
		}
		res.Large = true
	}
	if ref == "" || len(ref) > maxURLLen {
		return nil
	}
	t, err := u.Parse(strings.TrimSpace(ref))
	if err != nil {
		return nil
	}
	return t
}

// looksLikeURL tells author fields that are profile links from real names.
func looksLikeURL(s string) bool {
	l := strings.ToLower(s)
	return strings.Contains(l, "://") || strings.HasPrefix(l, "www.")
}

// jsonString returns a string field of a decoded JSON object, "" when absent or not a string.
func jsonString(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

// statusError is a provider answering something other than 200.
type statusError struct{ code int }

func (e *statusError) Error() string {
	return fmt.Sprintf("preview: provider answered status %d", e.code)
}

// fetchJSON gets a JSON document of at most limit bytes through the safe client and
// decodes it into v.
func (f *Fetcher) fetchJSON(ctx context.Context, u *url.URL, limit int64, v any) error {
	if err := f.checkURL(u); err != nil {
		return fmt.Errorf("preview: json: %w", err)
	}
	u.Fragment, u.RawFragment = "", ""
	ctx, cancel := context.WithTimeout(ctx, f.jsonTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return fmt.Errorf("preview: build json request: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", acceptJSON)
	resp, err := f.client.Do(req)
	if err != nil {
		return fmt.Errorf("preview: fetch json: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &statusError{code: resp.StatusCode}
	}
	if resp.ContentLength > limit {
		return fmt.Errorf("preview: json of %d bytes is too large", resp.ContentLength)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return fmt.Errorf("preview: read json: %w", err)
	}
	if int64(len(data)) > limit {
		return fmt.Errorf("preview: json larger than %d bytes", limit)
	}
	if err := json.Unmarshal(data, v); err != nil {
		return fmt.Errorf("preview: decode json: %w", err)
	}
	return nil
}

// fetchImages gets several pictures in parallel and keeps, in order, those that passed.
func (f *Fetcher) fetchImages(ctx context.Context, refs []*url.URL) []Image {
	got := make([]Image, len(refs))
	var wg sync.WaitGroup
	for i, u := range refs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got[i].Bytes, got[i].Type = f.fetchImage(ctx, u)
		}()
	}
	wg.Wait()
	out := got[:0]
	for _, img := range got {
		if img.Bytes != nil {
			out = append(out, img)
		}
	}
	return out
}

// fetchPage gets the HTML page and returns at most maxHTMLBytes of it with the final URL.
func (f *Fetcher) fetchPage(ctx context.Context, u *url.URL) ([]byte, *url.URL, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, nil, fmt.Errorf("preview: build request: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", acceptHTML)
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("preview: fetch page: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, nil, fmt.Errorf("preview: page answered status %d", resp.StatusCode)
	}
	mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || (mt != "text/html" && mt != "application/xhtml+xml") {
		return nil, nil, fmt.Errorf("preview: content type %q: %w", mt, ErrNotHTML)
	}
	doc, err := io.ReadAll(io.LimitReader(resp.Body, maxHTMLBytes))
	if err != nil {
		return nil, nil, fmt.Errorf("preview: read page: %w", err)
	}
	return doc, resp.Request.URL, nil
}

// fetchImage gets the preview picture through the same safe client. Any problem gives
// (nil, ""): the preview is kept without a picture.
func (f *Fetcher) fetchImage(ctx context.Context, u *url.URL) ([]byte, string) {
	if f.checkURL(u) != nil {
		return nil, ""
	}
	u.Fragment, u.RawFragment = "", ""
	ctx, cancel := context.WithTimeout(ctx, f.imageTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, ""
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", acceptImage)
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.ContentLength > maxImageBytes {
		return nil, ""
	}
	mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || !imageTypes[mt] {
		return nil, ""
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxImageBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxImageBytes {
		return nil, ""
	}
	sniffed := http.DetectContentType(data)
	if !imageTypes[sniffed] {
		return nil, ""
	}
	return data, sniffed
}
