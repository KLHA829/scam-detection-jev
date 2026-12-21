package main

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func drainEvents(t *testing.T, ch <-chan BridgeEvent) (got []BridgeEvent, closed bool) {
	t.Helper()
	for {
		select {
		case evt, ok := <-ch:
			if !ok {
				return got, true
			}
			got = append(got, evt)
		default:
			return got, false
		}
	}
}

func messageIDs(evts []BridgeEvent) []string {
	var ids []string
	for _, evt := range evts {
		if evt.Type != "message" {
			continue
		}
		if data, ok := evt.Data.(map[string]any); ok {
			ids = append(ids, fmt.Sprint(data["id"]))
		}
	}
	return ids
}

func publishMessage(h *EventHub, id string) BridgeEvent {
	h.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": id}})
	h.mu.Lock()
	defer h.mu.Unlock()
	return BridgeEvent{ID: fmt.Sprintf("%s:%d", h.epoch, h.nextSeq), Seq: h.nextSeq, Type: "message"}
}

func TestEventHubSignalsGapWhenCursorPredatesReplayRing(t *testing.T) {
	hub := NewEventHub()
	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	cursor := publishMessage(hub, "dm-before-outage")
	publishMessage(hub, "scam-dm-during-outage")
	for i := 0; i < maxReplayEvents; i++ {
		publishMessage(hub, fmt.Sprintf("later-%d", i))
	}

	ch, cancel := hub.SubscribeWithCursor(4, cursor.ID)
	defer cancel()
	got, _ := drainEvents(t, ch)
	if len(got) == 0 || got[0].Type != "replay_gap" {
		t.Fatalf("cursor older than the replay ring must start with an explicit replay_gap, got first=%+v", got[:min(1, len(got))])
	}
	gap, _ := got[0].Data.(map[string]any)
	if gap["complete"] != false {
		t.Fatalf("hub without a journal cannot recover evicted events, gap must be incomplete: %+v", gap)
	}
}

func TestEventHubDisconnectsSubscriberInsteadOfDroppingEvents(t *testing.T) {
	hub := NewEventHub()
	ch, cancel := hub.Subscribe(1)
	defer cancel()
	first := publishMessage(hub, "dm-1")
	publishMessage(hub, "scam-dm-2")
	publishMessage(hub, "dm-3")

	got, closed := drainEvents(t, ch)
	if !closed {
		t.Fatalf("a subscriber that cannot keep up must be disconnected so it resumes from its cursor, got %d events and an open stream", len(got))
	}
	if len(got) != 1 || got[0].ID != first.ID {
		t.Fatalf("expected only the buffered event before disconnect, got %+v", got)
	}

	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "owner@c.us"}})
	resumed, cancelResumed := hub.SubscribeWithCursor(1, first.ID)
	defer cancelResumed()
	replayed, _ := drainEvents(t, resumed)
	if ids := messageIDs(replayed); len(ids) != 2 || ids[0] != "scam-dm-2" || ids[1] != "dm-3" {
		t.Fatalf("resume from cursor must deliver the events the slow subscriber missed, got %v", ids)
	}
}

func TestIgnoredGroupAndChannelMessagesAreNotPublished(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()
	ch, cancel := bridge.Events().Subscribe(8)
	defer cancel()

	incoming := func(id string, chat types.JID) *events.Message {
		return &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: types.NewJID("85261110000", types.DefaultUserServer), IsGroup: chat.Server == types.GroupServer},
				ID:            types.MessageID(id),
				Timestamp:     time.Now(),
			},
			Message: &waE2E.Message{Conversation: proto.String("hello " + id)},
		}
	}
	bridge.handleIncomingMessage(incoming("group-1", types.NewJID("120363000000000001", types.GroupServer)))
	bridge.handleIncomingMessage(incoming("channel-1", types.NewJID("120363000000000002", types.NewsletterServer)))
	bridge.handleIncomingMessage(incoming("dm-1", types.NewJID("85261110000", types.DefaultUserServer)))

	got, _ := drainEvents(t, ch)
	if len(got) != 1 || got[0].Type != "message" {
		t.Fatalf("only the DM may be published (group/channel traffic is ignored by the bot), got %+v", got)
	}
	if data, _ := got[0].Data.(map[string]any); data["id"] != "dm-1" {
		t.Fatalf("expected dm-1, got %+v", got[0].Data)
	}
}
