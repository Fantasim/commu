package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"commu/internal/store"
)

var (
	b64u       = base64.RawURLEncoding
	usernameRe = regexp.MustCompile(`^[a-z0-9_-]{3,24}$`)
)

const defaultIter = 600_000

type userJSON struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
}

type meJSON struct {
	User     userJSON    `json:"user"`
	Pub      string      `json:"pub"`
	WrapPass string      `json:"wrap_pass"`
	Avatar   *selfAvatar `json:"avatar,omitempty"`
}

// selfAvatar is the member's own picture: the encrypted file and its key wrapped for their own devices.
type selfAvatar struct {
	ID   string `json:"id"`
	Self string `json:"self"`
}

func me(u *store.User) meJSON {
	m := meJSON{User: userJSON{ID: u.ID, Username: u.Username}, Pub: u.Pub, WrapPass: u.WrapPass}
	if u.AvatarID.Valid && u.AvatarSelf.Valid {
		m.Avatar = &selfAvatar{ID: u.AvatarID.String, Self: u.AvatarSelf.String}
	}
	return m
}

type kdfJSON struct {
	Salt string `json:"salt"`
	Iter int    `json:"iter"`
}

// decodeLen decodes b64u and checks the byte length.
func decodeLen(s string, n int) ([]byte, bool) {
	b, err := b64u.DecodeString(s)
	if err != nil || len(b) != n {
		return nil, false
	}
	return b, true
}

func validB64(s string, max int) bool {
	if s == "" || len(s) > max {
		return false
	}
	_, err := b64u.DecodeString(s)
	return err == nil
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	out := struct {
		Gate    bool      `json:"gate"` // always true: there is no site password any more (kept for old cached pages)
		User    *userJSON `json:"user"`
		Version string    `json:"version"`
		Web     string    `json:"web"`  // fingerprint of the app's files, also in /js/version.js (PROTOCOL.md 6.1)
		Gifs    bool      `json:"gifs"` // the GIF search is set up (stickers need nothing)
	}{Gate: true, Version: s.Version, Web: s.web, Gifs: s.gifs != nil}
	if sess := s.session(r); sess != nil {
		out.User = &userJSON{ID: sess.UserID, Username: sess.Username}
	}
	writeJSON(w, http.StatusOK, out)
}

