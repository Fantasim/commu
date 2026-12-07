package push

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// maxPayload is the largest plaintext Encrypt accepts. Push services
	// accept 4096-byte bodies; this leaves room for the 86-byte header, the
	// delimiter and the GCM tag.
	maxPayload = 3000
	recordSize = 4096
	saltLen    = 16
	authLen    = 16
	pointLen   = 65
)

// Encrypt encrypts payload for a browser subscription as an RFC 8291
// aes128gcm body: salt(16) || rs(4) || idlen(1) || keyid(65) || ciphertext.
// A fresh ephemeral key and salt are used for every call.
func Encrypt(p256dh, auth, payload []byte) ([]byte, error) {
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: ephemeral key: %w", err)
	}
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("push: encrypt: salt: %w", err)
	}
	return encrypt(eph, salt, p256dh, auth, payload)
}

// encrypt is Encrypt with the ephemeral key and salt supplied (test hook for
// the RFC 8291 example vectors).
func encrypt(eph *ecdh.PrivateKey, salt, p256dh, auth, payload []byte) ([]byte, error) {
	if len(payload) > maxPayload {
		return nil, fmt.Errorf("push: encrypt: payload is %d bytes, max %d", len(payload), maxPayload)
	}
	if len(p256dh) != pointLen {
		return nil, fmt.Errorf("push: encrypt: p256dh is %d bytes, want %d", len(p256dh), pointLen)
	}
	if len(auth) != authLen {
		return nil, fmt.Errorf("push: encrypt: auth is %d bytes, want %d", len(auth), authLen)
	}
	if len(salt) != saltLen {
		return nil, errors.New("push: encrypt: bad salt length")
	}
	uaPub, err := ecdh.P256().NewPublicKey(p256dh)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: p256dh: %w", err)
	}
	ecdhSecret, err := eph.ECDH(uaPub)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: ecdh: %w", err)
	}
	asPublic := eph.PublicKey().Bytes()

	// RFC 8291 section 3.4.
	prkKey, err := hkdf.Extract(sha256.New, ecdhSecret, auth)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: hkdf: %w", err)
	}
	keyInfo := make([]byte, 0, 14+2*pointLen)
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, p256dh...)
	keyInfo = append(keyInfo, asPublic...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: hkdf: %w", err)
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: hkdf: %w", err)
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: hkdf: %w", err)
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: hkdf: %w", err)
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: aes: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("push: encrypt: gcm: %w", err)
	}

	// Single record, last-record delimiter 0x02, no padding.
	plain := make([]byte, 0, len(payload)+1)
	plain = append(plain, payload...)
	plain = append(plain, 0x02)

	out := make([]byte, 0, saltLen+4+1+pointLen+len(plain)+gcm.Overhead())
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, recordSize)
	out = append(out, byte(len(asPublic)))
	out = append(out, asPublic...)
	out = gcm.Seal(out, nonce, plain, nil)
	return out, nil
}
