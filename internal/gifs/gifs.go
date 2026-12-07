// Package gifs searches GIPHY for the GIF picker (PROTOCOL.md 4.6). Only the server talks to GIPHY: browsers get
// the results and the pictures from Commu, so GIPHY never learns who searched, and a friend's phone never contacts
// it at all (the chosen GIF is locked and sent like a photo).
//
// A GIPHY beta key allows about 100 API calls an hour, so results are cached (trending 30 minutes, a search 6 hours)
// and the package keeps its own count, refusing with ErrBusy before GIPHY would. Pictures come from GIPHY's media
// hosts, which do not count against that limit.
package gifs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ErrBusy means the hourly GIPHY budget is spent (or GIPHY said so): try again in a few minutes.
var ErrBusy = errors.New("gifs: busy")

// ErrNotFound means the GIF id is not one this server has listed recently.
var ErrNotFound = errors.New("gifs: not found")

const (
	PageSize    = 24
	MaxOffset   = 120
	trendingTTL = 30 * time.Minute
	searchTTL   = 6 * time.Hour
	maxLists    = 400
	maxItems    = 6000
	maxPreview  = 2 << 20  // bytes
	maxVideo    = 6 << 20  // bytes
	previewMem  = 48 << 20 // bytes of previews kept in memory
)

// GIF is one result, as the browser sees it: no GIPHY address.
type GIF struct {
	ID    string `json:"id"`
	W     int    `json:"w"`
	H     int    `json:"h"`
	Title string `json:"title,omitempty"`
}

type item struct {
	GIF
	preview string // small animated WebP for the picker
	video   string // MP4 that is sent
}

type list struct {
	gifs []GIF
	next int // 0 = no more
	exp  time.Time
}

// Client talks to the GIPHY API.
type Client struct {
	key    string
	base   string
	budget int // API calls allowed per hour
	http   *http.Client
	allow  func(*url.URL) bool // media hosts the server may fetch

	mu       sync.Mutex
	calls    []time.Time
	pausedTo time.Time
	lists    map[string]*list
	items    map[string]*item
	prev     map[string][]byte
	prevSize int
	prevAge  []string // insertion order, for eviction
}

// New returns nil when key is empty: GIFs are then off.
func New(key string) *Client {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	c := &Client{
		key:    strings.TrimSpace(key),
		base:   "https://api.giphy.com/v1/gifs/",
		budget: 90,
		allow:  allowedMedia,
		lists:  map[string]*list{},
		items:  map[string]*item{},
		prev:   map[string][]byte{},
	}
	c.http = &http.Client{Timeout: 10 * time.Second, CheckRedirect: c.checkRedirect}
	return c
}

