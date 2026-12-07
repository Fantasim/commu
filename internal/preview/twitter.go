package preview

import (
	"context"
	"errors"
	"fmt"
	"html"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	tweetHosts = map[string]bool{
		"twitter.com":        true,
		"www.twitter.com":    true,
		"mobile.twitter.com": true,
		"x.com":              true,
		"www.x.com":          true,
		"mobile.x.com":       true,
	}
	screenNamePattern = regexp.MustCompile(`^[A-Za-z0-9_]{1,15}$`)
	tweetIDPattern    = regexp.MustCompile(`^[0-9]{1,19}$`)
	// trailingLink is a last word that is a short link, as X appends for attached media.
	trailingLink = regexp.MustCompile(`\s*(?:https?://t\.co/[A-Za-z0-9]+|(?:https?://)?pic\.(?:twitter|x)\.com/[A-Za-z0-9]+)\s*$`)
)

// tweetID returns the account and post ID of an X/Twitter post link:
// /<user>/status/<id> (any suffix such as /photo/1 ignored) or /i/web/status/<id>.
func tweetID(u *url.URL) (user, id string, ok bool) {
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if !tweetHosts[host] {
		return "", "", false
	}
	segs := strings.Split(strings.Trim(u.EscapedPath(), "/"), "/")
	switch {
	case len(segs) >= 3 && (segs[1] == "status" || segs[1] == "statuses") && screenNamePattern.MatchString(segs[0]):
		user, id = segs[0], segs[2]
	case len(segs) >= 4 && segs[0] == "i" && segs[1] == "web" && segs[2] == "status":
		user, id = "i", segs[3]
	default:
		return "", "", false
	}
	if !tweetIDPattern.MatchString(id) {
		return "", "", false
	}
	if _, err := strconv.ParseUint(id, 10, 64); err != nil {
		return "", "", false
	}
	return user, id, true
}

// syndicationToken reproduces the embed widget's token: the JavaScript expression
// ((Number(id) / 1e15) * Math.PI).toString(36) with every "0" and "." removed.
func syndicationToken(id string) string {
	n, err := strconv.ParseFloat(id, 64)
	if err != nil {
		return ""
	}
	s := jsRadixString(n/1e15*math.Pi, 36)
	return strings.NewReplacer("0", "", ".", "").Replace(s)
}

