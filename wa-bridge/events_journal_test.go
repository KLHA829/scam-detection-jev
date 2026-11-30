package main

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
)

func newJournaledHub(t *testing.T, store *BridgeStore) *EventHub {
	t.Helper()
	hub := NewEventHub()
	if err := hub.SetJournal(context.Background(), store); err != nil {
		t.Fatalf("SetJournal: %v", err)
	}
	return hub
}

func TestEventHubRecoversEvictedEventsFromJournal(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	cursor := publishMessage(hub, "dm-before-outage")
	publishMessage(hub, "scam-dm-during-outage")
	for i := 0; i < maxReplayEvents+40; i++ {
		publishMessage(hub, fmt.Sprintf("later-%d", i))
	}

	ch, cancel := hub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, closed := drainEvents(t, ch)
	if closed {
		t.Fatal("replay must not close the subscriber")
	}
	if got[0].Type != "replay_gap" {
		t.Fatalf("expected replay_gap first, got %+v", got[0])
	}
	if gap, _ := got[0].Data.(map[string]any); gap["complete"] != true || gap["recovered"] != 41 {
		t.Fatalf("expected complete gap recovering 41 evicted events, got %+v", gap)
	}
	ids := messageIDs(got)
	want := maxReplayEvents + 41
	if len(ids) != want || ids[0] != "scam-dm-during-outage" || ids[len(ids)-1] != fmt.Sprintf("later-%d", maxReplayEvents+39) {
		t.Fatalf("expected every event after the cursor exactly once in order (%d), got %d first=%v", want, len(ids), ids[:min(2, len(ids))])
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if seen[id] {
			t.Fatalf("event %s replayed twice", id)
		}
		seen[id] = true
	}
}

func TestEventHubRecoversEventsAcrossBridgeRestart(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	oldHub := newJournaledHub(t, store)
	oldHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"wid": "85299990000@c.us"}})
	cursor := publishMessage(oldHub, "dm-before-restart")
	publishMessage(oldHub, "scam-dm-before-crash")

	newHub := newJournaledHub(t, store)
	newHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"wid": "85299990000@c.us"}})
	publishMessage(newHub, "dm-after-restart")

	ch, cancel := newHub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if got[0].Type != "replay_gap" {
		t.Fatalf("expected replay_gap first, got %+v", got[0])
	}
	if gap, _ := got[0].Data.(map[string]any); gap["complete"] != true || gap["recovered"] != 1 {
		t.Fatalf("expected complete gap recovering the pre-restart DM, got %+v", gap)
	}
	if got[1].ID == "" || got[1].ID == cursor.ID {
		t.Fatalf("recovered events must keep their original cursor id, got %q", got[1].ID)
	}
	ids := messageIDs(got)
	if len(ids) != 2 || ids[0] != "scam-dm-before-crash" || ids[1] != "dm-after-restart" {
		t.Fatalf("expected the old-epoch DM then the new-epoch DM, got %v", ids)
	}
}

func TestEventHubMarksGapIncompleteWhenJournalPrunedPastCursor(t *testing.T) {
	ctx := context.Background()
	db, err := openBridgeSQLite(ctx, filepath.Join(t.TempDir(), "bridge.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()
	store, err := newBridgeStoreWithLimits(ctx, db, 10, 10, 1)
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	store.maxJournalEvents = 3
	hub := newJournaledHub(t, store)
	cursor := publishMessage(hub, "dm-before-outage")
	for i := 0; i < maxReplayEvents+5; i++ {
		publishMessage(hub, fmt.Sprintf("later-%d", i))
	}

	ch, cancel := hub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if got[0].Type != "replay_gap" {
		t.Fatalf("expected replay_gap first, got %+v", got[0])
	}
	if gap, _ := got[0].Data.(map[string]any); gap["complete"] != false {
		t.Fatalf("journal pruned past the cursor must report an incomplete gap, got %+v", gap)
	}
}
