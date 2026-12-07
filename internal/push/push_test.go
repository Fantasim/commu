package push

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- independent RFC 8291 / RFC 8188 decryption, written from the RFC text ----

func hmacSHA256(key, data []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(data)
	return m.Sum(nil)
}

func cat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// rfcDecrypt is the user agent side: it decrypts an aes128gcm body with the
// subscription's private key and auth secret. Single-record bodies only.
func rfcDecrypt(uaPriv *ecdh.PrivateKey, auth, body []byte) ([]byte, error) {
	if len(body) < 21 {
		return nil, errors.New("short header")
	}
	salt := body[:16]
	rs := binary.BigEndian.Uint32(body[16:20])
	idlen := int(body[20])
	if len(body) < 21+idlen {
		return nil, errors.New("short keyid")
	}
	keyid := body[21 : 21+idlen]
	ct := body[21+idlen:]
	if rs < 18 || uint32(len(ct)) > rs {
		return nil, fmt.Errorf("record of %d bytes does not fit rs %d", len(ct), rs)
	}
	asPub, err := ecdh.P256().NewPublicKey(keyid)
	if err != nil {
		return nil, fmt.Errorf("keyid: %w", err)
	}
	ecdhSecret, err := uaPriv.ECDH(asPub)
	if err != nil {
		return nil, err
	}
	// PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
	prkKey := hmacSHA256(auth, ecdhSecret)
	// key_info = "WebPush: info" || 0x00 || ua_public || as_public
	keyInfo := cat([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes(), keyid)
	// IKM = HMAC-SHA-256(PRK_key, key_info || 0x01)
	ikm := hmacSHA256(prkKey, cat(keyInfo, []byte{1}))
	// PRK = HMAC-SHA-256(salt, IKM)
	prk := hmacSHA256(salt, ikm)
	cek := hmacSHA256(prk, cat([]byte("Content-Encoding: aes128gcm\x00"), []byte{1}))[:16]
	nonce := hmacSHA256(prk, cat([]byte("Content-Encoding: nonce\x00"), []byte{1}))[:12]
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// Single record: sequence number 0, so the nonce is used as is.
	plain, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, fmt.Errorf("gcm open: %w", err)
	}
	i := len(plain) - 1
	for i >= 0 && plain[i] == 0 {
		i--
	}
	if i < 0 || plain[i] != 2 {
		return nil, errors.New("missing last-record delimiter 0x02")
	}
	return plain[:i], nil
}

func newBrowser(t *testing.T) (*ecdh.PrivateKey, []byte) {
	t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	if _, err := rand.Read(auth); err != nil {
		t.Fatal(err)
	}
	return priv, auth
}

func b64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		t.Fatalf("decode %q: %v", s, err)
	}
	return b
}

// ---- (1) round trip ----

