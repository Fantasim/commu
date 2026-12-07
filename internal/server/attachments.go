package server

import (
	"errors"
	"net/http"

	"commu/internal/store"
)

// Encrypted attachments (PROTOCOL.md 4.1). The server stores and serves bytes it has no key for; it only checks
// sizes, the uploader's quota and conversation membership.

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	c, ok := s.member(w, r)
	if !ok {
		return
	}
	if r.Header.Get("Content-Type") != "application/octet-stream" {
		apiError(w, http.StatusBadRequest, "bad_request", "That file could not be sent.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxAttachment)
	id, _, err := s.st.SaveAttachment(r.Context(), c.ID, sessionOf(r).UserID, r.Body)
	var mbe *http.MaxBytesError
	switch {
	case err == nil:
		writeJSON(w, http.StatusCreated, map[string]string{"id": id})
	case errors.As(err, &mbe), errors.Is(err, store.ErrTooLarge):
		apiError(w, http.StatusRequestEntityTooLarge, "too_large", "That file is too big to send.")
	case errors.Is(err, store.ErrStorageFull):
		apiError(w, http.StatusInsufficientStorage, "storage_full", "You have sent too many files. Clear an old conversation to make room.")
	case errors.Is(err, store.ErrBadAttachment):
		apiError(w, http.StatusBadRequest, "bad_request", "That file could not be sent.")
	default:
		s.internal(w, "save attachment", err)
	}
}

func (s *Server) handleAttachment(w http.ResponseWriter, r *http.Request) {
	f, err := s.st.OpenAttachment(r.Context(), r.PathValue("id"), sessionOf(r).UserID)
	if errors.Is(err, store.ErrNotFound) {
		apiError(w, http.StatusNotFound, "not_found", "That file is gone.")
		return
	}
	if err != nil {
		s.internal(w, "open attachment", err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		s.internal(w, "stat attachment", err)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Cache-Control", "private, max-age=31536000, immutable") // ciphertext under a random id never changes
	http.ServeContent(w, r, "", info.ModTime(), f)
}
