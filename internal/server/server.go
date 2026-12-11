// Package server holds the HTTP API, the websocket hub and the middleware.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"path"
	"strings"
	"time"

	"commu/internal/config"
	"commu/internal/gifs"
	"commu/internal/preview"
	"commu/internal/push"
	"commu/internal/store"
)

const (
	sessionCookie = "commu_session"
	maxJSONBody   = 64 << 10
)

// Server is the HTTP application.
type Server struct {
	cfg     config.Config
	st      *store.Store
	hub     *Hub
	log     *slog.Logger
	static  fs.FS
	files   map[string]*staticFile // the frontend in memory, gzipped (static.go); nil = serve from static
	askLim  *limiter
	prevLim *limiter
	gifLim  *limiter
	gifs    *gifs.Client
	preview *preview.Fetcher

	// Version of the running build, given to pages so an open app can tell it is out of date and reload.
	Version string
	web     string // fingerprint of the frontend files (static.go versionFile); "" when served file by file

	pushKeys      *push.Keys
	pusher        pushSender        // nil when notifications are off
	validEndpoint func(string) bool // push.ValidEndpoint; tests swap it
}

// New builds the server. static is the embedded frontend (its root holds index.html).
func New(cfg config.Config, st *store.Store, static fs.FS, log *slog.Logger) *Server {
	s := &Server{
		cfg: cfg, st: st, hub: NewHub(), log: log, static: static,
		askLim:  newLimiter(30, time.Hour),
		prevLim: newLimiter(60, time.Hour),
		gifLim:  newLimiter(600, time.Hour),
		gifs:    gifs.New(cfg.GiphyKey),
		preview: preview.New(),

		validEndpoint: push.ValidEndpoint,
	}
	s.initPush()
	if files, err := loadStatic(static); err != nil {
		log.Warn("frontend not cached, serving it file by file", "err", err)
	} else {
		s.files = files
		if v := files[versionFile]; v != nil {
			s.web = v.web
		}
	}
	return s
}

type ctxKey int

const sessKey ctxKey = 1