// handleJoin checks an invite code from a link and says who sent it (nothing else), so the page can greet the friend.
func (s *Server) handleJoin(w http.ResponseWriter, r *http.Request) {
	if s.locked(w, r, ipLock(r)) {
		return
	}
	var body struct {
		Code string `json:"code"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	inviter, err := s.st.InviteInfo(r.Context(), body.Code)
	if errors.Is(err, store.ErrBadInvite) {
		s.failed(r, "invite", ipLock(r))
		apiError(w, http.StatusBadRequest, "bad_invite", "That invite is not valid any more. Ask your friend for a new one.")
		return
	}
	if err != nil {
		s.internal(w, "invite info", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"inviter": inviter})
}

// handleKdf returns the client's PBKDF2 parameters. Unknown names get a stable fake salt so names cannot be probed.
func (s *Server) handleKdf(w http.ResponseWriter, r *http.Request) {
	name := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("username")))
	if !usernameRe.MatchString(name) {
		apiError(w, http.StatusBadRequest, "bad_request", "That name is not valid.")
		return
	}
	u, err := s.st.UserByName(r.Context(), name)
	switch {
	case err == nil:
		writeJSON(w, http.StatusOK, kdfJSON{Salt: u.KdfSalt, Iter: u.KdfIter})
	case errors.Is(err, store.ErrNotFound):
		m := hmac.New(sha256.New, []byte(s.cfg.Secret))
		m.Write([]byte("fake-salt|" + name))
		writeJSON(w, http.StatusOK, kdfJSON{Salt: b64u.EncodeToString(m.Sum(nil)[:16]), Iter: defaultIter})
	default:
		s.internal(w, "kdf lookup", err)
	}
}

func (s *Server) startSession(w http.ResponseWriter, r *http.Request, userID int64) bool {
	token, err := s.st.CreateSession(r.Context(), userID, uaLabel(r.UserAgent()))
	if err != nil {
		s.internal(w, "create session", err)
		return false
	}
	http.SetCookie(w, s.cookie(sessionCookie, token, store.SessionTTL))
	return true
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if s.locked(w, r, ipLock(r)) {
		return
	}
	var body struct {
		Invite   string  `json:"invite"`
		Username string  `json:"username"`
		Kdf      kdfJSON `json:"kdf"`
		Auth     string  `json:"auth"`
		Pub      string  `json:"pub"`
		WrapPass string  `json:"wrap_pass"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	body.Username = strings.ToLower(strings.TrimSpace(body.Username))
	auth, okA := decodeLen(body.Auth, 32)
	pub, okP := decodeLen(body.Pub, 65)
	_, okS := decodeLen(body.Kdf.Salt, 16)
	if !usernameRe.MatchString(body.Username) || !okA || !okP || pub[0] != 4 || !okS ||
		body.Kdf.Iter < 300_000 || body.Kdf.Iter > 5_000_000 ||
		!validB64(body.WrapPass, 4096) {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	aSalt, aHash := store.NewProof(auth)
	u := &store.User{
		Username: body.Username, KdfSalt: body.Kdf.Salt, KdfIter: body.Kdf.Iter,
		AuthSalt: aSalt, AuthHash: aHash,
		Pub: body.Pub, WrapPass: body.WrapPass,
	}
	switch err := s.st.CreateUser(r.Context(), u, body.Invite); {
	case err == nil:
	case errors.Is(err, store.ErrBadInvite):
		s.failed(r, "invite", ipLock(r))
		apiError(w, http.StatusBadRequest, "bad_invite", "That invite code is not valid or has expired.")
		return
	case errors.Is(err, store.ErrNameTaken):
		apiError(w, http.StatusConflict, "name_taken", "That name is already used.")
		return
	default:
		s.internal(w, "create user", err)
		return
	}
	if !s.startSession(w, r, u.ID) {
		return
	}
	out := struct {
		meJSON
		// The conversation with the member who invited them: it exists from the start, ready to chat.
		Conversation *store.Conversation `json:"conversation,omitempty"`
	}{meJSON: me(u)}
	if u.ConvID != "" && u.InvitedBy.Valid {
		if mine, err := s.convView(r.Context(), u.ConvID, u.ID); err == nil {
			out.Conversation = mine
		}
		if theirs, err := s.convView(r.Context(), u.ConvID, u.InvitedBy.Int64); err == nil {
			s.hub.Send(u.InvitedBy.Int64, map[string]any{"t": "conversation.new", "conversation": theirs, "by": u.Username})
			s.notify(u.InvitedBy.Int64, notice{Kind: "chat", Conv: u.ConvID})
		}
	}
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Auth     string `json:"auth"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	name := strings.ToLower(strings.TrimSpace(body.Username))
	keys := []lockKey{ipLock(r), userLock(name)}
	if s.locked(w, r, keys...) {
		return
	}
	auth, ok := decodeLen(body.Auth, 32)
	fail := func() {
		s.failed(r, "sign-in", keys...)
		apiError(w, http.StatusUnauthorized, "bad_login", "Name or passphrase is not right.")
	}
	if !ok || !usernameRe.MatchString(name) {
		fail()
		return
	}
	u, err := s.st.UserByName(r.Context(), name)
	if errors.Is(err, store.ErrNotFound) {
		store.CheckProof(make([]byte, 16), make([]byte, 32), auth) // keep timing similar
		fail()
		return
	}
	if err != nil {
		s.internal(w, "login lookup", err)
		return
	}
	if !store.CheckProof(u.AuthSalt, u.AuthHash, auth) {
		fail()
		return
	}
	s.succeeded(r, userLock(name))
	if !s.startSession(w, r, u.ID) {
		return
	}
	writeJSON(w, http.StatusOK, me(u))
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u, err := s.st.UserByID(r.Context(), sessionOf(r).UserID)
	if err != nil {
		s.internal(w, "me", err)
		return
	}
	writeJSON(w, http.StatusOK, me(u))
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	_ = s.st.DeleteSession(r.Context(), sess.UserID, sess.ID)
	s.hub.KickSession(sess.ID, "session_ended")
	http.SetCookie(w, s.cookie(sessionCookie, "", -1))
	noContent(w)
}

// uaLabel turns a User-Agent into a short human label like "Firefox on Linux".
func uaLabel(ua string) string {
	browser := "Browser"
	switch {
	case strings.Contains(ua, "Edg/"):
		browser = "Edge"
	case strings.Contains(ua, "Firefox/"):
		browser = "Firefox"
	case strings.Contains(ua, "Chrome/") || strings.Contains(ua, "CriOS"):
		browser = "Chrome"
	case strings.Contains(ua, "Safari/"):
		browser = "Safari"
	}
	osName := "unknown device"
	switch {
	case strings.Contains(ua, "Android"):
		osName = "Android"
	case strings.Contains(ua, "iPhone"), strings.Contains(ua, "iPad"):
		osName = "iOS"
	case strings.Contains(ua, "Windows"):
		osName = "Windows"
	case strings.Contains(ua, "Mac OS X"):
		osName = "macOS"
	case strings.Contains(ua, "Linux"):
		osName = "Linux"
	}
	return browser + " on " + osName
}

// handleChangePassword re-keys the account with a new password (PROTOCOL.md 6.1): the browser proves the current
// password and sends the private key re-wrapped under the new one; the server never sees either password. Every
// other session ends, so a device that knew the old password is signed out.
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	sess := sessionOf(r)
	keys := []lockKey{ipLock(r), userLock(sess.Username)}
	if s.locked(w, r, keys...) {
		return
	}
	var body struct {
		OldAuth  string  `json:"old_auth"`
		Kdf      kdfJSON `json:"kdf"`
		Auth     string  `json:"auth"`
		WrapPass string  `json:"wrap_pass"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	u, err := s.st.UserByID(r.Context(), sess.UserID)
	if err != nil {
		s.internal(w, "change password lookup", err)
		return
	}
	old, okO := decodeLen(body.OldAuth, 32)
	if !okO || !store.CheckProof(u.AuthSalt, u.AuthHash, old) {
		s.failed(r, "password change", keys...)
		apiError(w, http.StatusUnauthorized, "bad_login", "Your current password is not right.")
		return
	}
	auth, okA := decodeLen(body.Auth, 32)
	_, okS := decodeLen(body.Kdf.Salt, 16)
	if !okA || !okS || body.Kdf.Iter < 300_000 || body.Kdf.Iter > 5_000_000 || !validB64(body.WrapPass, 4096) {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	aSalt, aHash := store.NewProof(auth)
	if err := s.st.ChangePassword(r.Context(), u.ID, sess.ID, body.Kdf.Salt, body.Kdf.Iter, aSalt, aHash, body.WrapPass); err != nil {
		s.internal(w, "change password", err)
		return
	}
	s.succeeded(r, userLock(sess.Username))
	s.hub.KickUserExcept(u.ID, sess.ID, "session_ended")
	noContent(w)
}
