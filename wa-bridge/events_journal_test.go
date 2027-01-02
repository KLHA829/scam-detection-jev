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
	oldHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(oldHub, "dm-before-restart")
	publishMessage(oldHub, "scam-dm-before-crash")
	if err := oldHub.CloseJournal(t.Context()); err != nil {
		t.Fatal(err)
	}

	newHub := newJournaledHub(t, store)
	newHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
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

func (failingJournal) JournalEventsAfter(context.Context, string, uint64, string) ([]BridgeEvent, bool, error) {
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
	if err := oldHub.CloseJournal(t.Context()); err != nil {
		t.Fatal(err)
	}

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

func TestEventHubSupersedesIntermediateReadyOnReplay(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	defer hub.Close()
	ready := func(session string) {
		hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us", "sessionId": session}})
	}
	ready("initial")
	cursor := formatEventCursor(hub.epoch, 1)
	publishMessage(hub, "scam")
	for _, session := range []string{"historical", "current"} {
		hub.Publish(BridgeEvent{Type: "disconnected", Data: map[string]any{"reason": "disconnected"}})
		ready(session)
	}

	ch, cancel := hub.SubscribeWithCursor(8, cursor)
	defer cancel()
	events, closed := drainEvents(t, ch)
	var order []string
	for _, evt := range events {
		kind := evt.Type
		if kind == "ready" {
			kind += "/" + evt.Data.(map[string]any)["sessionId"].(string)
		}
		order = append(order, fmt.Sprintf("%d:%s:%t", evt.Seq, kind, evt.Superseded))
	}
	want := "[0:ready/current:false 2:message:false 3:disconnected:true 4:ready/historical:true 5:disconnected:true 6:ready/current:false]"
	if closed || fmt.Sprint(order) != want || events[0].ID != "" {
		t.Fatalf("expected current snapshot then ordered replay with obsolete transitions superseded, got %v", order)
	}
}

func TestPreReadyAndCursorRecoveryBoundaries(t *testing.T) {
	for _, count := range []int{200, 201, 256, 257, 300} {
		count := count
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			t.Parallel()
			store, _ := newTestBridgeStore(t)
			hub := newJournaledHub(t, store)
			waiting, stop := hub.SubscribeWithCursor(1, "")
			defer stop()
			for i := range count {
				publishMessage(hub, fmt.Sprint(i))
			}
			hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{}})
			if got, closed := drainEvents(t, waiting); closed || len(got) != 0 {
				t.Fatalf("events acknowledged before identity was known: %d, closed=%v", len(got), closed)
			}
			hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "owner@c.us"}})
			if _, closed := drainEvents(t, waiting); !closed {
				t.Fatal("verified readiness must resume from the same position")
			}

			check := func(cursor string) {
				t.Helper()
				ch, cancel := hub.SubscribeWithCursor(1, cursor)
				defer cancel()
				got, closed := drainEvents(t, ch)
				if closed || len(messageIDs(got)) != count {
					t.Fatalf("got %d of %d DMs, closed=%v", len(messageIDs(got)), count, closed)
				}
				for i, id := range messageIDs(got) {
					if id != fmt.Sprint(i) {
						t.Fatalf("DM %d was %q", i, id)
					}
				}
				if got[0].Type == "replay_gap" && got[0].Data.(map[string]any)["complete"] != true {
					t.Fatalf("complete burst falsely reported lost: %+v", got[0])
				}
			}
			check("") // The first subscriber can prove nothing was delivered before readiness.
			anchor := publishMessage(hub, "cursor")
			for i := range count {
				publishMessage(hub, fmt.Sprint(i))
			}
			check(anchor.ID)
			for _, bad := range []string{"", "bad", "unknown:1", formatEventCursor(hub.epoch, hub.nextSeq+1)} {
				ch, cancel := hub.SubscribeWithCursor(1, bad)
				got, _ := drainEvents(t, ch)
				cancel()
				if len(got) != 1 || got[0].Type != "replay_gap" || got[0].Data.(map[string]any)["complete"] != false ||
					got[0].ID != formatEventCursor(hub.epoch, hub.nextSeq) {
					t.Fatalf("cursor %q must report uncertainty at the live boundary, got %d events", bad, len(got))
				}
			}
		})
	}
}

