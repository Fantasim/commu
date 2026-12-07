package server

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"strings"
	"sync"
	"testing"
	"time"

	"commu/internal/push"
)

// fakePush records what would be pushed, and can play a push service that forgot the subscription.
type fakePush struct {
	mu   sync.Mutex
	got  []string // "endpoint|payload"
	gone bool
	ch   chan struct{}
}

func (f *fakePush) Send(_ context.Context, sub push.Subscription, msg push.Message) error {
	f.mu.Lock()
	f.got = append(f.got, sub.Endpoint+"|"+string(msg.Payload))
	gone := f.gone
	f.mu.Unlock()
	f.ch <- struct{}{}
	if gone {
		return push.ErrGone
	}
	return nil
}

func (f *fakePush) wait(t *testing.T, want bool) string {
	t.Helper()
	select {
	case <-f.ch:
		if !want {
			t.Fatalf("no push expected")
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.got[len(f.got)-1]
	case <-time.After(400 * time.Millisecond):
		if want {
			t.Fatalf("a push was expected")
		}
		return ""
	}
}

func browserKeys(t *testing.T) (string, string) {
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return b64u.EncodeToString(k.PublicKey().Bytes()), rnd(16)
}

func TestPushGoesToDevicesNotLookingAtCommu(t *testing.T) {
	e := newEnv(t)
	fp := &fakePush{ch: make(chan struct{}, 10)}
	e.srv.pusher = fp
	e.srv.validEndpoint = func(u string) bool { return strings.HasPrefix(u, "https://push.example/") }
	a := e.register("alice", e.operatorInvite())
	b := e.register("bobby", e.operatorInvite())
	conv := befriend(t, a, b)
	p256dh, auth := browserKeys(t)

	if code, _ := b.do("POST", "/api/push/subscribe", map[string]string{"endpoint": "http://10.0.0.1/x", "p256dh": p256dh, "auth": auth}); code != 400 {
		t.Fatalf("an endpoint outside the push services must be refused: %d", code)
	}
	if code, _ := b.do("POST", "/api/push/subscribe", map[string]string{"endpoint": "https://push.example/bobby", "p256dh": p256dh, "auth": auth}); code != 204 {
		t.Fatalf("subscribe: %d", code)
	}
	sendMsg := func() {
		if code, _ := a.do("POST", "/api/conversations/"+conv+"/messages", map[string]string{"iv": rnd(12), "ct": rnd(40)}); code != 201 {
			t.Fatalf("send: %d", code)
		}
	}
	// Bobby's app is closed: a push, with only the kind and the conversation.
	sendMsg()
	if got := fp.wait(t, true); got != `https://push.example/bobby|{"c":"`+conv+`","t":"msg"}` {
		t.Fatalf("push: %s", got)
	}
	// Bobby has Commu on screen: no push.
	ws := b.dial(t)
	send(t, ws, map[string]any{"t": "visible", "v": true})
	time.Sleep(100 * time.Millisecond)
	sendMsg()
	fp.wait(t, false)
	// He switches away: pushes again.
	send(t, ws, map[string]any{"t": "visible", "v": false})
	time.Sleep(100 * time.Millisecond)
	sendMsg()
	fp.wait(t, true)
	// The push service says the subscription is dead: it is forgotten.
	fp.mu.Lock()
	fp.gone = true
	fp.mu.Unlock()
	sendMsg()
	fp.wait(t, true)
	time.Sleep(100 * time.Millisecond)
	if subs, _ := e.st.PushSubs(context.Background(), b.id); len(subs) != 0 {
		t.Fatalf("a dead subscription must be removed, have %d", len(subs))
	}
	// Subscribed again, then signing out ends it.
	fp.mu.Lock()
	fp.gone = false
	fp.mu.Unlock()
	b.do("POST", "/api/push/subscribe", map[string]string{"endpoint": "https://push.example/bobby", "p256dh": p256dh, "auth": auth})
	if code, _ := b.do("POST", "/api/logout", nil); code != 204 {
		t.Fatalf("logout: %d", code)
	}
	sendMsg()
	fp.wait(t, false)
}

func TestPushTestReachesOnlyThisDevice(t *testing.T) {
	e := newEnv(t)
	fp := &fakePush{ch: make(chan struct{}, 10)}
	e.srv.pusher = fp
	e.srv.validEndpoint = func(u string) bool { return strings.HasPrefix(u, "https://push.example/") }
	a := e.register("alice", e.operatorInvite())
	if code, _ := a.do("POST", "/api/push/test", nil); code != 404 {
		t.Fatalf("no subscription yet: %d", code)
	}
	p256dh, auth := browserKeys(t)
	a.do("POST", "/api/push/subscribe", map[string]string{"endpoint": "https://push.example/alice", "p256dh": p256dh, "auth": auth})
	if code, _ := a.do("POST", "/api/push/test", nil); code != 204 {
		t.Fatalf("test: %d", code)
	}
	if got := fp.wait(t, true); !strings.HasSuffix(got, `|{"t":"test"}`) {
		t.Fatalf("test push: %s", got)
	}
}
