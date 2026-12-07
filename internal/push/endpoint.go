package push

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
)

// pushHosts are the push services Commu delivers to. An endpoint host must be
// one of these or a subdomain of one.
var pushHosts = []string{
	"fcm.googleapis.com",                // Chrome, Android, Opera, Samsung
	"jmt17.google.com",                  // Chromium builds without Google keys (same Google push service)
	"updates.push.services.mozilla.com", // Firefox
	"push.services.mozilla.com",
	"web.push.apple.com", // Safari, iOS home-screen apps
	"push.apple.com",
	"notify.windows.com", // Edge (WNS)
	"wns.windows.com",
}

const maxEndpointLen = 2048

// ValidEndpoint reports whether raw is a push endpoint Commu may POST to:
// https, no userinfo, default port, host equal to or a subdomain of a known
// push service. Everything else is refused so a subscription cannot turn the
// server into a request relay.
func ValidEndpoint(raw string) bool {
	if raw == "" || len(raw) > maxEndpointLen {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if u.Scheme != "https" || u.Opaque != "" || u.User != nil {
		return false
	}
	if p := u.Port(); p != "" && p != "443" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return false // IP literal
	}
	for _, h := range pushHosts {
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}

// audience returns the RFC 8292 "aud" claim for an endpoint: the origin of
// the push resource (scheme://host, port only when not the default).
func audience(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("parse endpoint: %w", err)
	}
	if u.Scheme != "https" || u.Host == "" {
		return "", errors.New("endpoint is not an https URL")
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if p := u.Port(); p != "" && p != "443" {
		host += ":" + p
	}
	return "https://" + host, nil
}

// blockedPrefixes are special-purpose ranges not covered by the netip
// predicates (CGNAT of RFC 6598, documentation, benchmarking, reserved).
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // CGNAT
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001:db8::/32"),
}

// publicAddr reports whether ip is a public unicast address worth dialing.
func publicAddr(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	for _, p := range blockedPrefixes {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

// errNotPublic is returned by the dialer when DNS led to a non-public address.
var errNotPublic = errors.New("push: refusing to dial a non-public address")

// dialControl is the net.Dialer Control hook: it runs after DNS resolution,
// on the exact address about to be connected.
func dialControl(network, address string, _ syscall.RawConn) error {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return fmt.Errorf("push: refusing network %q", network)
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("push: dial address: %w", err)
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return fmt.Errorf("push: dial address: %w", err)
	}
	if !publicAddr(ip) {
		return errNotPublic
	}
	return nil
}
