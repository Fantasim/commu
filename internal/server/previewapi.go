package server

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"

	"commu/internal/preview"
)

// handlePreview fetches a link preview for the sender's browser (PROTOCOL.md 4.2). The server learns the link,
// never the message it goes into. 60 per hour per member; the fetcher refuses private addresses (no SSRF).
func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	key := "preview:" + strconv.FormatInt(sessionOf(r).UserID, 10)
	if s.prevLim.Blocked(key) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many link previews. Please wait a little.")
		return
	}
	s.prevLim.Fail(key) // counts every request, not only failures
	raw := r.URL.Query().Get("url")
	if raw == "" || len(raw) > 2048 {
		apiError(w, http.StatusBadRequest, "bad_link", "That link does not look right.")
		return
	}
	res, err := s.preview.Fetch(r.Context(), raw)
	if errors.Is(err, preview.ErrBlocked) {
		apiError(w, http.StatusBadRequest, "bad_link", "That link cannot be previewed.")
		return
	}
	if err != nil {
		apiError(w, http.StatusUnprocessableEntity, "no_preview", "No preview for that link.")
		return
	}
	out := map[string]string{"url": res.URL, "title": res.Title, "description": res.Description, "site": res.Site}
	if len(res.Image) > 0 {
		out["image"] = base64.StdEncoding.EncodeToString(res.Image)
		out["image_type"] = res.ImageType
	}
	writeJSON(w, http.StatusOK, out)
}
