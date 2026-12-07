package push

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Subscription is what the browser's PushManager.subscribe() returned.
type Subscription struct {
	Endpoint string
	P256dh   []byte // 65-byte uncompressed P-256 point
	Auth     []byte // 16-byte auth secret
}

// Message is one push to send.
type Message struct {
	Payload []byte
	TTL     time.Duration // 0 means 24 hours
	Urgency string        // "", "very-low", "low", "normal" or "high"
	Topic   string        // optional, up to 32 base64url characters; replaces a pending message with the same topic
}

var (
	// ErrGone means the push service no longer knows the subscription (HTTP
	// 404 or 410): the caller should delete it.
	ErrGone = errors.New("push: subscription is gone")
	// ErrBadEndpoint means the endpoint is not a known push service URL.
	ErrBadEndpoint = errors.New("push: endpoint is not an allowed push service")
)

const (
	defaultTTL    = 24 * time.Hour
	jwtLifetime   = 12 * time.Hour
	jwtRenewAhead = time.Hour
	sendTimeout   = 10 * time.Second
	maxErrBody    = 512
	maxTopicLen   = 32
)

type cachedJWT struct {
	token string
	exp   time.Time
}

// Sender delivers push messages. It is safe for concurrent use.
type Sender struct {
	keys    *Keys
	subject string
	kHeader string // base64url public key for the Authorization header

	// Test hooks; production code leaves them as NewSender set them.
	client        *http.Client
	allowEndpoint func(string) bool
	now           func() time.Time

	mu   sync.Mutex
	jwts map[string]cachedJWT // by audience
}

// NewSender returns a Sender signing with keys. subject is the VAPID "sub"
// contact, the site's https URL (for example "https://private.example.com").
func NewSender(keys *Keys, subject string) *Sender {
	s := &Sender{
		keys:          keys,
		subject:       subject,
		client:        newClient(),
		allowEndpoint: ValidEndpoint,
		now:           time.Now,
		jwts:          make(map[string]cachedJWT),
	}
	if keys != nil {
		s.kHeader = base64.RawURLEncoding.EncodeToString(keys.pub)
	}
	return s
}

// newClient builds the HTTP client: 10 s timeout, no proxy, no redirects, and
// a dialer that only connects to public addresses.
func newClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   sendTimeout,
		KeepAlive: 30 * time.Second,
		Control:   dialControl,
	}
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          20,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   sendTimeout,
		ResponseHeaderTimeout: sendTimeout,
		ExpectContinueTimeout: time.Second,
	}
	return &http.Client{
		Transport: tr,
		Timeout:   sendTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// Send encrypts msg for sub and posts it to the subscription's push service.
// It returns nil when the service accepted the message, an error wrapping
// ErrGone when the subscription is dead, ErrBadEndpoint when the endpoint is
// not allowed, and another error otherwise. Errors never contain the
// endpoint URL (it is a capability).
func (s *Sender) Send(ctx context.Context, sub Subscription, msg Message) error {
	if s == nil || s.keys == nil {
		return errors.New("push: send: sender has no keys")
	}
	if s.subject == "" {
		return errors.New("push: send: empty VAPID subject")
	}
	if !s.allowEndpoint(sub.Endpoint) {
		return fmt.Errorf("push: send: %w", ErrBadEndpoint)
	}
	aud, err := audience(sub.Endpoint)
	if err != nil {
		return fmt.Errorf("push: send: %w: %w", ErrBadEndpoint, err)
	}

	ttl := msg.TTL
	if ttl == 0 {
		ttl = defaultTTL
	}
	if ttl < 0 {
		return errors.New("push: send: negative TTL")
	}
	switch msg.Urgency {
	case "", "very-low", "low", "normal", "high":
	default:
		return fmt.Errorf("push: send: invalid urgency %q", msg.Urgency)
	}
	if msg.Topic != "" && !validTopic(msg.Topic) {
		return errors.New("push: send: invalid topic (max 32 base64url characters)")
	}

	body, err := Encrypt(sub.P256dh, sub.Auth, msg.Payload)
	if err != nil {
		return fmt.Errorf("push: send: %w", err)
	}
	jwt, err := s.token(aud)
	if err != nil {
		return fmt.Errorf("push: send: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("push: send: build request: %w", stripURL(err))
	}
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.FormatInt(int64(ttl/time.Second), 10))
	if msg.Urgency != "" {
		req.Header.Set("Urgency", msg.Urgency)
	}
	if msg.Topic != "" {
		req.Header.Set("Topic", msg.Topic)
	}
	req.Header.Set("Authorization", "vapid t="+jwt+", k="+s.kHeader)

	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("push: send: %w", stripURL(err))
	}
	defer resp.Body.Close()
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrBody))
	// Drain a little more so the connection can be reused.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 16<<10))

	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusAccepted:
		return nil
	case http.StatusNotFound, http.StatusGone:
		return fmt.Errorf("push: send: status %d: %w", resp.StatusCode, ErrGone)
	case http.StatusRequestEntityTooLarge:
		return errors.New("push: send: status 413: payload too large for the push service")
	default:
		if b := cleanSnippet(snippet); b != "" {
			return fmt.Errorf("push: send: unexpected status %d: %s", resp.StatusCode, b)
		}
		return fmt.Errorf("push: send: unexpected status %d", resp.StatusCode)
	}
}

