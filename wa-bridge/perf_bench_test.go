package main

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func benchmarkBridgeStore(b *testing.B, fn func(*BridgeStore)) {
	b.Helper()
	ctx := context.Background()
	db, err := openBridgeSQLite(ctx, filepath.Join(b.TempDir(), "bridge.db"))
	if err != nil {
		b.Fatalf("open sqlite: %v", err)
	}
	store, err := newBridgeStoreWithLimits(ctx, db, maxStoredMessages, maxStoredPolls, 1<<30)
	if err != nil {
		_ = db.Close()
		b.Fatalf("new store: %v", err)
	}
	b.Cleanup(func() {
		_ = store.Close()
		_ = db.Close()
	})
	b.ReportAllocs()
	b.ResetTimer()
	fn(store)
}

func benchmarkClearMarkers(b *testing.B, store *BridgeStore, ctx context.Context, jids []string) {
	b.Helper()
	for _, jid := range jids {
		if err := store.MarkUnreconciledContact(ctx, jid); err != nil {
			b.Fatalf("mark: %v", err)
		}
	}
}

func BenchmarkClearUnreconciledContactsLoop(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		jids := make([]string, 200)
		for i := range jids {
			jids[i] = fmt.Sprintf("8526%07d@s.whatsapp.net", i)
		}
		for i := 0; i < b.N; i++ {
			b.StopTimer()
			benchmarkClearMarkers(b, store, ctx, jids)
			b.StartTimer()
			for _, jid := range jids {
				if err := store.ClearUnreconciledContact(ctx, jid); err != nil {
					b.Fatalf("clear: %v", err)
				}
			}
		}
	})
}

func BenchmarkClearUnreconciledContactsBatch(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		jids := make([]string, 200)
		for i := range jids {
			jids[i] = fmt.Sprintf("8526%07d@s.whatsapp.net", i)
		}
		for i := 0; i < b.N; i++ {
			b.StopTimer()
			benchmarkClearMarkers(b, store, ctx, jids)
			b.StartTimer()
			if err := store.ClearUnreconciledContacts(ctx, jids); err != nil {
				b.Fatalf("clear: %v", err)
			}
		}
	})
}

func BenchmarkSaveMessage(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		for i := 0; i < b.N; i++ {
			err := store.SaveMessage(ctx, StoredMessage{
				ID:        fmt.Sprintf("msg-%d", i),
				ChatJID:   "85261112222@c.us",
				SenderJID: "85261112222@c.us",
				MsgType:   "chat",
				Body:      "hello benchmark message",
				Timestamp: time.Unix(1700000000+int64(i), 0),
			})
			if err != nil {
				b.Fatalf("save: %v", err)
			}
		}
	})
}

func BenchmarkGetMessage(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		if err := store.SaveMessage(ctx, StoredMessage{
			ID:        "msg-target",
			ChatJID:   "85261112222@c.us",
			SenderJID: "85261112222@c.us",
			MsgType:   "chat",
			Body:      "hello benchmark message",
			Timestamp: time.Unix(1700000000, 0),
		}); err != nil {
			b.Fatalf("seed: %v", err)
		}
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, ok, err := store.GetMessage(ctx, "msg-target"); err != nil || !ok {
				b.Fatalf("get: %v %v", ok, err)
			}
		}
	})
}

func BenchmarkAppendJournalEvent(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		if _, err := store.StartJournalEpoch(ctx, "bench-epoch"); err != nil {
			b.Fatalf("epoch: %v", err)
		}
		for i := 0; i < b.N; i++ {
			err := store.AppendJournalEvent(ctx, "bench-epoch", BridgeEvent{
				Type: "message",
				Data: map[string]any{"id": fmt.Sprintf("m-%d", i)},
			})
			if err != nil {
				b.Fatalf("append: %v", err)
			}
		}
	})
}

func BenchmarkJournalEventsAfter(b *testing.B) {
	ctx := context.Background()
	benchmarkBridgeStore(b, func(store *BridgeStore) {
		if _, err := store.StartJournalEpoch(ctx, "bench-epoch"); err != nil {
			b.Fatalf("epoch: %v", err)
		}
		if err := store.BindJournalOwner(ctx, "bench-epoch", "owner@c.us"); err != nil {
			b.Fatalf("bind owner: %v", err)
		}
		for i := uint64(1); i <= 300; i++ {
			err := store.AppendJournalEvent(ctx, "bench-epoch", BridgeEvent{
				Seq:  i,
				Type: "message",
				Data: map[string]any{"id": fmt.Sprintf("m-%d", i)},
			})
			if err != nil {
				b.Fatalf("append: %v", err)
			}
		}
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			evts, known, err := store.JournalEventsAfter(ctx, "bench-epoch", 0, "owner@c.us")
			if err != nil || !known || len(evts) != 300 {
				b.Fatalf("journal after: len=%d known=%v err=%v", len(evts), known, err)
			}
		}
	})
}

func BenchmarkEventHubPublish(b *testing.B) {
	hub := NewEventHub()
	data := map[string]any{"id": 1}
	for i := 0; i < maxReplayEvents; i++ {
		hub.Publish(BridgeEvent{Type: "message", Data: data})
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hub.Publish(BridgeEvent{Type: "message", Data: data})
	}
}
