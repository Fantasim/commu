package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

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
	User     userJSON `json:"user"`
	Pub      string   `json:"pub"`
	WrapPass string   `json:"wrap_pass"`
}

func me(u *store.User) meJSON {
	return meJSON{User: userJSON{ID: u.ID, Username: u.Username}, Pub: u.Pub, WrapPass: u.WrapPass}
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
		Gate bool      `json:"gate"`
		User *userJSON `json:"user"`
	}{}
	if out.Gate = s.gateOK(r); out.Gate {
		if sess := s.session(r); sess != nil {
			out.User = &userJSON{ID: sess.UserID, Username: sess.Username}
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleGate(w http.ResponseWriter, r *http.Request) {
	ip := "gate:" + clientIP(r)
	if s.gateLim.Blocked(ip) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tries. Please wait a few minutes.")
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	a, b := sha256.Sum256([]byte(body.Password)), sha256.Sum256([]byte(s.cfg.GatePassword))
	if subtle.ConstantTimeCompare(a[:], b[:]) != 1 {
		s.gateLim.Fail(ip)
		apiError(w, http.StatusUnauthorized, "bad_password", "That password is not right.")
		return
	}
	s.gateLim.Reset(ip)
	s.setGate(w)
	noContent(w)
}

// handleJoin turns a valid invite code into entry through the door (a short gate cookie), so a friend who follows
// an invite link never has to know or type the site password. It reveals only who invited them.
func (s *Server) handleJoin(w http.ResponseWriter, r *http.Request) {
	key := "join:" + clientIP(r)
	if s.joinLim.Blocked(key) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tries. Please wait a few minutes.")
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
		s.joinLim.Fail(key)
		apiError(w, http.StatusBadRequest, "bad_invite", "That invite is not valid any more. Ask your friend for a new one.")
		return
	}
	if err != nil {
		s.internal(w, "invite info", err)
		return
	}
	s.setGateFor(w, 2*time.Hour)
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
	ip := "reg:" + clientIP(r)
	if s.loginLim.Blocked(ip) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tries. Please wait a few minutes.")
		return
	}
	var body struct {
		Invite   string  `json:"invite"`
		Username string  `json:"username"`
		Kdf      kdfJSON `json:"kdf"`
		Auth     string  `json:"auth"`
		Pub      string  `json:"pub"`
		WrapPass string  `json:"wrap_pass"`
		RkAuth   string  `json:"rk_auth"`
		WrapRk   string  `json:"wrap_rk"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	body.Username = strings.ToLower(strings.TrimSpace(body.Username))
	auth, okA := decodeLen(body.Auth, 32)
	rkAuth, okR := decodeLen(body.RkAuth, 32)
	pub, okP := decodeLen(body.Pub, 65)
	_, okS := decodeLen(body.Kdf.Salt, 16)
	if !usernameRe.MatchString(body.Username) || !okA || !okR || !okP || pub[0] != 4 || !okS ||
		body.Kdf.Iter < 300_000 || body.Kdf.Iter > 5_000_000 ||
		!validB64(body.WrapPass, 4096) || !validB64(body.WrapRk, 4096) {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	aSalt, aHash := store.NewProof(auth)
	rSalt, rHash := store.NewProof(rkAuth)
	u := &store.User{
		Username: body.Username, KdfSalt: body.Kdf.Salt, KdfIter: body.Kdf.Iter,
		AuthSalt: aSalt, AuthHash: aHash, RkSalt: rSalt, RkHash: rHash,
		Pub: body.Pub, WrapPass: body.WrapPass, WrapRk: body.WrapRk,
	}
	switch err := s.st.CreateUser(r.Context(), u, body.Invite); {
	case err == nil:
	case errors.Is(err, store.ErrBadInvite):
		s.loginLim.Fail(ip)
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
	s.setGate(w) // they are a member now: the full-length door cookie
	out := struct {
		meJSON
		Connect string `json:"connect,omitempty"` // the inviter, who now holds a pending request from this member
	}{meJSON: me(u)}
	if u.ConnectReqID != 0 && u.InvitedBy.Valid {
		if inviter, err := s.st.UserByID(r.Context(), u.InvitedBy.Int64); err == nil {
			out.Connect = inviter.Username
			s.hub.Send(inviter.ID, map[string]any{"t": "request", "id": u.ConnectReqID, "username": u.Username})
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
	ipKey, userKey := "login-ip:"+clientIP(r), "login-user:"+name
	if s.loginLim.Blocked(ipKey) || s.loginLim.Blocked(userKey) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tries. Please wait a few minutes.")
		return
	}
	auth, ok := decodeLen(body.Auth, 32)
	fail := func() {
		s.loginLim.Fail(ipKey)
		s.loginLim.Fail(userKey)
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
	s.loginLim.Reset(userKey)
	if !s.startSession(w, r, u.ID) {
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

// recoveryUser checks the recovery proof with the same rate limits as login.
func (s *Server) recoveryUser(w http.ResponseWriter, r *http.Request, name, rkAuthB64 string) (*store.User, bool) {
	name = strings.ToLower(strings.TrimSpace(name))
	ipKey, userKey := "login-ip:"+clientIP(r), "login-user:"+name
	if s.loginLim.Blocked(ipKey) || s.loginLim.Blocked(userKey) {
		apiError(w, http.StatusTooManyRequests, "slow_down", "Too many tries. Please wait a few minutes.")
		return nil, false
	}
	fail := func() (*store.User, bool) {
		s.loginLim.Fail(ipKey)
		s.loginLim.Fail(userKey)
		apiError(w, http.StatusUnauthorized, "bad_login", "Name or recovery key is not right.")
		return nil, false
	}
	rk, ok := decodeLen(rkAuthB64, 32)
	if !ok || !usernameRe.MatchString(name) {
		return fail()
	}
	u, err := s.st.UserByName(r.Context(), name)
	if errors.Is(err, store.ErrNotFound) {
		store.CheckProof(make([]byte, 16), make([]byte, 32), rk)
		return fail()
	}
	if err != nil {
		s.internal(w, "recovery lookup", err)
		return nil, false
	}
	if !store.CheckProof(u.RkSalt, u.RkHash, rk) {
		return fail()
	}
	return u, true
}

func (s *Server) handleRecoverStart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		RkAuth   string `json:"rk_auth"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	u, ok := s.recoveryUser(w, r, body.Username, body.RkAuth)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Pub    string `json:"pub"`
		WrapRk string `json:"wrap_rk"`
	}{u.Pub, u.WrapRk})
}

