package preview

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
)

// ytIDPattern is the only shape a YouTube video ID may have.
var ytIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

var youtubeHosts = map[string]bool{
	"youtube.com":              true,
	"www.youtube.com":          true,
	"m.youtube.com":            true,
	"music.youtube.com":        true,
	"youtube-nocookie.com":     true,
	"www.youtube-nocookie.com": true,
}

// youtubeID returns the video ID of a YouTube link: /watch?v=ID, /shorts/ID, /live/ID,
// /embed/ID, /v/ID, or youtu.be/ID. Anything else is not a video link.
func youtubeID(u *url.URL) (string, bool) {
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	segs := strings.Split(strings.Trim(u.EscapedPath(), "/"), "/")
	var id string
	switch {
	case host == "youtu.be":
		if len(segs) != 1 {
			return "", false
		}
		id = segs[0]
	case youtubeHosts[host]:
		switch {
		case len(segs) == 1 && segs[0] == "watch":
			id = u.Query().Get("v")
		case len(segs) == 2 && (segs[0] == "shorts" || segs[0] == "live" || segs[0] == "embed" || segs[0] == "v"):
			id = segs[1]
		default:
			return "", false
		}
	default:
		return "", false
	}
	if !ytIDPattern.MatchString(id) || id == "videoseries" {
		return "", false
	}
	return id, true
}

// youtube builds a video preview from YouTube's oEmbed answer and thumbnail, never from
// the watch page (servers get a consent page there).
func (f *Fetcher) youtube(ctx context.Context, id string) (*Result, error) {
	watch := "https://www.youtube.com/watch?v=" + id
	oe, err := url.Parse(fmt.Sprintf(f.youtubeOEmbed, url.QueryEscape(watch)))
	if err != nil {
		return nil, fmt.Errorf("preview: youtube oembed url: %w", err)
	}
	var thumbs []*url.URL
	for _, name := range []string{"maxresdefault", "hqdefault"} {
		t, err := url.Parse(fmt.Sprintf(f.ytThumb, id, name))
		if err != nil {
			return nil, fmt.Errorf("preview: youtube thumbnail url: %w", err)
		}
		thumbs = append(thumbs, t)
	}

	var (
		wg   sync.WaitGroup
		o    map[string]any
		oErr error
		pics []Image
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		oErr = f.fetchJSON(ctx, oe, maxJSONBytes, &o)
	}()
	go func() {
		defer wg.Done()
		pics = f.fetchImages(ctx, thumbs) // maxres first when it exists, hqdefault always does
	}()
	wg.Wait()

	res := &Result{
		URL:   watch,
		Site:  "YouTube",
		Kind:  KindVideo,
		Large: true,
		Embed: &Embed{Provider: "youtube", ID: id},
	}
	if len(pics) > 0 {
		res.Image, res.ImageType = pics[0].Bytes, pics[0].Type
	}
	var se *statusError
	switch {
	case oErr == nil:
		res.Title = clean(jsonString(o, "title"), maxTitleRunes)
		res.Author = clean(jsonString(o, "author_name"), maxSiteRunes)
	case errors.As(oErr, &se) && (se.code == http.StatusUnauthorized || se.code == http.StatusForbidden) && res.Image != nil:
		// The video exists but its owner turned embedding off: keep the picture, no player.
		res.Embed = nil
	default:
		return nil, oErr
	}
	return res, nil
}
