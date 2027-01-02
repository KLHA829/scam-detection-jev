package main

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types/events"
)

type streamRestartRoundTripFunc func(*http.Request) (*http.Response, error)

func (f streamRestartRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

const streamRestartRetryWait = 8 * time.Second

func TestStreamRestartSurvivesOneFailedDial(t *testing.T) {
	for _, tc := range []struct {
		name       string
		justPaired bool
	}{
		{"in the middle of a session", false},
		{"right after the QR scan", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			bridge := newLoggedInTestBridge(t, ctx)
			cli := bridge.currentClient()
			dials := make(chan time.Time, 16)
			cli.SetWebsocketHTTPClient(&http.Client{Transport: streamRestartRoundTripFunc(func(*http.Request) (*http.Response, error) {
				dials <- time.Now()
				return nil, errors.New("dial tcp: lookup web.whatsapp.com: temporary failure in name resolution")
			})})
			if tc.justPaired {
				bridge.mu.Lock()
				bridge.connected, bridge.loggedIn = false, false
				bridge.mu.Unlock()
				cli.DangerousInternals().ExpectDisconnect()
				bridge.handleEvent(&events.PairSuccess{ID: *cli.Store.ID})
			}
			told, unsubscribe := bridge.hub.Subscribe(16)
			defer unsubscribe()

			cli.DangerousInternals().HandleStreamError(ctx, &waBinary.Node{
				Tag:   "stream:error",
				Attrs: waBinary.Attrs{"code": "515"},
			})
			select {
			case <-dials:
			case <-time.After(5 * time.Second):
				t.Fatal("no reconnect attempt at all")
			}
			select {
			case <-dials:
			case <-time.After(streamRestartRetryWait):
				health := bridge.Health()
				sent := []string{}
				for len(told) > 0 {
					sent = append(sent, (<-told).Type)
				}
				t.Fatalf("no second attempt in %v; socket connected=%v, health state=%q connected=%v; events=%v",
					streamRestartRetryWait, cli.IsConnected(), health.State, health.Connected, sent)
			}

			deadline := time.Now().Add(2 * time.Second)
			var sawDisconnected bool
			for !sawDisconnected && time.Now().Before(deadline) {
				select {
				case evt := <-told:
					if evt.Type == "disconnected" {
						sawDisconnected = true
					}
				case <-time.After(50 * time.Millisecond):
				}
			}
			if !sawDisconnected {
				t.Fatalf("expected disconnected event after failed 515 reconnect")
			}
			health := bridge.Health()
			if health.Connected || health.State == "ready" {
				t.Fatalf("health must not stay ready/connected after failed 515 reconnect, got %+v", health)
			}
		})
	}
}

func TestStreamRestartOrdinaryDropKeepsRetrying(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge := newLoggedInTestBridge(t, ctx)
	cli := bridge.currentClient()
	dials := make(chan time.Time, 16)
	cli.SetWebsocketHTTPClient(&http.Client{Transport: streamRestartRoundTripFunc(func(*http.Request) (*http.Response, error) {
		dials <- time.Now()
		return nil, errors.New("dial tcp: lookup web.whatsapp.com: temporary failure in name resolution")
	})})
	go cli.DangerousInternals().AutoReconnect(ctx)
	for attempt := 1; attempt <= 3; attempt++ {
		select {
		case <-dials:
		case <-time.After(8 * time.Second):
			t.Fatalf("attempt %d never came", attempt)
		}
	}
}

func TestStreamRestartCloseDuringReconnectExitsCleanly(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	cli := bridge.currentClient()
	dialEntered := make(chan struct{}, 4)
	cli.SetWebsocketHTTPClient(&http.Client{Transport: streamRestartRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		select {
		case dialEntered <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})})
	cli.DangerousInternals().HandleStreamError(ctx, &waBinary.Node{
		Tag:   "stream:error",
		Attrs: waBinary.Attrs{"code": "515"},
	})
	select {
	case <-dialEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("515 reconnect never started dialing")
	}
	done := make(chan error, 1)
	go func() { done <- bridge.Close() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("bridge.Close failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("bridge.Close hung during 515 reconnect")
	}
}