// Handler returns the full routing tree.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") })

	mux.HandleFunc("GET /api/state", s.handleState)
	mux.HandleFunc("POST /api/join", s.handleJoin)
	mux.HandleFunc("GET /api/kdf", s.handleKdf)
	mux.HandleFunc("POST /api/register", s.handleRegister)
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.HandleFunc("POST /api/logout", s.authed(s.handleLogout))
	mux.HandleFunc("GET /api/me", s.authed(s.handleMe))
	mux.HandleFunc("POST /api/devices/links", s.authed(s.handleDeviceLinkCreate))
	mux.HandleFunc("DELETE /api/devices/links/{id}", s.authed(s.handleDeviceLinkDelete))
	mux.HandleFunc("POST /api/devices/claim", s.handleDeviceClaim)

	mux.HandleFunc("GET /api/invites", s.authed(s.handleInvites))
	mux.HandleFunc("POST /api/invites", s.authed(s.handleInviteCreate))
	mux.HandleFunc("DELETE /api/invites/{code}", s.authed(s.handleInviteDelete))
	mux.HandleFunc("POST /api/invites/{code}/accept", s.authed(s.handleInviteAccept))
	mux.HandleFunc("POST /api/requests", s.authed(s.handleRequestCreate))
	mux.HandleFunc("GET /api/requests", s.authed(s.handleRequests))
	mux.HandleFunc("POST /api/requests/{id}/accept", s.authed(s.handleRequestAccept))
	mux.HandleFunc("POST /api/requests/{id}/decline", s.authed(s.handleRequestDecline))
	mux.HandleFunc("DELETE /api/requests/{id}", s.authed(s.handleRequestCancel))
	mux.HandleFunc("POST /api/links", s.authed(s.handleLinkCreate))
	mux.HandleFunc("POST /api/links/redeem", s.authed(s.handleLinkRedeem))

	mux.HandleFunc("GET /api/conversations", s.authed(s.handleConversations))
	mux.HandleFunc("GET /api/conversations/{id}/messages", s.authed(s.handleMessages))
	mux.HandleFunc("POST /api/conversations/{id}/messages", s.authed(s.handleSend))
	mux.HandleFunc("POST /api/conversations/{id}/read", s.authed(s.handleRead))
	mux.HandleFunc("POST /api/conversations/{id}/attachments", s.authed(s.handleUpload))
	mux.HandleFunc("GET /api/attachments/{id}", s.authed(s.handleAttachment))
	mux.HandleFunc("GET /api/preview", s.authed(s.handlePreview))
	mux.HandleFunc("POST /api/me/password", s.authed(s.handleChangePassword))
	mux.HandleFunc("GET /api/gifs", s.authed(s.handleGifs))
	mux.HandleFunc("GET /api/gifs/{gid}/preview", s.authed(s.handleGifMedia))
	mux.HandleFunc("GET /api/gifs/{gid}/video", s.authed(s.handleGifMedia))
	mux.HandleFunc("PUT /api/conversations/{id}/messages/{mid}", s.authed(s.handleEdit))
	mux.HandleFunc("GET /api/conversations/{id}/messages/{mid}", s.authed(s.handleMessage))
	mux.HandleFunc("DELETE /api/conversations/{id}/messages/{mid}", s.authed(s.handleDelete))
	mux.HandleFunc("PUT /api/conversations/{id}/messages/{mid}/reaction", s.authed(s.handleReaction))
	mux.HandleFunc("DELETE /api/conversations/{id}/messages/{mid}/reaction", s.authed(s.handleReaction))
	mux.HandleFunc("PUT /api/conversations/{id}/messages/{mid}/saved", s.authed(s.handleSaved))
	mux.HandleFunc("DELETE /api/conversations/{id}/messages/{mid}/saved", s.authed(s.handleSaved))
	mux.HandleFunc("GET /api/conversations/{id}/saved", s.authed(s.handleSavedList))
	mux.HandleFunc("POST /api/refresh", s.handleRefresh)
	mux.HandleFunc("POST /api/me/avatar", s.authed(s.handleAvatarSet))
	mux.HandleFunc("DELETE /api/me/avatar", s.authed(s.handleAvatarClear))
	mux.HandleFunc("PUT /api/conversations/{id}/avatar-wrap", s.authed(s.handleAvatarWrap))
	mux.HandleFunc("GET /api/avatars/{id}", s.authed(s.handleAvatarGet))
	mux.HandleFunc("GET /api/push/key", s.authed(s.handlePushKey))
	mux.HandleFunc("POST /api/push/subscribe", s.authed(s.handlePushSubscribe))
	mux.HandleFunc("POST /api/push/unsubscribe", s.authed(s.handlePushUnsubscribe))
	mux.HandleFunc("POST /api/push/test", s.authed(s.handlePushTest))
	mux.HandleFunc("POST /api/conversations/{id}/delivered", s.authed(s.handleDelivered))
	mux.HandleFunc("POST /api/conversations/{id}/clear", s.authed(s.handleClear))
	mux.HandleFunc("POST /api/clear-all", s.authed(s.handleClearAll))

	mux.HandleFunc("GET /api/sessions", s.authed(s.handleSessions))
	mux.HandleFunc("DELETE /api/sessions/{id}", s.authed(s.handleSessionDelete))
	mux.HandleFunc("GET /api/stats", s.authed(s.handleStats))
	mux.HandleFunc("GET /api/ice", s.authed(s.handleICE))
	mux.HandleFunc("GET /ws", s.authed(s.handleWS))

	mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		apiError(w, http.StatusNotFound, "not_found", "Unknown address.")
	})
	mux.HandleFunc("/", s.handleStatic)

	return s.recoverer(s.headers(s.csrf(mux)))
}

// ---- middleware ----

