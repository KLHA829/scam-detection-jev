package main

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	wastore "go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
)

func TestBridgeStoreClearUnreconciledContactsBatchesAtomically(t *testing.T) {
	ctx := context.Background()
	store, db := newTestBridgeStore(t)
	jids := []string{"85261110001@s.whatsapp.net", "85261110002@s.whatsapp.net", "85261110003@s.whatsapp.net"}
	for _, jid := range jids {
		if err := store.MarkUnreconciledContact(ctx, jid); err != nil {
			t.Fatalf("MarkUnreconciledContact(%s): %v", jid, err)
		}
	}
	if err := store.ClearUnreconciledContacts(ctx, nil); err != nil {
		t.Fatalf("empty batch: %v", err)
	}
	if _, err := db.ExecContext(ctx, `CREATE TRIGGER fail_bad_unreconciled_clear BEFORE DELETE ON bridge_unreconciled_contacts
		WHEN OLD.jid = '85261110002@s.whatsapp.net' BEGIN SELECT RAISE(ABORT, 'test failure'); END`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if err := store.ClearUnreconciledContacts(ctx, jids); err == nil {
		t.Fatal("batch clear succeeded despite delete failure")
	}
	for _, jid := range jids {
		found, err := store.HasUnreconciledContact(ctx, jid)
		if err != nil || !found {
			t.Fatalf("failed batch did not roll back %s: found=%v err=%v", jid, found, err)
		}
	}
	if _, err := db.ExecContext(ctx, `DROP TRIGGER fail_bad_unreconciled_clear`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
	if err := store.ClearUnreconciledContacts(ctx, []string{"", jids[0], jids[1], jids[0], "unknown@s.whatsapp.net"}); err != nil {
		t.Fatalf("batch clear: %v", err)
	}
	for i, wantFound := range []bool{false, false, true} {
		found, err := store.HasUnreconciledContact(ctx, jids[i])
		if err != nil || found != wantFound {
			t.Fatalf("after batch clear %s: found=%v err=%v want=%v", jids[i], found, err, wantFound)
		}
	}
	if err := store.ClearUnreconciledContact(ctx, jids[2]); err != nil {
		t.Fatalf("single clear: %v", err)
	}
	if found, err := store.HasUnreconciledContact(ctx, jids[2]); err != nil || found {
		t.Fatalf("after single clear: found=%v err=%v", found, err)
	}
}

func TestBridgeStorePreparedStatementsCloseSafely(t *testing.T) {
	ctx := context.Background()
	store, db := newTestBridgeStore(t)
	if len(store.stmts) == 0 {
		t.Fatal("no prepared statements initialized")
	}
	if err := store.SaveMessage(ctx, StoredMessage{ID: "close-check", ChatJID: "1@c.us", SenderJID: "1@c.us", MsgType: "chat", Body: "ok"}); err != nil {
		t.Fatalf("save before close: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}
	if len(store.stmts) != 0 || store.stmtSaveMessage != nil || !store.closed {
		t.Fatalf("statements were not released: len=%d stmt=%v closed=%v", len(store.stmts), store.stmtSaveMessage, store.closed)
	}
	if err := store.SaveMessage(ctx, StoredMessage{ID: "after-close", ChatJID: "1@c.us", SenderJID: "1@c.us"}); err == nil {
		t.Fatal("SaveMessage succeeded on closed store")
	}
	if _, _, err := store.GetMessage(ctx, "close-check"); err == nil {
		t.Fatal("GetMessage succeeded on closed store")
	}
	if err := store.ClearUnreconciledContacts(ctx, []string{"85261110001@s.whatsapp.net"}); err == nil {
		t.Fatal("ClearUnreconciledContacts succeeded on closed store")
	}
	if _, err := store.ResetAccountState(ctx); err == nil {
		t.Fatal("ResetAccountState succeeded on closed store")
	}
	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM bridge_messages`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("underlying db changed or unusable after store.Close: count=%d err=%v", count, err)
	}
}

func TestSQLiteBridgeDSNAppliesPragmasOnReopen(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	pragmas := func() map[string]string {
		db, err := openBridgeSQLite(ctx, path)
		if err != nil {
			t.Fatalf("open sqlite: %v", err)
		}
		defer func() { _ = db.Close() }()
		got := map[string]string{}
		for _, name := range []string{"foreign_keys", "journal_mode", "busy_timeout", "cache_size", "mmap_size", "journal_size_limit", "temp_store", "synchronous"} {
			var value string
			if err := db.QueryRowContext(ctx, "PRAGMA "+name).Scan(&value); err != nil {
				t.Fatalf("PRAGMA %s: %v", name, err)
			}
			got[name] = value
		}
		return got
	}
	first := pragmas()
	reopened := pragmas()
	want := map[string]string{
		"foreign_keys":       "1",
		"journal_mode":       "wal",
		"busy_timeout":       "5000",
		"cache_size":         "-1024",
		"mmap_size":          "0",
		"journal_size_limit": "4194304",
		"temp_store":         "1",
		"synchronous":        "2",
	}
	for _, got := range []map[string]string{first, reopened} {
		for name, value := range want {
			if got[name] != value {
				t.Fatalf("PRAGMA %s = %q, want %q (all=%v)", name, got[name], value, got)
			}
		}
	}
	for _, tc := range []struct {
		path string
		want []string
	}{
		{filepath.Join(t.TempDir(), "plain.db"), []string{"plain.db?_pragma=foreign_keys(1)", "&_pragma=temp_store(FILE)&_pragma=synchronous(FULL)"}},
		{filepath.Join(t.TempDir(), "query.db") + "?mode=rwc&_cache_size=10", []string{"?mode=rwc&_cache_size=10&_pragma=foreign_keys(1)", "&_pragma=cache_size(-1024)&"}},
		{"file::memory:?cache=shared", []string{"file::memory:?cache=shared&_pragma=foreign_keys(1)", "&_pragma=journal_mode(WAL)&"}},
		{"file::memory:?", []string{"file::memory:?_pragma=foreign_keys(1)"}},
	} {
		dsn := sqliteBridgeDSN(tc.path)
		for _, want := range tc.want {
			if !strings.Contains(dsn, want) {
				t.Fatalf("DSN %q missing %q", dsn, want)
			}
		}
		if strings.Contains(dsn, "??") || strings.Contains(dsn, "&&") || strings.Contains(dsn, "?&") {
			t.Fatalf("malformed DSN separator: %q", dsn)
		}
	}
}

func TestSQLiteBridgeDSNPreservesFragment(t *testing.T) {
	dsn := sqliteBridgeDSN("file:foo.db?mode=rwc#frag")
	if !strings.HasPrefix(dsn, "file:foo.db?mode=rwc&_pragma=foreign_keys(1)") {
		t.Fatalf("DSN %q does not append pragmas before fragment", dsn)
	}
	if !strings.HasSuffix(dsn, "&_pragma=synchronous(FULL)#frag") {
		t.Fatalf("DSN %q does not reattach fragment at end", dsn)
	}
	if strings.IndexByte(dsn, '#') < strings.Index(dsn, "_pragma=") {
		t.Fatalf("DSN %q swallowed pragmas into fragment", dsn)
	}
}

func TestImageExpiredTicketsDeletedOnRead(t *testing.T) {
	now := time.Now()
	s := &imageService{recent: make(map[imageRequest]imageTicket)}
	req := imageRequest{"m1", "1@c.us", "shadow"}
	expired := imageTicket{until: now.Add(-time.Second), chat: "1@c.us"}
	s.recent[req] = expired
	if _, ok := s.take(req, now); ok {
		t.Fatal("expired ticket was taken")
	}
	if _, ok := s.recent[req]; ok {
		t.Fatal("take left expired ticket in recent")
	}

	req2 := imageRequest{"m2", "1@c.us", "shadow"}
	ticket2 := imageTicket{until: now.Add(-time.Second), chat: "1@c.us"}
	s.recent[req2] = ticket2
	if s.current(req2, ticket2, now) {
		t.Fatal("expired ticket was current")
	}
	if _, ok := s.recent[req2]; ok {
		t.Fatal("current left expired ticket in recent")
	}

	req3 := imageRequest{"m3", "1@c.us", "shadow"}
	valid := imageTicket{until: now.Add(time.Minute), chat: "1@c.us"}
	s.recent[req3] = valid
	if !s.current(req3, valid, now) {
		t.Fatal("valid ticket rejected")
	}
	if _, ok := s.recent[req3]; !ok {
		t.Fatal("current deleted valid ticket")
	}
}

func TestReconcileBulkContactSyncClearsMarkersInBatch(t *testing.T) {
	ctx := context.Background()
	store, _ := newTestBridgeStore(t)
	bridge := &WhatsmeowBridge{store: store}
	cleared := []string{"85261120001@s.whatsapp.net", "85261120002@s.whatsapp.net"}
	kept := "85261120003@s.whatsapp.net"
	for _, jid := range append(append([]string{}, cleared...), kept) {
		if err := store.MarkUnreconciledContact(ctx, jid); err != nil {
			t.Fatalf("mark %s: %v", jid, err)
		}
	}
	bridge.reconcileBulkContactSync(ctx, []wastore.ContactEntry{
		{JID: types.NewJID("85261120001", types.DefaultUserServer)},
		{},
		{JID: types.NewJID("85261120002", types.DefaultUserServer)},
	})
	for _, jid := range cleared {
		if found, err := store.HasUnreconciledContact(ctx, jid); err != nil || found {
			t.Fatalf("marker %s not cleared: found=%v err=%v", jid, found, err)
		}
	}
	if found, err := store.HasUnreconciledContact(ctx, kept); err != nil || !found {
		t.Fatalf("unlisted marker %s cleared: found=%v err=%v", kept, found, err)
	}
}

func TestJournalEventsAfterPreservesReplayableFieldsOnly(t *testing.T) {
	ctx := context.Background()
	store, _ := newTestBridgeStore(t)
	if _, err := store.StartJournalEpoch(ctx, "ep"); err != nil {
		t.Fatalf("epoch: %v", err)
	}
	if err := store.BindJournalOwner(ctx, "ep", "a@c.us"); err != nil {
		t.Fatalf("bind: %v", err)
	}
	for i, evt := range []BridgeEvent{
		{Seq: 1, Type: "message", Data: map[string]any{"id": "m1"}},
		{Seq: 2, Type: "ready", Data: map[string]any{"selfWid": "a@c.us"}},
		{Seq: 3, Type: "vote_update", Data: map[string]any{"id": "v1"}},
	} {
		evt.ID = fmt.Sprintf("ep:%d", i+1)
		if err := store.AppendJournalEvent(ctx, "ep", evt); err != nil {
			t.Fatalf("append %s: %v", evt.Type, err)
		}
	}
	evts, known, err := store.JournalEventsAfter(ctx, "ep", 1, "a@c.us")
	if err != nil || !known {
		t.Fatalf("JournalEventsAfter: known=%v err=%v", known, err)
	}
	if len(evts) != 2 || evts[0].Type != "ready" || evts[0].Seq != 2 || evts[0].ID != "ep:2" || evts[0].Data != nil {
		t.Fatalf("non-replayable event fields wrong: %+v", evts)
	}
	if evts[1].Type != "vote_update" || evts[1].Seq != 3 || evts[1].ID != "ep:3" {
		t.Fatalf("replayable event fields wrong: %+v", evts[1])
	}
	data, ok := evts[1].Data.(map[string]any)
	if !ok || data["id"] != "v1" {
		t.Fatalf("replayable event data lost: %#v", evts[1].Data)
	}
	if _, err := store.db.ExecContext(ctx, `UPDATE bridge_event_journal SET data_json = '{bad' WHERE type = 'ready'`); err != nil {
		t.Fatalf("corrupt non-replayable row: %v", err)
	}
	if _, known, err := store.JournalEventsAfter(ctx, "ep", 1, "a@c.us"); err == nil || known {
		t.Fatalf("malformed non-replayable row did not fail closed: known=%v err=%v", known, err)
	}
}
