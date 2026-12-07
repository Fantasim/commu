// Package turnsrv runs the embedded STUN/TURN server used by calls.
package turnsrv

import (
	"fmt"
	"net"

	"commu/internal/config"
	"github.com/pion/logging"
	"github.com/pion/turn/v4"
)

// Start listens on UDP and serves STUN plus authenticated TURN relaying.
func Start(cfg config.Config) (*turn.Server, error) {
	pub := net.ParseIP(cfg.TurnPublicIP)
	if pub == nil {
		return nil, fmt.Errorf("invalid COMMU_TURN_PUBLIC_IP %q", cfg.TurnPublicIP)
	}
	if cfg.TurnMinPort <= 0 || cfg.TurnMaxPort < cfg.TurnMinPort || cfg.TurnMaxPort > 65535 {
		return nil, fmt.Errorf("invalid TURN relay port range %d-%d", cfg.TurnMinPort, cfg.TurnMaxPort)
	}
	udp, err := net.ListenPacket("udp4", fmt.Sprintf("0.0.0.0:%d", cfg.TurnPort))
	if err != nil {
		return nil, fmt.Errorf("listen on udp %d: %w", cfg.TurnPort, err)
	}
	lf := logging.NewDefaultLoggerFactory()
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:         "commu",
		AuthHandler:   turn.LongTermTURNRESTAuthHandler(cfg.TurnSecret, lf.NewLogger("turn-auth")),
		LoggerFactory: lf,
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: udp,
			RelayAddressGenerator: &turn.RelayAddressGeneratorPortRange{
				RelayAddress: pub,
				Address:      "0.0.0.0",
				MinPort:      uint16(cfg.TurnMinPort),
				MaxPort:      uint16(cfg.TurnMaxPort),
			},
			PermissionHandler: permit(pub),
		}},
	})
	if err != nil {
		_ = udp.Close()
		return nil, fmt.Errorf("start turn server: %w", err)
	}
	return srv, nil
}

// permit refuses to relay to loopback, private and link-local addresses, and to the server's own public IP,
// so an authenticated caller cannot use the relay to reach services on this machine or its network.
func permit(self net.IP) turn.PermissionHandler {
	return func(_ net.Addr, peer net.IP) bool {
		switch {
		case peer == nil, peer.IsLoopback(), peer.IsPrivate(), peer.IsLinkLocalUnicast(), peer.IsLinkLocalMulticast(),
			peer.IsMulticast(), peer.IsUnspecified(), peer.Equal(self):
			return false
		}
		return true
	}
}
