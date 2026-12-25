package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
)

const (
	journalEpochStartType = "epoch_start"
	journalEpochEndType   = "epoch_end"
)

// An epoch is open until an orderly shutdown records its expected final sequence.
// A crash or a failed final write can leave an otherwise perfectly contiguous prefix.
func (s *BridgeStore) StartJournalEpoch(ctx context.Context, epoch string) (bool, error) {
	var fresh bool
	if err := s.queryRowCached(
		ctx, &s.stmtStartJournalEpochCheck,
		`SELECT NOT EXISTS(SELECT 1 FROM bridge_event_journal)`,
		[]any{&fresh},
	); err != nil {
		return false, fmt.Errorf("check journal history: %w", err)
	}
	return fresh, s.appendJournal(ctx, epoch, 0, journalEpochStartType, nil, 0)
}

func (s *BridgeStore) BindJournalOwner(ctx context.Context, epoch, owner string) error {
	raw, err := json.Marshal(owner)
	if err != nil {
		return err
	}
	result, err := s.execCached(
		ctx, &s.stmtBindJournalOwner,
		`UPDATE bridge_event_journal SET data_json = ?
		WHERE epoch = ? AND seq = 0 AND type = ? AND data_json = 'null'`,
		string(raw), epoch, journalEpochStartType,
	)
	if err != nil {
		return fmt.Errorf("bind journal owner: %w", err)
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return fmt.Errorf("missing or already bound journal epoch")
	}
	return nil
}

func (s *BridgeStore) AppendJournalEvent(ctx context.Context, epoch string, evt BridgeEvent) error {
	return s.appendJournal(ctx, epoch, evt.Seq, evt.Type, evt.Data, evt.At)
}

func (s *BridgeStore) appendJournal(ctx context.Context, epoch string, seq uint64, eventType string, data any, atMs int64) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("marshal journal event: %w", err)
	}
	if _, err := s.execCached(
		ctx, &s.stmtAppendJournalEvent,
		`INSERT INTO bridge_event_journal(epoch, seq, type, data_json, at_ms) VALUES ($1, $2, $3, $4, $5)`,
		epoch, int64(seq), eventType, string(raw), atMs,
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

// Only an exact position and a verified owner permit historical delivery. An
// earlier row could repeat actions, and a missing epoch may belong to another link.
func (s *BridgeStore) JournalEventsAfter(ctx context.Context, epoch string, seq uint64, owner string) (evts []BridgeEvent, cursorKnown bool, err error) {
	var start int64
	rawOwner, err := json.Marshal(owner)
	if err != nil || owner == "" {
		return nil, false, err
	}
	if s == nil || s.db == nil {
		return nil, false, fmt.Errorf("locate journal cursor: %w", errBridgeStoreClosed)
	}
	s.stmtsMu.RLock()
	defer s.stmtsMu.RUnlock()
	if s.closed {
		return nil, false, fmt.Errorf("locate journal cursor: %w", errBridgeStoreClosed)
	}
	if stmt := s.stmtJournalCursorStart; stmt != nil {
		err = stmt.QueryRowContext(
			ctx,
			epoch, int64(seq), journalEpochEndType, journalEpochStartType, string(rawOwner),
		).Scan(&start)
	} else {
		err = s.db.QueryRowContext(
			ctx,
			`SELECT COALESCE(MAX(e.log_id), 0) FROM bridge_event_journal e
			 JOIN bridge_event_journal h ON h.epoch = e.epoch AND h.seq = 0
			 WHERE e.epoch = ? AND e.seq = ? AND e.type != ? AND h.type = ? AND h.data_json = ?`,
			epoch, int64(seq), journalEpochEndType, journalEpochStartType, string(rawOwner),
		).Scan(&start)
	}
	if err != nil {
		return nil, false, fmt.Errorf("locate journal cursor: %w", err)
	}
	if start == 0 {
		return nil, false, nil
	}
	var rows *sql.Rows
	if stmt := s.stmtJournalReadAfter; stmt != nil {
		rows, err = stmt.QueryContext(ctx, start, maxJournalEvents+1)
	} else {
		rows, err = s.db.QueryContext(
			ctx,
			`SELECT log_id, epoch, seq, type, data_json, at_ms FROM bridge_event_journal WHERE log_id > ? ORDER BY log_id LIMIT ?`,
			start, maxJournalEvents+1,
		)
	}
	if err != nil {
		return nil, false, fmt.Errorf("read journal: %w", err)
	}
	defer func() { _ = rows.Close() }()
	previous := start
	evts = make([]BridgeEvent, 0, min(maxJournalEvents, maxReplayEvents*2))
	for rows.Next() {
		var (
			logID    int64
			evtEpoch string
			evtSeq   int64
			evt      BridgeEvent
			raw      sql.RawBytes
		)
		if err := rows.Scan(&logID, &evtEpoch, &evtSeq, &evt.Type, &raw, &evt.At); err != nil {
			return nil, false, fmt.Errorf("scan journal event: %w", err)
		}
		// Per-epoch sequence numbers alone cannot detect an entire missing epoch.
		if len(evts) >= maxJournalEvents ||
			(evt.Type == journalEpochStartType && (logID != previous+1 || !bytes.Equal(raw, rawOwner))) {
			return nil, false, nil
		}
		previous = logID
		if gapReplayableEventTypes[evt.Type] {
			if err := json.Unmarshal(raw, &evt.Data); err != nil {
				return nil, false, fmt.Errorf("unmarshal journal event: %w", err)
			}
		} else if !json.Valid(raw) {
			return nil, false, fmt.Errorf("unmarshal journal event: invalid JSON")
		}
		evt.Seq = uint64(evtSeq)
		evt.ID = formatEventCursor(evtEpoch, evt.Seq)
		evts = append(evts, evt)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate journal: %w", err)
	}
	return evts, true, nil
}

func (s *BridgeStore) pruneJournal(ctx context.Context) error {
	_, err := s.execCached(
		ctx, &s.stmtPruneJournal,
		`WITH cutoff AS (SELECT MAX(log_id) - ? AS id FROM bridge_event_journal)
		 DELETE FROM bridge_event_journal WHERE log_id <= (SELECT id FROM cutoff)
		 AND (type != ? OR epoch NOT IN (
		   SELECT DISTINCT epoch FROM bridge_event_journal WHERE log_id > (SELECT id FROM cutoff)
		 ))`,
		s.maxJournalEvents, journalEpochStartType,
	)
	return err
}
