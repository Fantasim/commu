package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"commu/internal/gifs"
)

// handleGifs lists trending GIFs or searches them (PROTOCOL.md 4.6). The server asks GIPHY, so GIPHY never sees
// who searched; the answer holds no GIPHY address, pictures come from handleGifMedia.
func (s *Server) handleGifs(w http.ResponseWriter, r *http.Request) {
	if s.gifs == nil {
		apiError(w, http.StatusNotFound, "gifs_off", "GIFs are not set up on this server.")
		return
	}
	if !s.gifBudget(w, r) {
		return
	}
	q := r.URL.Query().Get("q")
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	list, next, err := s.gifs.List(ctx, q, offset)
	if errors.Is(err, gifs.ErrBusy) {
		apiError(w, http.StatusServiceUnavailable, "gifs_busy", "GIFs are resting. Try again in a few minutes.")
		return
	}
	if err != nil {
		s.log.Warn("gif list", "err", err)
		apiError(w, http.StatusBadGateway, "gifs_down", "GIFs cannot be loaded right now.")
		return
	}
	if list == nil {
		list = []gifs.GIF{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"gifs": list, "next": next})
}

// handleGifMedia serves the picker preview (WebP) or the MP4 the sender locks and sends, fetched from GIPHY's media
// hosts only, for ids this server listed.
func (s *Server) handleGifMedia(w http.ResponseWriter, r *http.Request) {
	if s.gifs == nil {
		apiError(w, http.StatusNotFound, "gifs_off", "GIFs are not set up on this server.")
		return
	}
	id := r.PathValue("gid")
	if !gifs.ValidID(id) {
		apiError(w, http.StatusNotFound, "not_found", "No such GIF.")
		return
	}
	if !s.gifBudget(w, r) {
		return
	}
	video := strings.HasSuffix(r.URL.Path, "/video")
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var b []byte
	var err error
	if video {
		b, err = s.gifs.Video(ctx, id)
	} else {
		b, err = s.gifs.Preview(ctx, id)
	}
	if errors.Is(err, gifs.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "No such GIF.")
		return
	}
	if err != nil {
		s.log.Warn("gif media", "err", err)
		apiError(w, http.StatusBadGateway, "gifs_down", "This GIF cannot be loaded right now.")
		return
	}
	h := w.Header()
	if video {
		h.Set("Content-Type", "video/mp4")
		h.Set("Cache-Control", "no-store")
	} else {
		h.Set("Content-Type", "image/webp")
		h.Set("Cache-Control", "private, max-age=86400")
	}
	h.Set("Content-Length", strconv.Itoa(len(b)))
	_, _ = w.Write(b)
}

// gifBudget: generous per member (a picker scroll loads many previews), only to stop a runaway client.
func (s *Server) gifBudget(w http.ResponseWriter, r *http.Request) bool {
	key := "gif:" + strconv.FormatInt(sessionOf(r).UserID, 10)
	if s.gifLim.Blocked(key) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many GIFs for now. Please wait a little.")
		return false
	}
	s.gifLim.Fail(key)
	return true
}