// stripURL removes the request URL (which embeds the subscription token)
// from a net/http error, keeping the underlying cause.
func stripURL(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("%s: %w", ue.Op, ue.Err)
	}
	return err
}

// cleanSnippet turns up to maxErrBody bytes of a response body into a single
// printable line.
func cleanSnippet(b []byte) string {
	if len(b) > maxErrBody {
		b = b[:maxErrBody]
	}
	s := strings.Map(func(r rune) rune {
		if r == unicode.ReplacementChar || !unicode.IsPrint(r) {
			return ' '
		}
		return r
	}, string(b))
	return strings.Join(strings.Fields(s), " ")
}

func validTopic(t string) bool {
	if len(t) == 0 || len(t) > maxTopicLen {
		return false
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-', c == '_':
		default:
			return false
		}
	}
	return true
}

// token returns a VAPID JWT for aud, reusing a cached one until an hour
// before it expires.
func (s *Sender) token(aud string) (string, error) {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.jwts[aud]; ok && now.Before(c.exp.Add(-jwtRenewAhead)) {
		return c.token, nil
	}
	exp := now.Add(jwtLifetime).Truncate(time.Second)
	tok, err := signJWT(s.keys.priv, aud, s.subject, exp)
	if err != nil {
		return "", err
	}
	for k, c := range s.jwts {
		if !now.Before(c.exp.Add(-jwtRenewAhead)) {
			delete(s.jwts, k)
		}
	}
	s.jwts[aud] = cachedJWT{token: tok, exp: exp}
	return tok, nil
}

const jwtHeader = `{"typ":"JWT","alg":"ES256"}`

// signJWT builds an ES256 JWT (RFC 7515/7518): the signature is the raw
// 64-byte r||s, base64url without padding.
func signJWT(priv *ecdsa.PrivateKey, aud, sub string, exp time.Time) (string, error) {
	claims, err := json.Marshal(struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}{aud, exp.Unix(), sub})
	if err != nil {
		return "", fmt.Errorf("vapid claims: %w", err)
	}
	enc := base64.RawURLEncoding
	signingInput := enc.EncodeToString([]byte(jwtHeader)) + "." + enc.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signingInput))
	r, sv, err := ecdsa.Sign(rand.Reader, priv, digest[:])
	if err != nil {
		return "", fmt.Errorf("vapid sign: %w", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	sv.FillBytes(sig[32:])
	return signingInput + "." + enc.EncodeToString(sig), nil
}
