package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"slices"
	"sort"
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
	ID         string `json:"id,omitempty"`
	Seq        uint64 `json:"seq,omitempty"`
	Type       string `json:"type"`
	Data       any    `json:"data,omitempty"`
	Superseded bool   `json:"superseded,omitempty"`
}

type EventHub struct {
	mu        sync.Mutex
	epoch     string
	subs      map[chan BridgeEvent]*eventSubscriber
	nextSeq   uint64
	history   []BridgeEvent
	lastQR    string
	ready     *BridgeEvent
	seenReady bool
	// evictedThrough is the highest seq dropped from history; a cursor below it has a gap.
	evictedThrough uint64
	journal        EventJournal
}

type eventSubscriber struct {
	// heldCursor is a resume cursor with a gap, held until the bridge is ready so
	// recovered events are not handled before WhatsApp can act on them. On ready the
	// subscriber is closed and resumes from the same cursor.
	heldCursor string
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
		subs:  make(map[chan BridgeEvent]*eventSubscriber),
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
	return nil
}

// ResetForNewSession clears in-memory replay history, rotates the event epoch,
// and drops any subscriber waiting to replay a pre-logout cursor so no events
// from a logged-out account can be replayed to a newly paired session.
func (h *EventHub) ResetForNewSession(ctx context.Context) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.epoch = newHubEpoch()
	h.nextSeq = 0
	h.history = nil
	h.evictedThrough = 0
	h.lastQR = ""
	h.ready = nil
	h.seenReady = false
	for ch, sub := range h.subs {
		if sub.heldCursor != "" {
			h.drop(ch)
		}
	}
	if h.journal != nil {
		if err := h.journal.StartJournalEpoch(ctx, h.epoch); err != nil {
			return fmt.Errorf("start new event journal epoch: %w", err)
		}
	}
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
		h.seenReady = true
	case "disconnected":
		h.lastQR = ""
		h.ready = nil
	}

	if h.journal != nil {
		// Every seq is journaled (QR without its code) so gap recovery can detect holes.
		journaled := evt
		if journaled.Type == "qr" {
			journaled.Data = nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
		_ = h.journal.AppendJournalEvent(ctx, h.epoch, journaled)
		cancel()
	}
	if evt.Type != "qr" {
		h.history = append(h.history, evt)
		if len(h.history) > maxReplayEvents {
			evicted := len(h.history) - maxReplayEvents
			h.evictedThrough = h.history[evicted-1].Seq
			copy(h.history, h.history[evicted:])
			clear(h.history[maxReplayEvents:])
			h.history = h.history[:maxReplayEvents]
		}
	}

	for ch, sub := range h.subs {
		switch {
		case sub.heldCursor == "":
			h.send(ch, evt)
		case evt.Type == "ready":
			// Reconnecting replays the held gap into a buffer sized for it.
			h.drop(ch)
		case !gapReplayableEventTypes[evt.Type]:
			// Without its cursor so the client keeps resuming from the held position;
			// chat events wait for the replay so they stay in order.
			h.send(ch, BridgeEvent{Type: evt.Type, Data: evt.Data})
		}
	}
}

// send never drops an event silently: a subscriber that cannot keep up is
// disconnected so it resumes from its cursor.
func (h *EventHub) send(ch chan BridgeEvent, evt BridgeEvent) bool {
	if _, ok := h.subs[ch]; !ok {
		return false
	}
	select {
	case ch <- evt:
		return true
	default:
		h.drop(ch)
		return false
	}
}

func (h *EventHub) drop(ch chan BridgeEvent) {
	if _, ok := h.subs[ch]; ok {
		delete(h.subs, ch)
		close(ch)
	}
}

func (h *EventHub) cursorHasGap(cursor string) bool {
	epoch, seq, ok := splitEventCursor(cursor)
	return ok && (epoch != h.epoch || seq < h.evictedThrough)
}

func (h *EventHub) readyAndHistory() []BridgeEvent {
	var replay []BridgeEvent
	if h.ready != nil && (len(h.history) == 0 || h.ready.Seq < h.history[0].Seq) {
		replay = append(replay, *h.ready)
	}
	return append(replay, h.history...)
}

