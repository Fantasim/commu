// Command commu runs the Commu server.
//
//	commu            run the server (same as "commu serve")
//	commu invite     print a one-time invite code (run on the server, uses the same database)
//	commu backup F   write a consistent copy of the database to file F
//	commu version
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"commu/internal/config"
	"commu/internal/server"
	"commu/internal/store"
	"commu/internal/turnsrv"
	"commu/web"
)

var version = "dev"

func main() {
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "invite":
		err = invite()
	case "backup":
		err = backup()
	case "version":
		fmt.Println(version)
	default:
		err = fmt.Errorf("unknown command %q (use serve, invite, backup or version)", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "commu:", err)
		os.Exit(1)
	}
}

func invite() error {
	cfg := config.LoadForCLI()
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		return err
	}
	defer st.Close()
	inv, err := st.CreateInvite(context.Background(), 0)
	if err != nil {
		return err
	}
	fmt.Printf("Invite code: %s (valid 48 hours, works once)\n", inv.Code)
	return nil
}

func backup() error {
	if len(os.Args) < 3 {
		return errors.New("usage: commu backup <file>")
	}
	st, err := store.Open(config.LoadForCLI().DataDir)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.Backup(context.Background(), os.Args[2]); err != nil {
		return err
	}
	fmt.Println("Backup written to", os.Args[2])
	return nil
}

func serve() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	st, err := store.Open(cfg.DataDir)
	if err != nil {
		return err
	}
	defer st.Close()

	static, err := web.FS()
	if err != nil {
		return fmt.Errorf("frontend files: %w", err)
	}
	srv := server.New(cfg, st, static, log)
	srv.Version = version

	if cfg.TurnEnable {
		t, err := turnsrv.Start(cfg)
		if err != nil {
			return err
		}
		defer t.Close()
		log.Info("turn server listening", "udp", cfg.TurnPort, "relay_ports", fmt.Sprintf("%d-%d", cfg.TurnMinPort, cfg.TurnMaxPort))
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() { // housekeeping
		tick := time.NewTicker(time.Hour)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if err := st.PurgeExpired(ctx); err != nil {
					log.Error("purge", "err", err)
				}
			}
		}
	}()

	hs := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	errc := make(chan error, 1)
	go func() { errc <- hs.ListenAndServe() }()
	log.Info("commu listening", "addr", cfg.Addr, "host", cfg.PublicHost, "version", version)

	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return hs.Shutdown(sctx)
	}
	return nil
}