func TestJournalTailAcrossSQLiteReopen(t *testing.T) {
	for _, tc := range []struct {
		name      string
		complete  bool
		recovered int
	}{
		{"clean", true, 1},
		{"crash", false, 1},
		{"failed final append", false, 0},
		{"deleted final row", false, 0},
		{"missing cursor row", false, 0},
		{"unbound legacy epoch", false, 0},
		{"different owner", false, 0},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			path := filepath.Join(t.TempDir(), "bridge.db")
			open := func() *BridgeStore {
				db, err := openBridgeSQLite(t.Context(), path)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = db.Close() })
				store, err := NewBridgeStore(t.Context(), db)
				if err != nil {
					t.Fatal(err)
				}
				return store
			}
			store := open()
			old := newJournaledHub(t, store)
			old.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "a@c.us"}})
			cursor := publishMessage(old, "before")
			live, stop := old.SubscribeWithCursor(4, cursor.ID)
			defer stop()
			if tc.name == "failed final append" {
				if err := store.db.Close(); err != nil {
					t.Fatal(err)
				}
			}
			tail := publishMessage(old, "tail")
			if tc.name == "failed final append" {
				got, _ := drainEvents(t, live)
				if len(got) != 2 || got[0].Type != "replay_gap" || got[1].ID != tail.ID {
					t.Fatalf("live subscriber must see the write failure and the DM: %+v", got)
				}
			}
			if tc.name != "crash" {
				if err := old.CloseJournal(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			if tc.name == "deleted final row" || tc.name == "missing cursor row" {
				seq := tail.Seq
				if tc.name == "missing cursor row" {
					seq = cursor.Seq
				}
				if _, err := store.db.Exec("DELETE FROM bridge_event_journal WHERE seq = ?", seq); err != nil {
					t.Fatal(err)
				}
			}
			if tc.name == "unbound legacy epoch" {
				if _, err := store.db.Exec("UPDATE bridge_event_journal SET data_json = 'null' WHERE seq = 0"); err != nil {
					t.Fatal(err)
				}
			}
			if err := store.db.Close(); err != nil {
				t.Fatal(err)
			}
			hub := newJournaledHub(t, open())
			owner := "a@c.us"
			if tc.name == "different owner" {
				owner = "b@c.us"
			}
			hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": owner}})
			ch, cancel := hub.SubscribeWithCursor(2, cursor.ID)
			defer cancel()
			got, _ := drainEvents(t, ch)
			if len(got) == 0 || got[0].Type != "replay_gap" || got[0].Data.(map[string]any)["complete"] != tc.complete ||
				len(messageIDs(got)) != tc.recovered {
				t.Fatalf("unexpected replay: %+v", got)
			}
		})
	}
}

func TestCursorLossNeverRepeatsAnActionableFrame(t *testing.T) {
	store, _ := newTestBridgeStore(t)
	hub := newJournaledHub(t, store)
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "a@c.us"}})
	stream, stop := hub.SubscribeWithCursor(16, "")
	defer stop()
	for kind := range gapReplayableEventTypes {
		hub.Publish(BridgeEvent{Type: kind, Data: map[string]any{"id": "already-handled"}})
	}
	got, _ := drainEvents(t, stream)
	if len(got) != len(gapReplayableEventTypes)+1 {
		t.Fatalf("initial delivery lost events: %+v", got)
	}
	resumed, cancel := hub.SubscribeWithCursor(8, "")
	defer cancel()
	gaps, _ := drainEvents(t, resumed)
	if len(gaps) != 1 || gaps[0].Type != "replay_gap" || gaps[0].Data.(map[string]any)["complete"] != false {
		t.Fatalf("cursorless historical delivery: %+v", gaps)
	}
	publishMessage(hub, "new")
	next, stopNext := hub.SubscribeWithCursor(8, gaps[0].ID)
	defer stopNext()
	got, _ = drainEvents(t, next)
	if fmt.Sprint(messageIDs(got)) != "[new]" {
		t.Fatalf("expected only the new event: %+v", got)
	}
	publishMessage(hub, "buffered-for-old-owner")
	if _, err := store.ResetAccountState(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := hub.ResetForNewSession(t.Context()); err != nil {
		t.Fatal(err)
	}
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "b@c.us"}})
	if got, closed := drainEvents(t, next); !closed || len(got) != 0 {
		t.Fatalf("old subscription crossed store rotation: %+v", got)
	}
}

func TestReplayRequiresTheSameOwnerInEveryEpoch(t *testing.T) {
	for _, middleOwner := range []string{"a@c.us", "b@c.us", "", "deleted"} {
		t.Run("middle-"+middleOwner, func(t *testing.T) {
			store, _ := newTestBridgeStore(t)
			epoch := func(owner string) *EventHub {
				h := newJournaledHub(t, store)
				h.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": owner}})
				return h
			}
			first := epoch("a@c.us")
			cursor := publishMessage(first, "done")
			if err := first.CloseJournal(t.Context()); err != nil {
				t.Fatal(err)
			}
			middle := epoch(middleOwner)
			for kind := range gapReplayableEventTypes {
				middle.Publish(BridgeEvent{Type: kind, Data: map[string]any{"id": "middle"}})
			}
			if err := middle.CloseJournal(t.Context()); err != nil {
				t.Fatal(err)
			}
			if middleOwner == "deleted" {
				if _, err := store.db.Exec("DELETE FROM bridge_event_journal WHERE epoch = ?", middle.epoch); err != nil {
					t.Fatal(err)
				}
			}
			last := epoch("a@c.us")
			ch, stop := last.SubscribeWithCursor(1, cursor.ID)
			defer stop()
			got, _ := drainEvents(t, ch)
			if middleOwner != "a@c.us" {
				if len(got) != 1 || got[0].Type != "replay_gap" || got[0].Data.(map[string]any)["complete"] != false {
					t.Fatalf("cross-owner replay: %+v", got)
				}
				return
			}
			if len(got) != len(gapReplayableEventTypes)+3 || got[0].Data.(map[string]any)["complete"] != true {
				t.Fatalf("incomplete same-owner replay: %+v", got)
			}
			if got[1].Type != "ready" || got[1].ID != "" || got[1].Data.(map[string]any)["selfWid"] != "a@c.us" {
				t.Fatalf("missing owner-binding ready before replay: %+v", got)
			}
			for i, evt := range got[2 : len(got)-1] {
				if !gapReplayableEventTypes[evt.Type] || evt.ID != formatEventCursor(middle.epoch, uint64(i+2)) {
					t.Fatalf("out-of-order event: %+v", evt)
				}
			}
		})
	}
}