// jsRadixString formats v like JavaScript's Number.prototype.toString(radix) (V8's
// DoubleToRadixCString): fraction digits only up to the double's precision, rounded half
// to even with carry, integer digits beyond 2^53 filled with zeros.
func jsRadixString(v float64, radix int) string {
	const digits = "0123456789abcdefghijklmnopqrstuvwxyz"
	switch {
	case math.IsNaN(v):
		return "NaN"
	case math.IsInf(v, 1):
		return "Infinity"
	case math.IsInf(v, -1):
		return "-Infinity"
	case v == 0:
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	r := float64(radix)
	integer := math.Floor(v)
	fraction := v - integer
	delta := math.Max(0.5*(math.Nextafter(v, math.Inf(1))-v), math.Nextafter(0, 1))
	var frac []byte
	if fraction >= delta {
		frac = append(frac, '.')
		for {
			fraction *= r
			delta *= r
			d := int(fraction)
			frac = append(frac, digits[d])
			fraction -= float64(d)
			if fraction > 0.5 || (fraction == 0.5 && d&1 == 1) {
				if fraction+delta > 1 {
					// Round up, carrying through the digits already written.
					for {
						i := len(frac) - 1
						if i == 0 {
							integer++
							frac = frac[:0]
							break
						}
						c := strings.IndexByte(digits, frac[i])
						if c+1 < radix {
							frac[i] = digits[c+1]
							break
						}
						frac = frac[:i]
					}
					break
				}
			}
			if fraction < delta {
				break
			}
		}
	}
	var intDigits []byte
	for integer/r >= 1<<53 {
		integer /= r
		intDigits = append(intDigits, '0')
	}
	for {
		rem := math.Mod(integer, r)
		intDigits = append(intDigits, digits[int(rem)])
		integer = (integer - rem) / r
		if integer <= 0 {
			break
		}
	}
	var b strings.Builder
	if neg {
		b.WriteByte('-')
	}
	for i := len(intDigits) - 1; i >= 0; i-- {
		b.WriteByte(intDigits[i])
	}
	b.Write(frac)
	return b.String()
}

// synTweet is the part of the syndication answer a preview uses.
type synTweet struct {
	Typename  string `json:"__typename"`
	Text      string `json:"text"`
	FullText  string `json:"full_text"`
	CreatedAt string `json:"created_at"`
	User      struct {
		Name       string `json:"name"`
		ScreenName string `json:"screen_name"`
	} `json:"user"`
	Photos []struct {
		URL string `json:"url"`
	} `json:"photos"`
	MediaDetails []struct {
		Type          string `json:"type"`
		MediaURLHTTPS string `json:"media_url_https"`
		URL           string `json:"url"`
	} `json:"mediaDetails"`
	Video *struct {
		Poster string `json:"poster"`
	} `json:"video"`
	Entities struct {
		Media []struct {
			URL string `json:"url"`
		} `json:"media"`
	} `json:"entities"`
}

// tweet builds a post preview from X's embed syndication data, falling back to the
// publish oEmbed (text only) when that fails.
func (f *Fetcher) tweet(ctx context.Context, user, id string) (*Result, error) {
	res, err := f.tweetSyndication(ctx, id)
	if err == nil {
		return res, nil
	}
	if ctx.Err() != nil {
		return nil, err
	}
	return f.tweetOEmbed(ctx, user, id)
}

func (f *Fetcher) tweetSyndication(ctx context.Context, id string) (*Result, error) {
	base := fmt.Sprintf(f.xSyndication, id)
	var t synTweet
	err := errors.New("preview: no syndication attempt")
	for _, raw := range []string{base + "&token=" + syndicationToken(id), base} {
		u, perr := url.Parse(raw)
		if perr != nil {
			return nil, fmt.Errorf("preview: syndication url: %w", perr)
		}
		t = synTweet{}
		err = f.fetchJSON(ctx, u, maxJSONBytes, &t)
		var se *statusError
		if err == nil || !errors.As(err, &se) {
			break // retry without the token only when the endpoint answered non-200
		}
	}
	if err != nil {
		return nil, err
	}
	if strings.Contains(t.Typename, "Tombstone") {
		return nil, fmt.Errorf("preview: post unavailable")
	}
	text := t.FullText
	if text == "" {
		text = t.Text
	}
	text = html.UnescapeString(text)
	if text == "" && t.User.ScreenName == "" {
		return nil, fmt.Errorf("preview: empty syndication answer")
	}

	// Pictures, in the post's order: photos, then video and GIF posters.
	var refs []string
	mediaLinks := map[string]bool{}
	for _, m := range t.MediaDetails {
		if m.URL != "" {
			mediaLinks[m.URL] = true
		}
		switch m.Type {
		case "photo", "video", "animated_gif":
			refs = append(refs, m.MediaURLHTTPS)
		}
	}
	if len(t.MediaDetails) == 0 {
		for _, p := range t.Photos {
			refs = append(refs, p.URL)
		}
		if t.Video != nil {
			refs = append(refs, t.Video.Poster)
		}
	}
	for _, m := range t.Entities.Media {
		if m.URL != "" {
			mediaLinks[m.URL] = true
		}
	}
	pics := f.fetchImages(ctx, pictureURLs(refs, 1+maxExtraImages))
	if len(pics) > 0 {
		text = stripMediaLinks(text, mediaLinks)
	}

	res := &Result{Site: "X", Kind: KindPost}
	res.Author = clean(t.User.Name, maxSiteRunes)
	if screenNamePattern.MatchString(t.User.ScreenName) {
		res.Handle = "@" + t.User.ScreenName
		res.URL = "https://x.com/" + t.User.ScreenName + "/status/" + id
		if res.Author == "" {
			res.Author = t.User.ScreenName
		}
	} else {
		res.URL = "https://x.com/i/status/" + id
	}
	res.fillPost(text)
	res.Published = tweetTime(t.CreatedAt)
	if len(pics) > 0 {
		res.Image, res.ImageType = pics[0].Bytes, pics[0].Type
		res.Extra = pics[1:]
		if len(res.Extra) == 0 {
			res.Extra = nil
		}
		res.Large = true
	}
	return res, nil
}

// fillPost sets Text, Description and Title of a post from its raw (unescaped) text.
func (r *Result) fillPost(text string) {
	r.Text = cleanText(text, maxTextRunes)
	r.Description = clean(r.Text, maxDescRunes)
	if r.Author != "" {
		r.Title = clean(r.Author+" on X", maxTitleRunes)
	} else {
		r.Title = "Post on X"
	}
}

// tweetOEmbed reads the text of a post from X's publish oEmbed blockquote. No pictures.
func (f *Fetcher) tweetOEmbed(ctx context.Context, user, id string) (*Result, error) {
	page := "https://twitter.com/" + user + "/status/" + id
	u, err := url.Parse(fmt.Sprintf(f.xOEmbed, url.QueryEscape(page)))
	if err != nil {
		return nil, fmt.Errorf("preview: x oembed url: %w", err)
	}
	var o map[string]any
	if err := f.fetchJSON(ctx, u, maxJSONBytes, &o); err != nil {
		return nil, err
	}
	text := trailingLink.ReplaceAllString(blockquoteText(jsonString(o, "html")), "")
	res := &Result{Site: "X", Kind: KindPost, URL: "https://x.com/" + user + "/status/" + id}
	res.Author = clean(jsonString(o, "author_name"), maxSiteRunes)
	if au, err := url.Parse(jsonString(o, "author_url")); err == nil {
		if name := strings.Trim(au.Path, "/"); screenNamePattern.MatchString(name) {
			res.Handle = "@" + name
			res.URL = "https://x.com/" + name + "/status/" + id
		}
	}
	if strings.TrimSpace(text) == "" && res.Author == "" {
		return nil, fmt.Errorf("preview: empty x oembed answer")
	}
	res.fillPost(text)
	return res, nil
}

// pictureURLs turns raw picture references into at most max distinct web URLs, asking
// X's image server for its small size (the client redraws to 600 px anyway).
func pictureURLs(refs []string, max int) []*url.URL {
	var out []*url.URL
	seen := map[string]bool{}
	for _, ref := range refs {
		if len(out) == max {
			break
		}
		ref = strings.TrimSpace(ref)
		if ref == "" || len(ref) > maxURLLen || seen[ref] {
			continue
		}
		seen[ref] = true
		u, err := url.Parse(ref)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			continue
		}
		if strings.EqualFold(u.Hostname(), "pbs.twimg.com") {
			q := u.Query()
			q.Set("name", "small")
			u.RawQuery = q.Encode()
		}
		out = append(out, u)
	}
	return out
}