func TestEncryptRoundTrip(t *testing.T) {
	priv, auth := newBrowser(t)
	pub := priv.PublicKey().Bytes()
	for _, n := range []int{0, 1, 40, 1000, maxPayload} {
		payload := make([]byte, n)
		_, _ = rand.Read(payload)
		body, err := Encrypt(pub, auth, payload)
		if err != nil {
			t.Fatalf("n=%d: %v", n, err)
		}
		if got, want := len(body), 86+n+1+16; got != want {
			t.Fatalf("n=%d: body %d bytes, want %d", n, got, want)
		}
		if rs := binary.BigEndian.Uint32(body[16:20]); rs != 4096 {
			t.Fatalf("rs = %d", rs)
		}
		if body[20] != 65 || body[21] != 4 {
			t.Fatalf("keyid header wrong: idlen=%d first=%d", body[20], body[21])
		}
		got, err := rfcDecrypt(priv, auth, body)
		if err != nil {
			t.Fatalf("n=%d: decrypt: %v", n, err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("n=%d: payload mismatch", n)
		}
	}

	// Fresh salt and ephemeral key every time.
	a, _ := Encrypt(pub, auth, []byte("x"))
	b, _ := Encrypt(pub, auth, []byte("x"))
	if bytes.Equal(a[:16], b[:16]) || bytes.Equal(a[21:86], b[21:86]) {
		t.Fatal("salt or ephemeral key reused")
	}
}

func TestEncryptRejects(t *testing.T) {
	priv, auth := newBrowser(t)
	pub := priv.PublicKey().Bytes()
	notOnCurve := append([]byte{4}, bytes.Repeat([]byte{1}, 64)...)
	compressed := append([]byte{2}, pub[1:33]...)
	infinity := make([]byte, 65)
	cases := []struct {
		name         string
		p256dh, auth []byte
		payload      []byte
	}{
		{"payload too big", pub, auth, make([]byte, maxPayload+1)},
		{"short p256dh", pub[:64], auth, nil},
		{"compressed p256dh", compressed, auth, nil},
		{"p256dh not on curve", notOnCurve, auth, nil},
		{"p256dh zero", infinity, auth, nil},
		{"short auth", pub, auth[:15], nil},
		{"long auth", pub, append(auth, 0), nil},
		{"nil auth", pub, nil, nil},
	}
	for _, c := range cases {
		if _, err := Encrypt(c.p256dh, c.auth, c.payload); err == nil {
			t.Errorf("%s: no error", c.name)
		}
	}
}

// ---- (2) RFC 8291 section 5 / appendix A vectors ----

func TestRFC8291Example(t *testing.T) {
	plaintext := []byte("When I grow up, I want to be a watermelon")
	auth := b64(t, "BTBZMqHH6r4Tts7J_aSIgg")
	uaPriv, err := ecdh.P256().NewPrivateKey(b64(t, "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"))
	if err != nil {
		t.Fatal(err)
	}
	uaPub := b64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
	if !bytes.Equal(uaPriv.PublicKey().Bytes(), uaPub) {
		t.Fatal("ua key pair inconsistent")
	}
	asPriv, err := ecdh.P256().NewPrivateKey(b64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	asPub := b64(t, "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
	if !bytes.Equal(asPriv.PublicKey().Bytes(), asPub) {
		t.Fatal("as key pair inconsistent")
	}
	salt := b64(t, "DGv6ra1nlYgDCS1FRnbzlw")
	want := b64(t, "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml"+
		"mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT"+
		"pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")

	got, err := encrypt(asPriv, salt, uaPub, auth, plaintext)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("body mismatch\n got %s\nwant %s",
			base64.RawURLEncoding.EncodeToString(got), base64.RawURLEncoding.EncodeToString(want))
	}
	// 86-byte header + 42-byte record + 16-byte tag. (The RFC's sample
	// request says Content-Length: 145, but its own body decodes to 144.)
	if len(got) != 144 {
		t.Fatalf("len %d, want 144", len(got))
	}
	// The test decryptor agrees with the RFC too.
	dec, err := rfcDecrypt(uaPriv, auth, want)
	if err != nil || !bytes.Equal(dec, plaintext) {
		t.Fatalf("rfcDecrypt on RFC vector: %q, %v", dec, err)
	}
	// Spot-check intermediates with the test's own HMAC code.
	secret, _ := uaPriv.ECDH(asPriv.PublicKey())
	if !bytes.Equal(secret, b64(t, "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs")) {
		t.Fatal("ecdh_secret mismatch")
	}
	if !bytes.Equal(hmacSHA256(auth, secret), b64(t, "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k")) {
		t.Fatal("PRK_key mismatch")
	}
}

// ---- (3) VAPID JWT ----

type jwtParts struct {
	header map[string]any
	claims struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}
}

func verifyJWT(t *testing.T, tok string, pub []byte) jwtParts {
	t.Helper()
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt has %d parts", len(parts))
	}
	var p jwtParts
	if err := json.Unmarshal(b64(t, parts[0]), &p.header); err != nil {
		t.Fatal(err)
	}
	if p.header["typ"] != "JWT" || p.header["alg"] != "ES256" || len(p.header) != 2 {
		t.Fatalf("header %v", p.header)
	}
	if err := json.Unmarshal(b64(t, parts[1]), &p.claims); err != nil {
		t.Fatal(err)
	}
	sig := b64(t, parts[2])
	if len(sig) != 64 {
		t.Fatalf("signature %d bytes, want 64", len(sig))
	}
	ecPub, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(ecPub, digest[:], r, s) {
		t.Fatal("ES256 signature does not verify")
	}
	return p
}

