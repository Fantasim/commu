// Package preview fetches a web page on behalf of a member and extracts a link preview
// (title, description, site name, picture). Every request goes through a client that
// only reaches public addresses on the standard web ports, checked when the socket is
// dialled, so a link cannot make the server talk to itself or its private network.
package preview

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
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
)

// Result is a link preview. Strings are plain text (entities decoded, whitespace
// collapsed, trimmed); the caller still escapes them when rendering.
type Result struct {
	URL         string // final URL after redirects
	Title       string
	Description string
	Site        string // og:site_name, else the host
	Image       []byte // nil when none or when it failed
	ImageType   string // e.g. "image/jpeg"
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
}

// New returns a Fetcher with production settings.
func New() *Fetcher {
	f := &Fetcher{
		allowIP:      publicIP,
		allowPort:    standardPort,
		timeout:      fetchTimeout,
		imageTimeout: imageTimeout,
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

// Fetch downloads rawURL and returns its preview. Failing to get the picture never fails
// the preview; it only leaves Image nil.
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
	}
	if res.Site == "" {
		res.Site = final.Hostname()
	}
	if ref := h.imageURL(); ref != "" {
		if img, err := final.Parse(ref); err == nil {
			res.Image, res.ImageType = f.fetchImage(ctx, img)
		}
	}
	return res, nil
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
