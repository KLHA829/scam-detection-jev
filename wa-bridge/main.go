package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func envFlagEnabled(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func watchParentStdin(ctx context.Context, r io.Reader, onEOF func()) <-chan struct{} {
	done := make(chan struct{})
	if r == nil {
		close(done)
		return done
	}
	go func() {
		defer close(done)
		buf := make([]byte, 256)
		for {
			if _, err := r.Read(buf); err != nil {
				if ctx.Err() == nil && onEOF != nil {
					onEOF()
				}
				return
			}
		}
	}()
	return done
}

func envOr(key, fallback string) string {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	return v
}

func parseMemoryLimit(raw string) (int64, bool, error) {
	value := strings.TrimSpace(raw)
	lower := strings.ToLower(value)
	if lower == "0" || lower == "off" || lower == "none" {
		return 0, false, nil
	}
	if value == "" {
		return 0, false, fmt.Errorf("memory limit is empty")
	}

	multipliers := []struct {
		suffix string
		factor int64
	}{
		{"kib", 1024},
		{"mib", 1024 * 1024},
		{"gib", 1024 * 1024 * 1024},
		{"kb", 1000},
		{"mb", 1000 * 1000},
		{"gb", 1000 * 1000 * 1000},
		{"b", 1},
		{"k", 1024},
		{"m", 1024 * 1024},
		{"g", 1024 * 1024 * 1024},
	}

	factor := int64(1)
	number := lower
	hasUnit := false
	for _, unit := range multipliers {
		if strings.HasSuffix(number, unit.suffix) {
			factor = unit.factor
			number = strings.TrimSuffix(number, unit.suffix)
			hasUnit = true
			break
		}
	}
	if number == "" {
		return 0, false, fmt.Errorf("memory limit %q is missing a byte count", raw)
	}
	base, err := strconv.ParseInt(number, 10, 64)
	if err != nil {
		return 0, false, fmt.Errorf("invalid memory limit %q", raw)
	}
	if base < 0 {
		return 0, false, fmt.Errorf("memory limit %q cannot be negative", raw)
	}
	if base == 0 {
		if hasUnit {
			return 0, false, fmt.Errorf("memory limit %q cannot be zero with a unit", raw)
		}
		return 0, false, nil
	}
	if base > (1<<63-1)/factor {
		return 0, false, fmt.Errorf("memory limit %q overflows int64", raw)
	}
	return base * factor, true, nil
}

func applyBridgeMemoryLimit() {
	if strings.TrimSpace(os.Getenv("GOMEMLIMIT")) != "" {
		return
	}
	limit, enabled, err := parseMemoryLimit(envOr("WA_BRIDGE_MEM_LIMIT", "64MiB"))
	if err != nil {
		log.Printf("wa-bridge: ignoring invalid WA_BRIDGE_MEM_LIMIT: %v", err)
		return
	}
	if enabled {
		debug.SetMemoryLimit(limit)
	}
}

func main() {
	applyBridgeMemoryLimit()
	host := envOr("WA_BRIDGE_HOST", "127.0.0.1")
	if !isLoopbackHost(host) {
		log.Fatalf("wa-bridge refuses non-loopback host %q (must be 127.0.0.1, localhost, or ::1)", host)
	}
	token := strings.TrimSpace(os.Getenv("WA_BRIDGE_TOKEN"))
	if token == "" {
		log.Fatalf("WA_BRIDGE_TOKEN is required so local processes cannot access the paired WhatsApp session")
	}
	port := envOr("WA_BRIDGE_PORT", "8767")
	dbPath := envOr("WA_BRIDGE_DB_PATH", "wa-bridge.db")
	logLevel := strings.ToUpper(envOr("WA_BRIDGE_LOG_LEVEL", "WARN"))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if envFlagEnabled("WA_BRIDGE_WATCH_STDIN") {
		watchParentStdin(ctx, os.Stdin, func() {
			log.Printf("wa-bridge: parent stdin closed; shutting down")
			stop()
		})
	}

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, logLevel)
	if err != nil {
		log.Fatalf("init wa-bridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	addr := net.JoinHostPort(normalizeBindHost(host), port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("listen %s: %v", addr, err)
	}

	srv := &http.Server{
		Handler:           NewBridgeHandler(bridge, token),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	errCh := make(chan error, 1)
	go func() {
		fmt.Printf("[INFO] wa-bridge listening on http://%s\n", ln.Addr().String())
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	if err := bridge.Start(ctx); err != nil {
		_ = bridge.Close()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(shutCtx)
		cancel()
		log.Fatalf("start wa-bridge: %v", err)
	}

	select {
	case <-ctx.Done():
		_ = bridge.Close()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(shutCtx)
		cancel()
	case err := <-errCh:
		if err != nil {
			_ = bridge.Close()
			log.Fatalf("wa-bridge server error: %v", err)
		}
	}
}
