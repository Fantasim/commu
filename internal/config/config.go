// Package config reads every setting from the environment, once, at startup.
package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Config holds the process settings.
type Config struct {
	Addr         string // HTTP listen address, e.g. 127.0.0.1:8090
	DataDir      string // folder holding commu.db
	PublicHost   string // e.g. private.arysociety.com, used for the websocket origin check and CSP
	DevMode      bool   // false = cookies are Secure and the host must match
	GatePassword string // the shared site password
	Secret       string // HMAC key for the gate cookie and fake salts (>= 32 chars)

	TurnEnable   bool
	TurnPublicIP string // public IPv4 address relayed candidates advertise
	TurnPort     int    // UDP port for STUN/TURN
	TurnMinPort  int    // relay port range
	TurnMaxPort  int
	TurnSecret   string // shared secret for time-limited TURN credentials
}

// Load reads and validates the environment.
func Load() (Config, error) {
	c := Config{
		Addr:         env("COMMU_ADDR", "127.0.0.1:8090"),
		DataDir:      env("COMMU_DATA_DIR", "./data"),
		PublicHost:   env("COMMU_PUBLIC_HOST", "localhost:8090"),
		DevMode:      envBool("COMMU_DEV_MODE", false),
		GatePassword: os.Getenv("COMMU_GATE_PASSWORD"),
		Secret:       os.Getenv("COMMU_SECRET"),
		TurnEnable:   envBool("COMMU_TURN_ENABLE", false),
		TurnPublicIP: os.Getenv("COMMU_TURN_PUBLIC_IP"),
		TurnPort:     envInt("COMMU_TURN_PORT", 3478),
		TurnMinPort:  envInt("COMMU_TURN_MIN_PORT", 49160),
		TurnMaxPort:  envInt("COMMU_TURN_MAX_PORT", 49260),
		TurnSecret:   os.Getenv("COMMU_TURN_SECRET"),
	}
	var errs []string
	if c.GatePassword == "" {
		errs = append(errs, "COMMU_GATE_PASSWORD is required")
	}
	if len(c.Secret) < 32 {
		errs = append(errs, "COMMU_SECRET must be at least 32 characters")
	}
	if c.TurnEnable {
		if c.TurnPublicIP == "" {
			errs = append(errs, "COMMU_TURN_PUBLIC_IP is required when TURN is enabled")
		}
		if len(c.TurnSecret) < 32 {
			errs = append(errs, "COMMU_TURN_SECRET must be at least 32 characters when TURN is enabled")
		}
	}
	if len(errs) > 0 {
		return c, errors.New(strings.Join(errs, "; "))
	}
	return c, nil
}

// LoadForCLI is like Load but only needs the data directory (used by `commu invite`).
func LoadForCLI() Config {
	return Config{DataDir: env("COMMU_DATA_DIR", "./data"), PublicHost: env("COMMU_PUBLIC_HOST", "localhost:8090")}
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envBool(k string, d bool) bool {
	v := os.Getenv(k)
	if v == "" {
		return d
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ignoring %s=%q: not a boolean\n", k, v)
		return d
	}
	return b
}

func envInt(k string, d int) int {
	v := os.Getenv(k)
	if v == "" {
		return d
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ignoring %s=%q: not a number\n", k, v)
		return d
	}
	return n
}
