package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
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
	StartJournalEpoch(ctx context.Context, epoch string) (fresh bool, err error)
	BindJournalOwner(ctx context.Context, epoch, owner string) error
	AppendJournalEvent(ctx context.Context, epoch string, evt BridgeEvent) error
	JournalEventsAfter(ctx context.Context, epoch string, seq uint64, owner string) (evts []BridgeEvent, cursorKnown bool, err error)
}

// Chat events a subscriber must not miss; connection-state events are superseded by
// the current ready/QR state and are never replayed from before a gap.
var gapReplayableEventTypes = map[string]bool{
	"message":        true,
	"message_create": true,
	"message_edit":   true,
	"message_revoke": true,
	"vote_update":    true,
	"chat_archived":  true,
}

type BridgeEvent struct {
	ID         string `json:"id,omitempty"`
	Seq        uint64 `json:"seq,omitempty"`
	At         int64  `json:"at,omitempty"`
	Type       string `json:"type"`
	Data       any    `json:"data,omitempty"`
	Superseded bool   `json:"superseded,omitempty"`
}

// eventRing keeps the most recent replayable events in a fixed-capacity buffer
// with O(1) append and eviction instead of shifting the whole slice on publish.
type eventRing struct {
	buf   []BridgeEvent
	head  int
	count int
}

func (r *eventRing) clear() {
	clear(r.buf)
	r.buf = nil
	r.head = 0
	r.count = 0
}

func (r *eventRing) push(evt BridgeEvent) (evictedSeq uint64, evicted bool) {
	if len(r.buf) == 0 {
		r.buf = make([]BridgeEvent, maxReplayEvents)
	}
	if r.count < len(r.buf) {
		r.buf[(r.head+r.count)%len(r.buf)] = evt
		r.count++
		return 0, false
	}
	evictedSeq = r.buf[r.head].Seq
	r.buf[r.head] = evt
	r.head = (r.head + 1) % len(r.buf)
	return evictedSeq, true
}

func (r *eventRing) at(i int) BridgeEvent {
	return r.buf[(r.head+i)%len(r.buf)]
}

func (r *eventRing) appendTo(dst []BridgeEvent) []BridgeEvent {
	for i := 0; i < r.count; i++ {
		dst = append(dst, r.at(i))
	}
	return dst
}

type EventHub struct {
	mu      sync.Mutex
	epoch   string
	subs    map[chan BridgeEvent]*eventSubscriber
	nextSeq uint64
	history eventRing
	lastQR  string
	ready   *BridgeEvent
	owner   string
	// Bootstrap is safe only before the first possible delivery in a fresh store.
	fresh         bool
	journalFailed bool
	// evictedThrough is the highest seq dropped from history; a cursor below it has a gap.
	evictedThrough uint64
	journal        EventJournal
	closed         bool
}

type eventSubscriber struct {
	// Resume from the same cursor once the verified owner is ready. Local
	// observers (Subscribe) also see events while pairing, without replay duties.
	held   bool
	stream bool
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
		fresh: true,
		subs:  make(map[chan BridgeEvent]*eventSubscriber),
	}
}

// SetJournal attaches durable storage for gap recovery. Call before publishing.
func (h *EventHub) SetJournal(ctx context.Context, journal EventJournal) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	fresh, err := journal.StartJournalEpoch(ctx, h.epoch)
	if err != nil {
		return fmt.Errorf("start event journal epoch: %w", err)
	}
	h.fresh = fresh
	h.journal = journal
	return nil
}

func (h *EventHub) CloseJournal(ctx context.Context) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.journal == nil || h.journalFailed {
		return nil
	}
	return h.journal.AppendJournalEvent(ctx, h.epoch, BridgeEvent{Seq: h.nextSeq + 1, Type: journalEpochEndType})
}

// Close drops every subscriber so active SSE handlers return promptly during shutdown.
func (h *EventHub) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for ch := range h.subs {
		h.drop(ch)
		for range ch {
		}
	}
}

// Drop every SSE subscriber on rotation. A new connection reads the new
// store ID before it can acknowledge even the first post-logout event.
func (h *EventHub) ResetForNewSession(ctx context.Context) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.resetSession(ctx)
}