func (s *Server) handleRecoverFinish(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string  `json:"username"`
		RkAuth   string  `json:"rk_auth"`
		Kdf      kdfJSON `json:"kdf"`
		Auth     string  `json:"auth"`
		WrapPass string  `json:"wrap_pass"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	u, ok := s.recoveryUser(w, r, body.Username, body.RkAuth)
	if !ok {
		return
	}
	auth, okA := decodeLen(body.Auth, 32)
	_, okS := decodeLen(body.Kdf.Salt, 16)
	if !okA || !okS || body.Kdf.Iter < 300_000 || body.Kdf.Iter > 5_000_000 || !validB64(body.WrapPass, 4096) {
		apiError(w, http.StatusBadRequest, "bad_request", "Some details are not valid.")
		return
	}
	aSalt, aHash := store.NewProof(auth)
	if err := s.st.UpdateAfterRecovery(r.Context(), u.ID, body.Kdf.Salt, body.Kdf.Iter, aSalt, aHash, body.WrapPass); err != nil {
		s.internal(w, "recover finish", err)
		return
	}
	s.hub.KickUser(u.ID, "session_ended")
	u.KdfSalt, u.KdfIter, u.WrapPass = body.Kdf.Salt, body.Kdf.Iter, body.WrapPass
	if !s.startSession(w, r, u.ID) {
		return
	}
	writeJSON(w, http.StatusOK, me(u))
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
