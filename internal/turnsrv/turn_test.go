package turnsrv

import (
	"net"
	"testing"
)

func TestPermitBlocksInternalTargets(t *testing.T) {
	self := net.ParseIP("203.0.113.9")
	allow := permit(self)
	blocked := []string{"127.0.0.1", "10.1.2.3", "192.168.0.5", "172.16.0.1", "169.254.1.1", "0.0.0.0", "224.0.0.1", "203.0.113.9", "::1", "fd00::1"}
	for _, ip := range blocked {
		if allow(nil, net.ParseIP(ip)) {
			t.Errorf("%s must be refused", ip)
		}
	}
	for _, ip := range []string{"8.8.8.8", "93.184.216.34", "2606:4700::1111"} {
		if !allow(nil, net.ParseIP(ip)) {
			t.Errorf("%s must be allowed", ip)
		}
	}
}