func testKeys(t *testing.T) *Keys {
	t.Helper()
	k, err := LoadOrCreateKeys(filepath.Join(t.TempDir(), "vapid.pem"))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestVAPIDJWT(t *testing.T) {
	k := testKeys(t)
	s := NewSender(k, "https://private.example.com")
	now := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return now }

	aud := "https://fcm.googleapis.com"
	tok, err := s.token(aud)
	if err != nil {
		t.Fatal(err)
	}
	p := verifyJWT(t, tok, k.PublicKey())
	if p.claims.Aud != aud || p.claims.Sub != "https://private.example.com" {
		t.Fatalf("claims %+v", p.claims)
	}
	if p.claims.Exp != now.Add(12*time.Hour).Unix() {
		t.Fatalf("exp %d, want now+12h", p.claims.Exp)
	}

	now = now.Add(10*time.Hour + 59*time.Minute)
	if again, _ := s.token(aud); again != tok {
		t.Fatal("token not reused within its lifetime")
	}
	other, _ := s.token("https://web.push.apple.com")
	if other == tok {
		t.Fatal("token shared across audiences")
	}
	if verifyJWT(t, other, k.PublicKey()).claims.Aud != "https://web.push.apple.com" {
		t.Fatal("wrong aud for second audience")
	}
	now = now.Add(2 * time.Minute) // 11h01m after issue: under 1h left
	renewed, _ := s.token(aud)
	if renewed == tok {
		t.Fatal("token not renewed near expiry")
	}
	if verifyJWT(t, renewed, k.PublicKey()).claims.Exp != now.Add(12*time.Hour).Unix() {
		t.Fatal("renewed exp wrong")
	}

	// Concurrent use (run with -race).
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, err := s.token(fmt.Sprintf("https://h%d.notify.windows.com", i%4)); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
}

