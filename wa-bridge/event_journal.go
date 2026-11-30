package main

import (
	"context"
	"encoding/json"
	"fmt"
)

// The event journal persists every published bridge event (except QR codes) with its
// SSE cursor so a subscriber whose cursor fell out of the in-memory replay ring, or
// predates a bridge restart, can be replayed exactly from where it stopped.

const journalEpochStartType = "epoch_start"

func (s *BridgeStore) StartJournalEpoch(ctx context.Context, epoch string) error {
	return s.appendJournal(ctx, epoch, 0, journalEpochStartType, nil)
}

func (s *BridgeStore) AppendJournalEvent(ctx context.Context, epoch string, evt BridgeEvent) error {
	return s.appendJournal(ctx, epoch, evt.Seq, evt.Type, evt.Data)
}

func (s *BridgeStore) appendJournal(ctx context.Context, epoch string, seq uint64, eventType string, data any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("marshal journal event: %w", err)
	}
	if _, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_event_journal(epoch, seq, type, data_json) VALUES ($1, $2, $3, $4)`,
		epoch, int64(seq), eventType, string(raw),
	); err != nil {
		return fmt.Errorf("append journal event: %w", err)
	}
	if shouldRunPrune(&s.journalWrites, &s.journalPrunePending, s.pruneInterval) {
		if err := s.pruneJournal(ctx); err != nil {
			s.journalPrunePending.Store(true)
		}
	}
	return nil
}

// JournalEventsAfter returns journaled events published after cursor (epoch, seq), in
// publish order. cursorKnown is false when the journal no longer holds the cursor's
// position (pruned or never journaled), so events before the returned ones may be lost.
func (s *BridgeStore) JournalEventsAfter(ctx context.Context, epoch string, seq uint64) (evts []BridgeEvent, cursorKnown bool, err error) {
	var start int64
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT COALESCE(MAX(log_id), 0) FROM bridge_event_journal WHERE epoch = $1 AND seq <= $2`,
		epoch, int64(seq),
	).Scan(&start); err != nil {
		return nil, false, fmt.Errorf("locate journal cursor: %w", err)
	}
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT epoch, seq, type, data_json FROM bridge_event_journal WHERE log_id > $1 AND type != $2 ORDER BY log_id`,
		start, journalEpochStartType,
	)
	if err != nil {
		return nil, false, fmt.Errorf("read journal: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			evtEpoch string
			evtSeq   int64
			evt      BridgeEvent
			raw      string
		)
		if err := rows.Scan(&evtEpoch, &evtSeq, &evt.Type, &raw); err != nil {
			return nil, false, fmt.Errorf("scan journal event: %w", err)
		}
		if err := json.Unmarshal([]byte(raw), &evt.Data); err != nil {
			return nil, false, fmt.Errorf("unmarshal journal event: %w", err)
		}
		evt.Seq = uint64(evtSeq)
		evt.ID = formatEventCursor(evtEpoch, evt.Seq)
		evts = append(evts, evt)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate journal: %w", err)
	}
	return evts, start > 0, nil
}

func (s *BridgeStore) pruneJournal(ctx context.Context) error {
	_, err := s.db.ExecContext(
		ctx,
		`DELETE FROM bridge_event_journal WHERE log_id <= (SELECT MAX(log_id) FROM bridge_event_journal) - $1`,
		s.maxJournalEvents,
	)
	return err
}