// replayFrom returns the events a subscriber resuming from cursor has not seen, in
// publish order. ok is false when the journal could not be read: the subscriber must
// then be closed after the gap notice so it retries from the same cursor.
func (h *EventHub) replayFrom(cursor string) (replay []BridgeEvent, ok bool) {
	epoch, seq, hasCursor := splitEventCursor(cursor)
	if !hasCursor {
		return h.readyAndHistory(), true
	}
	if !h.cursorHasGap(cursor) {
		for _, evt := range h.history {
			if evt.Seq > seq {
				replay = append(replay, evt)
			}
		}
		return replay, true
	}

	reason := "evicted"
	if epoch != h.epoch {
		reason = "restarted"
	}
	gap, recovered, ok := h.recoverGap(epoch, seq, reason)
	replay = []BridgeEvent{gap}
	if !ok {
		return replay, false
	}
	var current []BridgeEvent
	for _, evt := range recovered {
		if evtEpoch, _, _ := splitEventCursor(evt.ID); evtEpoch == h.epoch {
			current = append(current, evt)
		} else {
			replay = append(replay, evt)
		}
	}
	if reason == "restarted" {
		current = append(current, h.readyAndHistory()...)
	} else {
		if h.ready != nil && h.ready.Seq > seq && (len(h.history) == 0 || h.ready.Seq < h.history[0].Seq) {
			current = append(current, *h.ready)
		}
		current = append(current, h.history...)
	}
	sort.SliceStable(current, func(i, j int) bool { return current[i].Seq < current[j].Seq })
	return append(replay, current...), true
}

// recoverGap reads chat events after cursor (epoch, seq) that are no longer in the
// replay ring. complete is false unless the journal holds the cursor and every seq
// after it, up to the oldest event still in the ring.
func (h *EventHub) recoverGap(epoch string, seq uint64, reason string) (gap BridgeEvent, recovered []BridgeEvent, ok bool) {
	details := map[string]any{"reason": reason, "recovered": 0, "complete": false}
	gap = BridgeEvent{Type: "replay_gap", Data: details}
	if h.journal == nil {
		return gap, nil, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
	evts, cursorKnown, err := h.journal.JournalEventsAfter(ctx, epoch, seq)
	cancel()
	if err != nil {
		details["retry"] = true
		return gap, nil, false
	}

	contiguous := cursorKnown
	nextSeq := map[string]uint64{epoch: seq + 1}
	for _, evt := range evts {
		evtEpoch, _, _ := splitEventCursor(evt.ID)
		if evtEpoch == h.epoch && evt.Seq > h.evictedThrough {
			break
		}
		want, seen := nextSeq[evtEpoch]
		if !seen {
			want = 1
		}
		if evt.Seq != want {
			contiguous = false
		}
		nextSeq[evtEpoch] = evt.Seq + 1
		if gapReplayableEventTypes[evt.Type] {
			recovered = append(recovered, evt)
		}
	}
	if next, seen := nextSeq[h.epoch]; h.evictedThrough > 0 && (!seen || next <= h.evictedThrough) {
		contiguous = false
	}
	details["recovered"] = len(recovered)
	details["complete"] = contiguous
	return gap, recovered, true
}

func (h *EventHub) Subscribe(buffer int) (<-chan BridgeEvent, func()) {
	return h.SubscribeWithCursor(buffer, "")
}

func (h *EventHub) SubscribeWithCursor(buffer int, cursor string) (<-chan BridgeEvent, func()) {
	if buffer <= 0 {
		buffer = 64
	}

	trimmedCursor := strings.TrimSpace(cursor)
	epoch, seq, validCursor := splitEventCursor(trimmedCursor)
	h.mu.Lock()
	sub := &eventSubscriber{}
	var replay []BridgeEvent
	ok := true
	if h.ready == nil && validCursor && (h.cursorHasGap(trimmedCursor) || h.seenReady) {
		sub.heldCursor = trimmedCursor
	} else {
		replay, ok = h.replayFrom(trimmedCursor)
	}
	if ok && h.lastQR != "" {
		replay = append(replay, BridgeEvent{
			Type: "qr",
			Data: map[string]any{"qr": h.lastQR},
		})
	}
	// Health can be stale by the time a subscriber connects. Bind the
	// current owner before replaying a vote or message from before ready.
	if h.ready != nil && (!validCursor || epoch != h.epoch || seq < h.ready.Seq) {
		for i, evt := range replay {
			if evt.ID == h.ready.ID {
				break
			}
			if gapReplayableEventTypes[evt.Type] {
				replay = slices.Insert(replay, i, BridgeEvent{Type: "ready", Data: h.ready.Data})
				break
			}
		}
	}
	ch := make(chan BridgeEvent, len(replay)+buffer)
	for _, evt := range replay {
		// Keep cursor order, but an earlier connection transition must not
		// invalidate work already running against the current ready session.
		if h.ready != nil && evt.ID != "" && evt.Seq < h.ready.Seq {
			switch evt.Type {
			case "disconnected", "auth_failure", "authenticated", "ready":
				evt.Superseded = true
			}
		}
		ch <- evt
	}
	if ok {
		h.subs[ch] = sub
	} else {
		close(ch)
	}
	h.mu.Unlock()

	cancel := func() {
		h.mu.Lock()
		h.drop(ch)
		h.mu.Unlock()
	}
	return ch, cancel
}
