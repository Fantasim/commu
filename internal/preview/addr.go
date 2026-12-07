package preview

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"syscall"
)

// blockedPrefixes are ranges that are never reachable from a preview fetch, on top of
// what netip already classifies (loopback, private, link-local, multicast, unspecified).
var blockedPrefixes = func() []netip.Prefix {
	list := []string{
		"0.0.0.0/8",       // "this network"
		"10.0.0.0/8",      // RFC 1918
		"100.64.0.0/10",   // CGNAT
		"127.0.0.0/8",     // loopback
		"169.254.0.0/16",  // link-local, cloud metadata
		"172.16.0.0/12",   // RFC 1918
		"192.0.0.0/24",    // IETF protocol assignments
		"192.0.2.0/24",    // TEST-NET-1
		"192.88.99.0/24",  // 6to4 relay anycast
		"192.168.0.0/16",  // RFC 1918
		"198.18.0.0/15",   // benchmarking
		"198.51.100.0/24", // TEST-NET-2
		"203.0.113.0/24",  // TEST-NET-3
		"224.0.0.0/4",     // multicast
		"240.0.0.0/4",     // reserved, includes broadcast
		"::/96",           // unspecified, loopback, IPv4-compatible
		"::ffff:0:0:0/96", // IPv4-translated
		"64:ff9b::/96",    // NAT64, embeds IPv4
		"64:ff9b:1::/48",  // local-use NAT64
		"100::/64",        // discard
		"2001::/23",       // IETF protocol assignments, Teredo
		"2001:db8::/32",   // documentation
		"2002::/16",       // 6to4, embeds IPv4
		"3fff::/20",       // documentation (RFC 9637)
		"fc00::/7",        // unique local
		"fe80::/10",       // link-local
		"fec0::/10",       // site-local (deprecated)
		"ff00::/8",        // multicast
	}
	out := make([]netip.Prefix, 0, len(list))
	for _, s := range list {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// publicIP reports whether ip is a public unicast address a preview may connect to.
func publicIP(ip net.IP) bool {
	a, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() ||
		a.IsMulticast() || a.IsUnspecified() {
		return false
	}
	for _, p := range blockedPrefixes {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// standardPort allows only the default web ports.
func standardPort(port string) bool {
	return port == "80" || port == "443"
}

// checkURL applies the scheme, host, port and length rules to a URL before any request.
func (f *Fetcher) checkURL(u *url.URL) error {
	if len(u.String()) > maxURLLen {
		return fmt.Errorf("url longer than %d characters: %w", maxURLLen, ErrBlocked)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("scheme %q: %w", u.Scheme, ErrBlocked)
	}
	if u.User != nil {
		return fmt.Errorf("url with credentials: %w", ErrBlocked)
	}
	if u.Opaque != "" {
		return fmt.Errorf("opaque url: %w", ErrBlocked)
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("empty host: %w", ErrBlocked)
	}
	if port := u.Port(); port != "" && !f.allowPort(port) {
		return fmt.Errorf("port %s: %w", port, ErrBlocked)
	}
	if a, err := netip.ParseAddr(host); err == nil {
		if a.Zone() != "" || !f.allowIP(net.IP(a.AsSlice())) {
			return fmt.Errorf("address %s: %w", host, ErrBlocked)
		}
	}
	return nil
}

// control runs on every outgoing socket, after DNS resolution and before connect, so it
// checks the address actually dialled (DNS rebinding cannot slip past it).
func (f *Fetcher) control(_, address string, _ syscall.RawConn) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("dial address %q: %w", address, ErrBlocked)
	}
	ip := net.ParseIP(host)
	if ip == nil || !f.allowIP(ip) {
		return fmt.Errorf("dial address %s: %w", host, ErrBlocked)
	}
	if !f.allowPort(port) {
		return fmt.Errorf("dial port %s: %w", port, ErrBlocked)
	}
	return nil
}