func (c *Client) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) > 3 || (req.URL.Host != "api.giphy.com" && !c.allow(req.URL)) {
		return errors.New("gifs: redirect refused")
	}
	return nil
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9]{4,40}$`)

// ValidID reports whether s looks like a GIPHY id.
func ValidID(s string) bool { return idRe.MatchString(s) }

// allowedMedia keeps the server to GIPHY's own media hosts (no fetching of anything else).
func allowedMedia(u *url.URL) bool {
	if u == nil || u.Scheme != "https" || u.User != nil || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "i.giphy.com" || h == "media.giphy.com" || mediaHostRe.MatchString(h)
}

var mediaHostRe = regexp.MustCompile(`^media[0-9]\.giphy\.com$`)

// NormQuery lowercases and tidies a search so equal searches share a cache entry.
func NormQuery(q string) string {
	q = strings.ToLower(strings.Join(strings.Fields(q), " "))
	if len([]rune(q)) > 50 {
		q = string([]rune(q)[:50])
	}
	return q
}

func (c *Client) spend(now time.Time) error {
	if now.Before(c.pausedTo) {
		return ErrBusy
	}
	keep := c.calls[:0]
	for _, t := range c.calls {
		if now.Sub(t) < time.Hour {
			keep = append(keep, t)
		}
	}
	c.calls = keep
	if len(c.calls) >= c.budget {
		return ErrBusy
	}
	c.calls = append(c.calls, now)
	return nil
}

// List returns trending GIFs (q == "") or a search, from offset. next is the next offset, 0 when there is no more.
func (c *Client) List(ctx context.Context, q string, offset int) ([]GIF, int, error) {
	q = NormQuery(q)
	if offset < 0 || offset > MaxOffset {
		return nil, 0, nil
	}
	key := q + "\x00" + strconv.Itoa(offset)
	now := time.Now()
	c.mu.Lock()
	if l, ok := c.lists[key]; ok && now.Before(l.exp) {
		c.mu.Unlock()
		return l.gifs, l.next, nil
	}
	if err := c.spend(now); err != nil {
		c.mu.Unlock()
		return nil, 0, err
	}
	c.mu.Unlock()

	v := url.Values{}
	v.Set("api_key", c.key)
	v.Set("limit", strconv.Itoa(PageSize))
	v.Set("offset", strconv.Itoa(offset))
	v.Set("rating", "pg")
	v.Set("bundle", "messaging_non_clips")
	endpoint := c.base + "trending"
	ttl := trendingTTL
	if q != "" {
		endpoint = c.base + "search"
		v.Set("q", q)
		ttl = searchTTL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?"+v.Encode(), nil)
	if err != nil {
		return nil, 0, fmt.Errorf("gifs request: %w", err)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, 0, fmt.Errorf("gifs call: %w", errors.Unwrap(err)) // never the URL: it holds the key
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		c.mu.Lock()
		c.pausedTo = time.Now().Add(10 * time.Minute)
		c.mu.Unlock()
		return nil, 0, ErrBusy
	}
	if resp.StatusCode != http.StatusOK {
		return nil, 0, fmt.Errorf("gifs: giphy answered %d", resp.StatusCode)
	}
	var body struct {
		Data []struct {
			ID     string `json:"id"`
			Title  string `json:"title"`
			Alt    string `json:"alt_text"`
			Images map[string]struct {
				W    string `json:"width"`
				H    string `json:"height"`
				MP4  string `json:"mp4"`
				MP4S string `json:"mp4_size"`
				WebP string `json:"webp"`
			} `json:"images"`
		} `json:"data"`
		Pagination struct {
			Total  int `json:"total_count"`
			Count  int `json:"count"`
			Offset int `json:"offset"`
		} `json:"pagination"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&body); err != nil {
		return nil, 0, fmt.Errorf("gifs decode: %w", err)
	}
	out := make([]GIF, 0, len(body.Data))
	fresh := make([]*item, 0, len(body.Data))
	for _, d := range body.Data {
		if !ValidID(d.ID) {
			continue
		}
		small, okS := d.Images["fixed_width_downsampled"]
		if !okS || small.WebP == "" {
			small, okS = d.Images["fixed_width"]
		}
		orig := d.Images["original"]
		video := orig.MP4
		if n, _ := strconv.Atoi(orig.MP4S); video == "" || n > maxVideo/2 {
			video = d.Images["fixed_width"].MP4
		}
		w, _ := strconv.Atoi(small.W)
		h, _ := strconv.Atoi(small.H)
		pu, err1 := url.Parse(small.WebP)
		vu, err2 := url.Parse(video)
		if !okS || err1 != nil || err2 != nil || !c.allow(pu) || !c.allow(vu) || w <= 0 || h <= 0 {
			continue
		}
		title := d.Alt
		if title == "" {
			title = d.Title
		}
		if r := []rune(title); len(r) > 80 {
			title = string(r[:80])
		}
		g := GIF{ID: d.ID, W: w, H: h, Title: title}
		out = append(out, g)
		fresh = append(fresh, &item{GIF: g, preview: pu.String(), video: vu.String()})
	}
	next := offset + body.Pagination.Count
	if body.Pagination.Count == 0 || next >= body.Pagination.Total || next > MaxOffset {
		next = 0
	}
	c.mu.Lock()
	if len(c.lists) >= maxLists {
		c.lists = map[string]*list{}
	}
	c.lists[key] = &list{gifs: out, next: next, exp: time.Now().Add(ttl)}
	if len(c.items) >= maxItems {
		c.items = map[string]*item{}
	}
	for _, it := range fresh {
		c.items[it.ID] = it
	}
	c.mu.Unlock()
	return out, next, nil
}

func (c *Client) lookup(id string) (*item, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	it, ok := c.items[id]
	if !ok {
		return nil, ErrNotFound
	}
	return it, nil
}

// Preview returns the small animated WebP of a listed GIF (kept in memory).
func (c *Client) Preview(ctx context.Context, id string) ([]byte, error) {
	c.mu.Lock()
	if b, ok := c.prev[id]; ok {
		c.mu.Unlock()
		return b, nil
	}
	c.mu.Unlock()
	it, err := c.lookup(id)
	if err != nil {
		return nil, err
	}
	b, err := c.media(ctx, it.preview, maxPreview)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if _, ok := c.prev[id]; !ok {
		c.prev[id] = b
		c.prevSize += len(b)
		c.prevAge = append(c.prevAge, id)
		for c.prevSize > previewMem && len(c.prevAge) > 0 {
			old := c.prevAge[0]
			c.prevAge = c.prevAge[1:]
			c.prevSize -= len(c.prev[old])
			delete(c.prev, old)
		}
	}
	c.mu.Unlock()
	return b, nil
}

// Video returns the MP4 of a listed GIF, for the sender's browser to lock and send.
func (c *Client) Video(ctx context.Context, id string) ([]byte, error) {
	it, err := c.lookup(id)
	if err != nil {
		return nil, err
	}
	return c.media(ctx, it.video, maxVideo)
}

func (c *Client) media(ctx context.Context, raw string, limit int64) ([]byte, error) {
	u, err := url.Parse(raw)
	if err != nil || !c.allow(u) {
		return nil, ErrNotFound
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("gifs media request: %w", err)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("gifs media: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("gifs media: status %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("gifs media read: %w", err)
	}
	if int64(len(b)) > limit {
		return nil, errors.New("gifs media: too big")
	}
	return b, nil
}
