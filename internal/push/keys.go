// Package push sends Web Push notifications: VAPID (RFC 8292), message
// encryption (RFC 8291, aes128gcm content coding of RFC 8188) and the HTTP
// request to the browser vendor's push service (RFC 8030).
package push

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
)

// Keys is the server's VAPID key pair (ECDSA P-256).
type Keys struct {
	priv *ecdsa.PrivateKey
	pub  []byte // 65-byte uncompressed point
}

// LoadOrCreateKeys reads a PEM (PKCS#8) P-256 private key from path. If the
// file does not exist, a new key is generated and written there with mode
// 0600. Any other problem (unreadable file, bad PEM, wrong key type) is an
// error: an existing file is never overwritten.
func LoadOrCreateKeys(path string) (*Keys, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		k, perr := parseKeys(data)
		if perr != nil {
			return nil, fmt.Errorf("push: load keys %s: %w", path, perr)
		}
		return k, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("push: read keys: %w", err)
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("push: generate key: %w", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, fmt.Errorf("push: marshal key: %w", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})

	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, fs.ErrExist) {
			// Created concurrently by someone else: use theirs.
			return loadExisting(path)
		}
		return nil, fmt.Errorf("push: create keys: %w", err)
	}
	if _, err := f.Write(pemBytes); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return nil, fmt.Errorf("push: write keys: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return nil, fmt.Errorf("push: sync keys: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("push: close keys: %w", err)
	}
	return newKeys(priv)
}

func loadExisting(path string) (*Keys, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("push: read keys: %w", err)
	}
	k, err := parseKeys(data)
	if err != nil {
		return nil, fmt.Errorf("push: load keys %s: %w", path, err)
	}
	return k, nil
}

func parseKeys(data []byte) (*Keys, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, errors.New("no PEM block")
	}
	if block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("unexpected PEM type %q", block.Type)
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse PKCS#8: %w", err)
	}
	priv, ok := key.(*ecdsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("key is %T, want ECDSA P-256", key)
	}
	if priv.Curve != elliptic.P256() {
		return nil, errors.New("key is not on P-256")
	}
	return newKeys(priv)
}

func newKeys(priv *ecdsa.PrivateKey) (*Keys, error) {
	pub, err := priv.PublicKey.ECDH()
	if err != nil {
		return nil, fmt.Errorf("push: public key: %w", err)
	}
	if pub.Curve() != ecdh.P256() {
		return nil, errors.New("push: key is not on P-256")
	}
	return &Keys{priv: priv, pub: pub.Bytes()}, nil
}

// PublicKey returns the 65-byte uncompressed public point, the value the
// browser needs as applicationServerKey.
func (k *Keys) PublicKey() []byte {
	if k == nil {
		return nil
	}
	return append([]byte(nil), k.pub...)
}
