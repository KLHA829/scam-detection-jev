package main

import (
	"context"
	"errors"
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
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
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
	if got[1].Type != "ready" || got[1].ID != "" || got[2].ID == "" || got[2].ID == cursor.ID {
		t.Fatalf("expected a cursorless session snapshot then a recovered event with its original cursor, got %+v", got)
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
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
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

func TestEventHubHoldsGapReplayUntilBridgeIsReady(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	oldHub := newJournaledHub(t, store)
	oldHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(oldHub, "dm-before-restart")
	publishMessage(oldHub, "unblock-vote-before-crash")

	newHub := newJournaledHub(t, store)
	ch, cancel := newHub.SubscribeWithCursor(8, cursor.ID)
	defer cancel()
	if got, _ := drainEvents(t, ch); len(got) != 0 {
		t.Fatalf("gap replay must wait for ready, got %+v", got)
	}
	newHub.Publish(BridgeEvent{Type: "qr", Data: map[string]any{"qr": "code"}})
	publishMessage(newHub, "live-dm-before-ready")
	got, _ := drainEvents(t, ch)
	if len(got) != 1 || got[0].Type != "qr" || got[0].ID != "" {
		t.Fatalf("held subscriber must get only connection events, without a cursor, got %+v", got)
	}

	newHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	if _, closed := drainEvents(t, ch); !closed {
		t.Fatal("ready must close the held subscriber so it resumes from its cursor")
	}
	resumed, cancelResumed := newHub.SubscribeWithCursor(8, cursor.ID)
	defer cancelResumed()
	got, _ = drainEvents(t, resumed)
	var types []string
	for _, evt := range got {
		types = append(types, evt.Type)
	}
	ids := messageIDs(got)
	if fmt.Sprint(types) != "[replay_gap ready message message ready]" || got[1].ID != "" || fmt.Sprint(ids) != "[unblock-vote-before-crash live-dm-before-ready]" {
		t.Fatalf("expected gap, ready snapshot, recovered event, then the new run in order, got %v %v", types, ids)
	}
}

type failingJournal struct{ EventJournal }

func (failingJournal) JournalEventsAfter(context.Context, string, uint64) ([]BridgeEvent, bool, error) {
	return nil, false, errors.New("database is locked")
}

func TestEventHubClosesStreamWhenJournalUnreadable(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := NewEventHub()
	if err := hub.SetJournal(context.Background(), failingJournal{store}); err != nil {
		t.Fatalf("SetJournal: %v", err)
	}
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(hub, "dm-before-outage")
	for i := 0; i < maxReplayEvents+1; i++ {
		publishMessage(hub, fmt.Sprintf("later-%d", i))
	}

	ch, cancel := hub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, closed := drainEvents(t, ch)
	if !closed || len(got) != 1 || got[0].Type != "replay_gap" {
		t.Fatalf("unreadable journal must send only the gap and close so the client retries the same cursor, got closed=%v %+v", closed, got)
	}
	if gap, _ := got[0].Data.(map[string]any); gap["retry"] != true || gap["complete"] != false {
		t.Fatalf("expected retryable incomplete gap, got %+v", gap)
	}
}

func TestEventHubMarksGapIncompleteWhenJournalHasHole(t *testing.T) {
	store, db := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(hub, "dm-before-outage")
	lost := publishMessage(hub, "dm-never-journaled")
	for i := 0; i < maxReplayEvents+1; i++ {
		publishMessage(hub, fmt.Sprintf("later-%d", i))
	}
	if _, err := db.Exec(`DELETE FROM bridge_event_journal WHERE seq = $1`, int64(lost.Seq)); err != nil {
		t.Fatalf("delete journal row: %v", err)
	}

	ch, cancel := hub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if gap, _ := got[0].Data.(map[string]any); got[0].Type != "replay_gap" || gap["complete"] != false {
		t.Fatalf("a missing journal seq must make the gap incomplete, got %+v", got[0])
	}
}

func TestEventHubRestartReplayKeepsCursorOrder(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	oldHub := newJournaledHub(t, store)
	oldHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(oldHub, "dm-before-restart")

	newHub := newJournaledHub(t, store)
	newHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	for i := 0; i < maxReplayEvents+10; i++ {
		publishMessage(newHub, fmt.Sprintf("after-restart-%d", i))
	}

	ch, cancel := newHub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if gap, _ := got[0].Data.(map[string]any); got[0].Type != "replay_gap" || gap["complete"] != true {
		t.Fatalf("expected complete gap, got %+v", got[0])
	}
	if got[1].Type != "ready" {
		t.Fatalf("evicted ready must replay before the events published after it, got %+v", got[1])
	}
	for i := 2; i < len(got); i++ {
		if got[i].Seq != got[i-1].Seq+1 {
			t.Fatalf("replay must be in cursor order, seq %d after %d", got[i].Seq, got[i-1].Seq)
		}
	}
	if len(got) != maxReplayEvents+12 {
		t.Fatalf("expected gap + ready + %d DMs, got %d events", maxReplayEvents+10, len(got))
	}
}

func TestEventHubReplaysEvictedReadyOnSameEpochBurst(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(hub, "dm-before-disconnect")
	hub.Publish(BridgeEvent{Type: "disconnected", Data: map[string]any{"reason": "net"}})
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	for i := 0; i < maxReplayEvents+10; i++ {
		publishMessage(hub, fmt.Sprintf("after-reconnect-%d", i))
	}

	ch, cancel := hub.SubscribeWithCursor(1, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if gap, _ := got[0].Data.(map[string]any); got[0].Type != "replay_gap" || gap["complete"] != true {
		t.Fatalf("expected complete gap, got %+v", got[0])
	}
	if got[1].Type != "ready" {
		t.Fatalf("evicted same-epoch ready after cursor must replay before burst DMs, got %+v", got[1])
	}
	for i := 2; i < len(got); i++ {
		if got[i].Seq != got[i-1].Seq+1 {
			t.Fatalf("replay must stay in cursor order, seq %d after %d", got[i].Seq, got[i-1].Seq)
		}
	}
	if len(got) != maxReplayEvents+12 {
		t.Fatalf("expected gap + ready + %d DMs, got %d events", maxReplayEvents+10, len(got))
	}
}

func TestEventHubHoldsSameEpochResumeAfterDisconnectUntilReady(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(hub, "dm-before-disconnect")
	hub.Publish(BridgeEvent{Type: "vote_update", Data: map[string]any{"parentMessageId": "poll-1"}})
	hub.Publish(BridgeEvent{Type: "disconnected", Data: map[string]any{"reason": "net"}})

	ch, cancel := hub.SubscribeWithCursor(8, cursor.ID)
	defer cancel()
	if got, closed := drainEvents(t, ch); closed || len(got) != 0 {
		t.Fatalf("same-epoch resume while disconnected must wait for ready, got closed=%v %+v", closed, got)
	}

	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	if _, closed := drainEvents(t, ch); !closed {
		t.Fatal("ready must close the held subscriber so it resumes from its cursor")
	}

	resumed, cancelResumed := hub.SubscribeWithCursor(8, cursor.ID)
	defer cancelResumed()
	got, closed := drainEvents(t, resumed)
	if closed {
		t.Fatal("resumed stream must stay open")
	}
	var types []string
	for _, evt := range got {
		types = append(types, evt.Type)
	}
	if fmt.Sprint(types) != "[ready vote_update disconnected ready]" || got[0].ID != "" ||
		got[0].Data.(map[string]any)["selfWid"] != "85299990000@c.us" {
		t.Fatalf("expected a cursorless owner snapshot before the vote, got %+v", got)
	}
	if got[0].Superseded || got[1].Superseded || !got[2].Superseded || got[3].Superseded {
		t.Fatalf("only the historical disconnect may be superseded: %+v", got)
	}
	hub.Publish(BridgeEvent{Type: "disconnected", Data: map[string]any{"reason": "net"}})
	if live, _ := drainEvents(t, resumed); len(live) != 1 || live[0].Superseded {
		t.Fatalf("a live disconnect must still invalidate the session: %+v", live)
	}
}
