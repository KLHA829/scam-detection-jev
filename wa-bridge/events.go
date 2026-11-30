package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxReplayEvents = 256
	journalTimeout  = 5 * time.Second
)

// EventJournal durably records published events so a subscriber whose cursor is no
// longer covered by the in-memory replay ring can still resume exactly.
type EventJournal interface {
	StartJournalEpoch(ctx context.Context, epoch string) error
	AppendJournalEvent(ctx context.Context, epoch string, evt BridgeEvent) error
	JournalEventsAfter(ctx context.Context, epoch string, seq uint64) (evts []BridgeEvent, cursorKnown bool, err error)
}

// Chat events a subscriber must not miss; connection-state events are superseded by
// the current ready/QR state and are never replayed from before a gap.
var gapReplayableEventTypes = map[string]bool{
	"message":        true,
	"message_create": true,
	"message_edit":   true,
	"vote_update":    true,
	"chat_archived":  true,
}

type BridgeEvent struct {
	ID   string `json:"id,omitempty"`
	Seq  uint64 `json:"seq,omitempty"`
	Type string `json:"type"`
	Data any    `json:"data,omitempty"`
}

type EventHub struct {
	mu      sync.Mutex
	epoch   string
	subs    map[chan BridgeEvent]struct{}
	nextSeq uint64
	history []BridgeEvent
	lastQR  string
	ready   *BridgeEvent
	// evictedThrough is the highest seq dropped from history; a cursor below it has a gap.
	evictedThrough uint64
	journal        EventJournal
	journalIntact  bool
}

func newHubEpoch() string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	return strconv.FormatInt(time.Now().UnixNano(), 16)
}

func NewEventHub() *EventHub {
	return &EventHub{
		epoch: newHubEpoch(),
		subs:  make(map[chan BridgeEvent]struct{}),
	}
}

// SetJournal attaches durable storage for gap recovery. Call before publishing.
func (h *EventHub) SetJournal(ctx context.Context, journal EventJournal) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := journal.StartJournalEpoch(ctx, h.epoch); err != nil {
		return fmt.Errorf("start event journal epoch: %w", err)
	}
	h.journal = journal
	h.journalIntact = true
	return nil
}

func formatEventCursor(epoch string, seq uint64) string {
	return fmt.Sprintf("%s:%d", epoch, seq)
}

func splitEventCursor(cursor string) (epoch string, seq uint64, ok bool) {
	parts := strings.SplitN(strings.TrimSpace(cursor), ":", 2)
	if len(parts) != 2 || parts[0] == "" {
		return "", 0, false
	}
	seq, err := strconv.ParseUint(parts[1], 10, 64)
	if err != nil || seq == 0 {
		return "", 0, false
	}
	return parts[0], seq, true
}

func (h *EventHub) Publish(evt BridgeEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()

	h.nextSeq++
	evt.Seq = h.nextSeq
	evt.ID = formatEventCursor(h.epoch, evt.Seq)

	switch evt.Type {
	case "qr":
		if m, ok := evt.Data.(map[string]any); ok {
			if code, ok := m["qr"].(string); ok {
				h.lastQR = code
			}
		}
		h.ready = nil
	case "authenticated", "auth_failure":
		h.lastQR = ""
	case "ready":
		h.lastQR = ""
		copied := evt
		h.ready = &copied
	case "disconnected":
		h.lastQR = ""
		h.ready = nil
	}

	if evt.Type != "qr" {
		if h.journal != nil && h.journalIntact {
			ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
			if err := h.journal.AppendJournalEvent(ctx, h.epoch, evt); err != nil {
				h.journalIntact = false
			}
			cancel()
		}
		h.history = append(h.history, evt)
		if len(h.history) > maxReplayEvents {
			evicted := len(h.history) - maxReplayEvents
			h.evictedThrough = h.history[evicted-1].Seq
			h.history = h.history[evicted:]
		}
	}

	for ch := range h.subs {
		select {
		case ch <- evt:
		default:
			// Never drop silently: disconnect so the client resumes from its cursor.
			delete(h.subs, ch)
			close(ch)
		}
	}
}

// replayGap reports events after cursor (epoch, seq) that the replay ring no longer
// holds, recovered from the journal, preceded by an explicit replay_gap event.
func (h *EventHub) replayGap(epoch string, seq uint64, reason string) []BridgeEvent {
	var recovered []BridgeEvent
	complete := false
	if h.journal != nil {
		ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
		evts, cursorKnown, err := h.journal.JournalEventsAfter(ctx, epoch, seq)
		cancel()
		complete = err == nil && cursorKnown && h.journalIntact
		for _, evt := range evts {
			evtEpoch, _, _ := splitEventCursor(evt.ID)
			if evtEpoch == h.epoch && evt.Seq > h.evictedThrough {
				break
			}
			if gapReplayableEventTypes[evt.Type] {
				recovered = append(recovered, evt)
			}
		}
	}
	gap := BridgeEvent{Type: "replay_gap", Data: map[string]any{
		"reason":    reason,
		"recovered": len(recovered),
		"complete":  complete,
	}}
	return append([]BridgeEvent{gap}, recovered...)
}

func (h *EventHub) Subscribe(buffer int) (<-chan BridgeEvent, func()) {
	return h.SubscribeWithCursor(buffer, "")
}

func (h *EventHub) SubscribeWithCursor(buffer int, cursor string) (<-chan BridgeEvent, func()) {
	if buffer <= 0 {
		buffer = 64
	}

	h.mu.Lock()
	var replay []BridgeEvent
	cursorEpoch, lastSeq, hasCursor := splitEventCursor(cursor)
	if hasCursor && cursorEpoch == h.epoch {
		if lastSeq < h.evictedThrough {
			replay = h.replayGap(cursorEpoch, lastSeq, "evicted")
		}
		for _, evt := range h.history {
			if evt.Seq > lastSeq {
				replay = append(replay, evt)
			}
		}
	} else {
		if hasCursor {
			replay = h.replayGap(cursorEpoch, lastSeq, "restarted")
		}
		readyInHistory := false
		if h.ready != nil {
			for _, evt := range h.history {
				if evt.Seq == h.ready.Seq {
					readyInHistory = true
					break
				}
			}
			if !readyInHistory {
				replay = append(replay, *h.ready)
			}
		}
		replay = append(replay, h.history...)
	}
	if h.lastQR != "" {
		replay = append(replay, BridgeEvent{
			Type: "qr",
			Data: map[string]any{"qr": h.lastQR},
		})
	}
	ch := make(chan BridgeEvent, len(replay)+buffer)
	for _, evt := range replay {
		ch <- evt
	}
	h.subs[ch] = struct{}{}
	h.mu.Unlock()

	cancel := func() {
		h.mu.Lock()
		if _, ok := h.subs[ch]; ok {
			delete(h.subs, ch)
			close(ch)
		}
		h.mu.Unlock()
	}
	return ch, cancel
}
