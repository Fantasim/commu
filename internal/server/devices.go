package server

import (
	"errors"
	"net/http"

	"commu/internal/store"
)

// QR device links (PROTOCOL.md 3.1). The signed-in device uploads the private key wrapped with a key derived from a
// secret that only travels inside the QR code; the server keeps a hash of the claim proof and the ciphertext.

func (s *Server) handleDeviceLinkCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string `json:"id"`
		Auth string `json:"auth"`
		Wrap string `json:"wrap"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	_, okID := decodeLen(body.ID, 16)
	auth, okA := decodeLen(body.Auth, 32)
	if !okID || !okA || !validB64(body.Wrap, 4096) {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	exp, err := s.st.CreateDeviceLink(r.Context(), sessionOf(r).UserID, body.ID, auth, body.Wrap)
	if err != nil {
		s.internal(w, "create device link", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int64{"expires_at": exp})
}

func (s *Server) handleDeviceLinkDelete(w http.ResponseWriter, r *http.Request) {
	if err := s.st.DeleteDeviceLink(r.Context(), sessionOf(r).UserID, r.PathValue("id")); err != nil {
		s.internal(w, "delete device link", err)
		return
	}
	noContent(w)
}

// handleDeviceClaim signs the new device in. Like an invite link, it needs no site password: the QR code is the key.
func (s *Server) handleDeviceClaim(w http.ResponseWriter, r *http.Request) {
	if s.locked(w, r, ipLock(r)) {
		return
	}
	var body struct {
		ID   string `json:"id"`
		Auth string `json:"auth"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	_, okID := decodeLen(body.ID, 16)
	auth, okA := decodeLen(body.Auth, 32)
	bad := func() {
		s.failed(r, "device link", ipLock(r))
		apiError(w, http.StatusNotFound, "bad_device_link", "This code does not work any more. Make a new one on your other device.")
	}
	if !okID || !okA {
		bad()
		return
	}
	u, wrap, err := s.st.ClaimDeviceLink(r.Context(), body.ID, auth)
	if errors.Is(err, store.ErrBadDeviceLink) {
		bad()
		return
	}
	if err != nil {
		s.internal(w, "claim device link", err)
		return
	}
	if !s.startSession(w, r, u.ID) {
		return
	}
	s.setGate(w)
	s.hub.Send(u.ID, map[string]any{"t": "device.linked", "label": uaLabel(r.UserAgent())})
	writeJSON(w, http.StatusOK, struct {
		meJSON
		WrapDl string `json:"wrap_dl"`
	}{me(u), wrap})
}
