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
	type pic struct {
		Image string `json:"image"`
		Type  string `json:"image_type"`
	}
	out := struct {
		URL         string            `json:"url"`
		Title       string            `json:"title"`
		Description string            `json:"description"`
		Site        string            `json:"site"`
		Image       string            `json:"image,omitempty"`
		ImageType   string            `json:"image_type,omitempty"`
		Kind        string            `json:"kind"`
		Large       bool              `json:"large"`
		Author      string            `json:"author,omitempty"`
		Handle      string            `json:"handle,omitempty"`
		Text        string            `json:"text,omitempty"`
		Published   string            `json:"published,omitempty"`
		Extra       []pic             `json:"extra,omitempty"`
		Embed       map[string]string `json:"embed,omitempty"`
	}{URL: res.URL, Title: res.Title, Description: res.Description, Site: res.Site, Kind: res.Kind, Large: res.Large,
		Author: res.Author, Handle: res.Handle, Text: res.Text, Published: res.Published}
	if len(res.Image) > 0 {
		out.Image, out.ImageType = base64.StdEncoding.EncodeToString(res.Image), res.ImageType
	}
	for _, x := range res.Extra {
		out.Extra = append(out.Extra, pic{base64.StdEncoding.EncodeToString(x.Bytes), x.Type})
	}
	if res.Embed != nil && res.Embed.Provider == "youtube" {
		out.Embed = map[string]string{"provider": "youtube", "id": res.Embed.ID}
	}
	writeJSON(w, http.StatusOK, out)
}