func (h *EventHub) resetSession(ctx context.Context) error {
	h.epoch = newHubEpoch()
	h.nextSeq = 0
	h.history.clear()
	h.evictedThrough = 0
	h.lastQR = ""
	h.ready = nil
	h.owner = ""
	h.fresh = true
	h.journalFailed = false
	for ch, sub := range h.subs {
		if sub.stream {
			h.drop(ch)
			// Closing a buffered channel alone still delivers its old backlog.
			for range ch {
			}
		}
	}
	if h.journal != nil {
		fresh, err := h.journal.StartJournalEpoch(ctx, h.epoch)
		if err != nil {
			h.fresh = false
			h.journalFailed = true
			return fmt.Errorf("start new event journal epoch: %w", err)
		}
		h.fresh = fresh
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
	if h.closed {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
	defer cancel()
	var writeErr error
	var readyOwner string
	if evt.Type == "ready" {
		data, _ := evt.Data.(map[string]any)
		readyOwner, _ = data["selfWid"].(string)
		readyOwner = strings.TrimSpace(readyOwner)
		if readyOwner != "" && h.owner != "" && h.owner != readyOwner {
			writeErr = h.resetSession(ctx)
		}
		if readyOwner != "" && h.owner == "" {
			h.owner = readyOwner
			if h.journal != nil && writeErr == nil {
				writeErr = h.journal.BindJournalOwner(ctx, h.epoch, readyOwner)
			}
		}
	}
	h.nextSeq++
	evt.Seq = h.nextSeq
	evt.ID = formatEventCursor(h.epoch, evt.Seq)
	evt.At = time.Now().UnixMilli()

	switch evt.Type {
	case "qr":
		if m, ok := evt.Data.(map[string]any); ok {
			if code, ok := m["qr"].(string); ok {
				h.lastQR = code
			}
		}
		h.ready = nil
	case "authenticated":
		h.lastQR = ""
	case "ready":
		h.lastQR = ""
		if readyOwner == "" {
			h.ready = nil
			break
		}
		copied := evt
		h.ready = &copied
	case "disconnected", "auth_failure":
		h.lastQR = ""
		h.ready = nil
	}

	if h.journal != nil {
		// Every seq is journaled (QR without its code) so gap recovery can detect holes.
		journaled := evt
		if journaled.Type == "qr" {
			journaled.Data = nil
		}
		if err := h.journal.AppendJournalEvent(ctx, h.epoch, journaled); err != nil {
			writeErr = err
		}
		if writeErr != nil && !h.journalFailed {
			h.journalFailed = true
			log.Print("wa-bridge: journal write failed, recovery uncertain")
			for ch, sub := range h.subs {
				if sub.stream && !sub.held {
					if h.ready != nil {
						h.send(ch, replayGap("journal_write", false))
					} else {
						sub.held = true
					}
				}
			}
		}
	}
	if evt.Type != "qr" && (evt.Type != "ready" || h.ready != nil) {
		if evictedSeq, evicted := h.history.push(evt); evicted {
			h.evictedThrough = evictedSeq
		}
	}

	for ch, sub := range h.subs {
		if sub.stream && h.ready == nil && (gapReplayableEventTypes[evt.Type] || evt.Type == "ready") {
			sub.held = true
		}
		switch {
		case !sub.held:
			if sub.stream && gapReplayableEventTypes[evt.Type] {
				h.fresh = false
			}
			h.send(ch, evt)
		case h.ready != nil:
			// Reconnecting replays the held gap into a buffer sized for it.
			h.drop(ch)
		case !gapReplayableEventTypes[evt.Type] && evt.Type != "ready":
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

func replayGap(reason string, retry bool) BridgeEvent {
	data := map[string]any{"reason": reason, "recovered": 0, "complete": false}
	if retry {
		data["retry"] = true
	}
	return BridgeEvent{Type: "replay_gap", Data: data}
}

// An unknown position is not permission to run every old vote and DM again.
// Acknowledge the uncertainty at the live boundary so a subsequent reconnect
// can resume from there, even when no further message arrives.
func (h *EventHub) unknownPosition() []BridgeEvent {
	gap := replayGap("unknown_cursor", false)
	gap.ID = formatEventCursor(h.epoch, h.nextSeq)
	gap.At = time.Now().UnixMilli()
	return []BridgeEvent{gap}
}

func (h *EventHub) readyAndHistory() []BridgeEvent {
	var replay []BridgeEvent
	if h.ready != nil && (h.history.count == 0 || h.ready.Seq < h.history.at(0).Seq) {
		replay = append(replay, *h.ready)
	}
	return h.history.appendTo(replay)
}

// replayFrom returns the events a subscriber resuming from cursor has not seen, in
// publish order. ok is false when the journal could not be read: the subscriber must
// then be closed after the gap notice so it retries from the same cursor.
func (h *EventHub) replayFrom(cursor string) (replay []BridgeEvent, ok bool) {
	epoch, seq, hasCursor := splitEventCursor(cursor)
	if cursor == "" && h.fresh {
		// Nothing in this new store could have been acted on. The epoch
		// header is the only safe starting point for a cursorless backlog.
		epoch, seq = h.epoch, 0
	} else if !hasCursor || (epoch == h.epoch && seq > h.nextSeq) {
		return h.unknownPosition(), true
	}
	if epoch == h.epoch && seq >= h.evictedThrough {
		if h.journalFailed {
			replay = append(replay, replayGap("journal_write", false))
		}
		for i := 0; i < h.history.count; i++ {
			evt := h.history.at(i)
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
	gap, recovered, known, err := h.recoverGap(epoch, seq, reason)
	if err != nil {
		return []BridgeEvent{replayGap("journal_read", true)}, false
	}
	if !known {
		return h.unknownPosition(), true
	}
	replay = []BridgeEvent{gap}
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
		if h.ready != nil && h.ready.Seq > seq && (h.history.count == 0 || h.ready.Seq < h.history.at(0).Seq) {
			current = append(current, *h.ready)
		}
		current = h.history.appendTo(current)
	}
	sort.SliceStable(current, func(i, j int) bool { return current[i].Seq < current[j].Seq })
	return append(replay, current...), true
}

// recoverGap reads chat events after cursor (epoch, seq) that are no longer in the
// replay ring. complete is false unless the journal holds the cursor and every seq
// after it, up to the oldest event still in the ring.
func (h *EventHub) recoverGap(epoch string, seq uint64, reason string) (gap BridgeEvent, recovered []BridgeEvent, known bool, err error) {
	gap = replayGap(reason, false)
	if h.journal == nil {
		return gap, nil, epoch == h.epoch || h.fresh, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
	evts, cursorKnown, err := h.journal.JournalEventsAfter(ctx, epoch, seq, h.owner)
	cancel()
	if err != nil || !cursorKnown {
		return gap, nil, false, err
	}

	contiguous := !h.journalFailed
	next := seq + 1
	sealed := false
	for _, evt := range evts {
		evtEpoch, _, _ := strings.Cut(evt.ID, ":")
		if evt.Type == journalEpochStartType {
			if !sealed {
				contiguous = false
			}
			epoch, next, sealed = evtEpoch, 1, false
			continue
		}
		if evtEpoch != epoch || sealed {
			// Missing epoch boundary: cannot establish ownership.
			return gap, nil, false, nil
		}
		if evtEpoch == h.epoch && evt.Seq > h.evictedThrough {
			break
		}
		if evt.Seq < next {
			return gap, nil, false, nil
		}
		if evt.Seq != next {
			contiguous = false
		}
		next = evt.Seq + 1
		sealed = evt.Type == journalEpochEndType
		if gapReplayableEventTypes[evt.Type] {
			recovered = append(recovered, evt)
		}
	}
	if epoch != h.epoch {
		return gap, nil, false, nil
	}
	details := gap.Data.(map[string]any)
	details["recovered"] = len(recovered)
	details["complete"] = contiguous && next > h.evictedThrough
	return gap, recovered, true, nil
}

func (h *EventHub) Subscribe(buffer int) (<-chan BridgeEvent, func()) {
	return h.subscribe(buffer, "", false)
}

func (h *EventHub) SubscribeWithCursor(buffer int, cursor string) (<-chan BridgeEvent, func()) {
	return h.subscribe(buffer, strings.TrimSpace(cursor), true)
}

func (h *EventHub) subscribe(buffer int, cursor string, stream bool) (<-chan BridgeEvent, func()) {
	if buffer <= 0 {
		buffer = 64
	}

	trimmedCursor := strings.TrimSpace(cursor)
	epoch, seq, validCursor := splitEventCursor(trimmedCursor)
	h.mu.Lock()
	if h.closed {
		ch := make(chan BridgeEvent)
		close(ch)
		h.mu.Unlock()
		return ch, func() {}
	}
	sub := &eventSubscriber{stream: stream}
	var replay []BridgeEvent
	ok := true
	if !stream {
		replay = h.readyAndHistory()
	} else if h.ready == nil {
		sub.held = true
	} else {
		replay, ok = h.replayFrom(cursor)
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
		if stream && gapReplayableEventTypes[evt.Type] {
			h.fresh = false
		}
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