func (s *Server) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				s.log.Error("panic in handler", "path", r.URL.Path, "panic", fmt.Sprint(v))
				apiError(w, http.StatusInternalServerError, "internal", "Something went wrong on the server.")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) headers(next http.Handler) http.Handler {
	ws := "wss://" + s.cfg.PublicHost
	if s.cfg.DevMode {
		ws = "ws://" + s.cfg.PublicHost
	}
	csp := "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
		"connect-src 'self' " + ws + "; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
	// The sticker pictures carry their own small stylesheet (the gentle motion). They are static SVG with no script
	// and no outside reference; this policy lets their inline style apply and nothing else (Safari applies the
	// picture's own CSP header inside it).
	const stickerCSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-ancestors 'self'"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		if strings.HasPrefix(r.URL.Path, "/stickers/") && strings.HasSuffix(r.URL.Path, ".svg") {
			h.Set("Content-Security-Policy", stickerCSP)
		} else {
			h.Set("Content-Security-Policy", csp)
		}
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		if !s.cfg.DevMode {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

// csrf requires a custom header on every state-changing request (cookies are also SameSite=Strict).
func (s *Server) csrf(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
		default:
			if r.Header.Get("X-Commu") != "1" {
				apiError(w, http.StatusForbidden, "csrf", "Missing request header.")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := s.session(r)
		if sess == nil {
			apiError(w, http.StatusUnauthorized, "signed_out", "Please sign in.")
			return
		}
		h(w, r.WithContext(context.WithValue(r.Context(), sessKey, sess)))
	}
}

func sessionOf(r *http.Request) *store.Session { return r.Context().Value(sessKey).(*store.Session) }

func (s *Server) session(r *http.Request) *store.Session {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil
	}
	sess, err := s.st.SessionByToken(r.Context(), c.Value)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			s.log.Error("session lookup", "err", err)
		}
		return nil
	}
	return sess
}

func (s *Server) cookie(name, value string, ttl time.Duration) *http.Cookie {
	return &http.Cookie{
		Name: name, Value: value, Path: "/", MaxAge: int(ttl.Seconds()),
		HttpOnly: true, Secure: !s.cfg.DevMode, SameSite: http.SameSiteStrictMode,
	}
}

// ---- helpers ----

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	// Only trust X-Real-IP from the local nginx.
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" && net.ParseIP(v) != nil {
			return v
		}
	}
	return host
}

type apiErr struct {
	Error   string `json:"error"`
	Message string `json:"message"`
}

func apiError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, apiErr{Error: code, Message: msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}

func noContent(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) }

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBody)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		apiError(w, http.StatusUnsupportedMediaType, "bad_request", "Expected JSON.")
		return false
	}
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		apiError(w, http.StatusBadRequest, "bad_request", "Could not read the request.")
		return false
	}
	return true
}

func (s *Server) internal(w http.ResponseWriter, what string, err error) {
	s.log.Error(what, "err", err)
	apiError(w, http.StatusInternalServerError, "internal", "Something went wrong on the server.")
}

// ---- static frontend ----

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	p := path.Clean("/" + r.URL.Path)
	name := strings.TrimPrefix(p, "/")
	if name == "" {
		name = "index.html"
	}
	if s.files != nil {
		f, ok := s.files[name]
		if !ok {
			// Single page app: unknown paths without an extension get the shell.
			if path.Ext(name) != "" {
				http.NotFound(w, r)
				return
			}
			name = "index.html"
			if f, ok = s.files[name]; !ok {
				http.NotFound(w, r)
				return
			}
		}
		s.serveStatic(w, r, name, f)
		return
	}
	f, err := s.static.Open(name)
	if err != nil {
		// Single page app: unknown paths without an extension get the shell.
		if path.Ext(name) != "" {
			http.NotFound(w, r)
			return
		}
		name = "index.html"
		if f, err = s.static.Open(name); err != nil {
			http.NotFound(w, r)
			return
		}
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		name = "index.html"
		f.Close()
		if f, err = s.static.Open(name); err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
	}
	w.Header().Set("Cache-Control", "no-cache")
	if strings.HasSuffix(name, ".webmanifest") {
		w.Header().Set("Content-Type", "application/manifest+json")
	}
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		data, _ := io.ReadAll(f)
		http.ServeContent(w, r, name, time.Time{}, strings.NewReader(string(data)))
		return
	}
	http.ServeContent(w, r, name, time.Time{}, rs)
}