func TestAudience(t *testing.T) {
	cases := map[string]string{
		"https://fcm.googleapis.com/fcm/send/abc":     "https://fcm.googleapis.com",
		"https://FCM.googleapis.com:443/fcm/send/abc": "https://fcm.googleapis.com",
		"https://127.0.0.1:8443/x":                    "https://127.0.0.1:8443",
	}
	for in, want := range cases {
		got, err := audience(in)
		if err != nil || got != want {
			t.Errorf("audience(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
}

// ---- (4) Send against an httptest TLS server ----

type captured struct {
	header http.Header
	body   []byte
	path   string
}

func TestSend(t *testing.T) {
	var (
		mu     sync.Mutex
		last   captured
		status = http.StatusCreated
	)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		last = captured{header: r.Header.Clone(), body: b, path: r.URL.Path}
		st := status
		mu.Unlock()
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if st == http.StatusMovedPermanently {
			http.Redirect(w, r, "/elsewhere", st)
			return
		}
		w.WriteHeader(st)
		_, _ = w.Write([]byte("secret-ish details " + strings.Repeat("z", 2000)))
	}))
	defer srv.Close()

	k := testKeys(t)
	s := NewSender(k, "https://private.example.com")
	client := srv.Client()
	client.CheckRedirect = s.client.CheckRedirect
	client.Timeout = s.client.Timeout
	s.client = client
	s.allowEndpoint = func(string) bool { return true }

	priv, auth := newBrowser(t)
	sub := Subscription{
		Endpoint: srv.URL + "/push/TOKEN-abcdef",
		P256dh:   priv.PublicKey().Bytes(),
		Auth:     auth,
	}
	payload := []byte(`{"t":"msg","c":"c123"}`)
	ctx := context.Background()

	if err := s.Send(ctx, sub, Message{Payload: payload}); err != nil {
		t.Fatalf("201: %v", err)
	}
	mu.Lock()
	got := last
	mu.Unlock()
	h := got.header
	if got.path != "/push/TOKEN-abcdef" {
		t.Errorf("path %q", got.path)
	}
	for name, want := range map[string]string{
		"Content-Encoding": "aes128gcm",
		"Content-Type":     "application/octet-stream",
		"Ttl":              "86400",
	} {
		if v := h.Get(name); v != want {
			t.Errorf("%s = %q, want %q", name, v, want)
		}
	}
	if h.Get("Urgency") != "" || h.Get("Topic") != "" {
		t.Errorf("unset Urgency/Topic were sent: %q %q", h.Get("Urgency"), h.Get("Topic"))
	}
	authz := h.Get("Authorization")
	if !strings.HasPrefix(authz, "vapid t=") {
		t.Fatalf("Authorization %q", authz)
	}
	tPart, kPart, ok := strings.Cut(strings.TrimPrefix(authz, "vapid t="), ", k=")
	if !ok {
		t.Fatalf("Authorization %q", authz)
	}
	if kPart != base64.RawURLEncoding.EncodeToString(k.PublicKey()) {
		t.Error("k= is not the public key")
	}
	claims := verifyJWT(t, tPart, k.PublicKey()).claims
	if claims.Aud != srv.URL {
		t.Errorf("aud %q, want %q", claims.Aud, srv.URL)
	}
	dec, err := rfcDecrypt(priv, auth, got.body)
	if err != nil || !bytes.Equal(dec, payload) {
		t.Fatalf("body decrypt: %q, %v", dec, err)
	}

	// Options become headers.
	if err := s.Send(ctx, sub, Message{Payload: payload, TTL: 90 * time.Second, Urgency: "high", Topic: "conv_c123-x"}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	h = last.header
	mu.Unlock()
	if h.Get("Ttl") != "90" || h.Get("Urgency") != "high" || h.Get("Topic") != "conv_c123-x" {
		t.Errorf("headers TTL=%q Urgency=%q Topic=%q", h.Get("Ttl"), h.Get("Urgency"), h.Get("Topic"))
	}

	for _, c := range []struct {
		status int
		ok     bool
		gone   bool
	}{
		{200, true, false}, {201, true, false}, {202, true, false},
		{404, false, true}, {410, false, true},
		{413, false, false}, {500, false, false}, {429, false, false}, {301, false, false},
	} {
		mu.Lock()
		status = c.status
		mu.Unlock()
		err := s.Send(ctx, sub, Message{Payload: payload})
		switch {
		case c.ok && err != nil:
			t.Errorf("%d: %v", c.status, err)
		case !c.ok && err == nil:
			t.Errorf("%d: no error", c.status)
		case err != nil && errors.Is(err, ErrGone) != c.gone:
			t.Errorf("%d: ErrGone=%v, want %v (%v)", c.status, errors.Is(err, ErrGone), c.gone, err)
		}
		if err != nil {
			msg := err.Error()
			if !strings.Contains(msg, fmt.Sprint(c.status)) {
				t.Errorf("%d: status missing from %q", c.status, msg)
			}
			if strings.Contains(msg, "TOKEN-abcdef") {
				t.Errorf("%d: endpoint leaked in %q", c.status, msg)
			}
			if len(msg) > 600 {
				t.Errorf("%d: error too long (%d bytes)", c.status, len(msg))
			}
		}
		if c.status == 301 {
			mu.Lock()
			p := last.path
			mu.Unlock()
			if p != "/push/TOKEN-abcdef" {
				t.Errorf("redirect was followed to %q", p)
			}
		}
	}

	// Bad message fields.
	for _, m := range []Message{
		{Payload: payload, Urgency: "urgent"},
		{Payload: payload, Topic: "has space"},
		{Payload: payload, Topic: strings.Repeat("a", 33)},
		{Payload: payload, TTL: -time.Second},
		{Payload: make([]byte, maxPayload+1)},
	} {
		if err := s.Send(ctx, sub, m); err == nil {
			t.Errorf("message %+v accepted", m.Urgency+m.Topic)
		}
	}
	// Bad subscription keys.
	if err := s.Send(ctx, Subscription{Endpoint: sub.Endpoint, P256dh: sub.P256dh[:10], Auth: auth}, Message{}); err == nil {
		t.Error("short p256dh accepted")
	}

	// Transport error does not leak the endpoint.
	srv2 := httptest.NewTLSServer(http.NotFoundHandler())
	dead := srv2.URL + "/push/TOKEN-abcdef"
	srv2.Close()
	err = s.Send(ctx, Subscription{Endpoint: dead, P256dh: sub.P256dh, Auth: auth}, Message{})
	if err == nil || strings.Contains(err.Error(), "TOKEN-abcdef") {
		t.Errorf("closed server: %v", err)
	}
}

func TestSendRefusesEndpoints(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("request reached the server")
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	priv, auth := newBrowser(t)
	sub := Subscription{Endpoint: srv.URL + "/push/x", P256dh: priv.PublicKey().Bytes(), Auth: auth}

	// Default allow-list refuses the test server.
	s := NewSender(testKeys(t), "https://private.example.com")
	if err := s.Send(context.Background(), sub, Message{}); !errors.Is(err, ErrBadEndpoint) {
		t.Fatalf("got %v, want ErrBadEndpoint", err)
	}
	// Even with the allow-list bypassed, the default dialer refuses loopback.
	s.allowEndpoint = func(string) bool { return true }
	err := s.Send(context.Background(), sub, Message{})
	if !errors.Is(err, errNotPublic) {
		t.Fatalf("got %v, want errNotPublic", err)
	}
	// No keys: error, no panic.
	if err := NewSender(nil, "https://x").Send(context.Background(), sub, Message{}); err == nil {
		t.Fatal("nil keys accepted")
	}
}

// ---- (5) endpoint and address checks ----

func TestValidEndpoint(t *testing.T) {
	good := []string{
		"https://fcm.googleapis.com/fcm/send/dGVzdA:APA91b",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAAA",
		"https://push.services.mozilla.com/wpush/v1/x",
		"https://web.push.apple.com/QGx1Y2t5",
		"https://api.push.apple.com/3/device/x",
		"https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
		"https://db5.wns.windows.com/w/?token=x",
		"https://fcm.googleapis.com:443/fcm/send/x",
		"https://FCM.GoogleAPIs.com/fcm/send/x",
	}
	bad := []string{
		"",
		"http://fcm.googleapis.com/fcm/send/x",
		"ftp://fcm.googleapis.com/x",
		"https://fcm.googleapis.com.evil.com/fcm/send/x",
		"https://evilfcm.googleapis.com/fcm/send/x",
		"https://googleapis.com/x",
		"https://apple.com/x",
		"https://windows.com/x",
		"https://example.com/push",
		"https://user:pass@fcm.googleapis.com/fcm/send/x",
		"https://user@fcm.googleapis.com/fcm/send/x",
		"https://fcm.googleapis.com:8443/fcm/send/x",
		"https://fcm.googleapis.com:80/fcm/send/x",
		"https://fcm.googleapis.com./fcm/send/x",
		"https://127.0.0.1/x",
		"https://[::1]/x",
		"https://142.250.74.106/fcm/send/x",
		"https://[2a00:1450:4007:80e::200a]/fcm/send/x",
		"https:fcm.googleapis.com/x",
		"//fcm.googleapis.com/x",
		"fcm.googleapis.com/x",
		"https://fcm.googleapis.com/" + strings.Repeat("a", 3000),
		"https://fcm.googleapis.com\\@evil.com/x",
		"https://evil.com#@fcm.googleapis.com/x",
		"https://evil.com?.fcm.googleapis.com/x",
	}
	for _, e := range good {
		if !ValidEndpoint(e) {
			t.Errorf("rejected %q", e)
		}
	}
	for _, e := range bad {
		if ValidEndpoint(e) {
			t.Errorf("accepted %q", e)
		}
	}
}

func TestPublicAddr(t *testing.T) {
	cases := map[string]bool{
		"142.250.74.106":       true,
		"17.253.144.10":        true,
		"2a00:1450:4007::200a": true,
		"127.0.0.1":            false,
		"10.1.2.3":             false,
		"172.16.0.1":           false,
		"192.168.1.1":          false,
		"169.254.169.254":      false,
		"100.64.0.1":           false,
		"100.127.255.254":      false,
		"0.0.0.0":              false,
		"0.1.2.3":              false,
		"224.0.0.1":            false,
		"255.255.255.255":      false,
		"240.0.0.1":            false,
		"::":                   false,
		"::1":                  false,
		"fe80::1":              false,
		"fc00::1":              false,
		"fd12:3456::1":         false,
		"ff02::1":              false,
		"::ffff:127.0.0.1":     false,
		"::ffff:10.0.0.1":      false,
		"::ffff:8.8.8.8":       true,
		"2001:db8::1":          false,
	}
	for s, want := range cases {
		if got := publicAddr(netip.MustParseAddr(s)); got != want {
			t.Errorf("publicAddr(%s) = %v, want %v", s, got, want)
		}
	}
	if err := dialControl("tcp", "127.0.0.1:443", nil); err == nil {
		t.Error("dialControl allowed loopback")
	}
	if err := dialControl("tcp", "142.250.74.106:443", nil); err != nil {
		t.Errorf("dialControl refused public address: %v", err)
	}
	if err := dialControl("udp", "142.250.74.106:443", nil); err == nil {
		t.Error("dialControl allowed udp")
	}
}

// ---- (6) key file ----

func TestLoadOrCreateKeys(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "vapid.pem")
	k1, err := LoadOrCreateKeys(path)
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v, want 0600", st.Mode().Perm())
	}
	pub := k1.PublicKey()
	if len(pub) != 65 || pub[0] != 4 {
		t.Fatalf("public key %d bytes, first %d", len(pub), pub[0])
	}
	pub[0] = 0 // PublicKey returns a copy
	k2, err := LoadOrCreateKeys(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(k1.PublicKey(), k2.PublicKey()) {
		t.Fatal("reloaded key differs")
	}
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), "-----BEGIN PRIVATE KEY-----") {
		t.Fatal("not a PKCS#8 PEM file")
	}

	bad := filepath.Join(dir, "bad.pem")
	if err := os.WriteFile(bad, []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKeys(bad); err == nil {
		t.Fatal("garbage file accepted")
	}
	if b, _ := os.ReadFile(bad); string(b) != "not a key" {
		t.Fatal("invalid file was overwritten")
	}
	if _, err := LoadOrCreateKeys(filepath.Join(dir, "missing", "vapid.pem")); err == nil {
		t.Fatal("missing directory accepted")
	}
	if _, err := LoadOrCreateKeys(dir); err == nil {
		t.Fatal("directory accepted as key file")
	}
}