// stripMediaLinks removes the short links X appends to a post for its attached media.
func stripMediaLinks(text string, links map[string]bool) string {
	for {
		loc := trailingLink.FindStringIndex(text)
		if loc == nil {
			return text
		}
		link := strings.TrimSpace(text[loc[0]:])
		if len(links) > 0 && !links[link] && strings.Contains(link, "t.co/") {
			return text // a real link the author wrote, not the media one
		}
		text = text[:loc[0]]
		if len(links) == 0 {
			return text // only the last link when X did not say which it was
		}
	}
}

// tweetTime converts X's created_at (ISO or the older "Wed Mar 21 20:50:14 +0000 2006")
// to RFC 3339, "" when unreadable.
func tweetTime(s string) string {
	for _, layout := range []string{time.RFC3339Nano, time.RubyDate} {
		if t, err := time.Parse(layout, strings.TrimSpace(s)); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return ""
}

// blockquoteText extracts the text of the first <p> of an embed blockquote: <br> become
// line breaks, other tags are dropped, entities unescaped.
func blockquoteText(h string) string {
	if len(h) > maxJSONBytes {
		return ""
	}
	lower := strings.ToLower(h)
	start := strings.Index(lower, "<p")
	if start < 0 {
		return ""
	}
	open := strings.IndexByte(lower[start:], '>')
	if open < 0 {
		return ""
	}
	start += open + 1
	end := strings.Index(lower[start:], "</p>")
	if end < 0 {
		return ""
	}
	inner, lowerInner := h[start:start+end], lower[start:start+end]
	var b strings.Builder
	for i := 0; i < len(inner); {
		if inner[i] != '<' {
			j := strings.IndexByte(inner[i:], '<')
			if j < 0 {
				j = len(inner) - i
			}
			b.WriteString(inner[i : i+j])
			i += j
			continue
		}
		j := strings.IndexByte(inner[i:], '>')
		if j < 0 {
			break
		}
		if name, _ := tagName([]byte(lowerInner), i+1); string(name) == "br" {
			b.WriteByte('\n')
		}
		i += j + 1
	}
	return html.UnescapeString(b.String())
}
