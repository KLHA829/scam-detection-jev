package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waAdv"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestJIDCanonicalizationAndParsing(t *testing.T) {
	pnAD := types.JID{User: "85261234567", Device: 12, Server: types.DefaultUserServer}
	if got := canonicalJID(pnAD); got != "85261234567@c.us" {
		t.Fatalf("canonicalJID(%v) = %q, want 85261234567@c.us", pnAD, got)
	}
	if got := phoneDigitsFromJID(pnAD); got != "85261234567" {
		t.Fatalf("phoneDigitsFromJID(%v) = %q", pnAD, got)
	}

	lid := types.JID{User: "201234567890", Device: 3, Server: types.HiddenUserServer}
	if got := canonicalJID(lid); got != "201234567890@lid" {
		t.Fatalf("canonicalJID(lid) = %q", got)
	}
	if got := phoneDigitsFromJID(lid); got != "" {
		t.Fatalf("LID digits must never leak as phone digits, got %q", got)
	}

	parsedCUS, err := parseInputJID("85261234567@c.us")
	if err != nil || parsedCUS.Server != types.DefaultUserServer || parsedCUS.User != "85261234567" {
		t.Fatalf("parseInputJID(@c.us) = (%v, %v)", parsedCUS, err)
	}
	parsedDigits, err := parseInputJID("+852 6123-4567")
	if err != nil || parsedDigits.Server != types.DefaultUserServer || parsedDigits.User != "85261234567" {
		t.Fatalf("parseInputJID(digits) = (%v, %v)", parsedDigits, err)
	}
	parsedLID, err := parseInputJID("99887766@lid")
	if err != nil || parsedLID.Server != types.HiddenUserServer || parsedLID.User != "99887766" {
		t.Fatalf("parseInputJID(@lid) = (%v, %v)", parsedLID, err)
	}
	if _, err := parseInputJID("   "); err == nil {
		t.Fatal("expected error for blank JID")
	}
}

func TestBridgeStorePersistenceAndPollDecoding(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "bridge.db")

	db, err := openBridgeSQLite(ctx, dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if runtime.GOOS != "windows" {
		st, err := os.Stat(dbPath)
		if err != nil {
			t.Fatalf("stat db: %v", err)
		}
		if perm := st.Mode().Perm(); perm != 0o600 {
			t.Fatalf("db permissions = %o, want 0600", perm)
		}
	}
	store, err := NewBridgeStore(ctx, db)
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	options := []string{"封鎖並封存", "只封存", "留低"}
	if err := store.SavePollOptions(ctx, "poll-1", "85299990000@c.us", options); err != nil {
		t.Fatalf("SavePollOptions: %v", err)
	}
	now := time.Now().Truncate(time.Second)
	if err := store.SaveMessage(ctx, StoredMessage{
		ID:        "m-1",
		ChatJID:   "85261112222@c.us",
		SenderJID: "85261112222@c.us",
		FromMe:    false,
		MsgType:   "image",
		Body:      "See attached screenshot",
		Timestamp: now.Add(-10 * time.Second),
	}); err != nil {
		t.Fatalf("SaveMessage m-1: %v", err)
	}
	if err := store.SaveMessage(ctx, StoredMessage{
		ID:        "m-2",
		ChatJID:   "85261112222@c.us",
		SenderJID: "85261112222@c.us",
		FromMe:    true,
		MsgType:   "chat",
		Body:      "second body",
		Timestamp: now,
	}); err != nil {
		t.Fatalf("SaveMessage m-2: %v", err)
	}
	if err := store.PutArchiveState(ctx, "85299990000@s.whatsapp.net", "85261112222@c.us", false); err != nil {
		t.Fatalf("PutArchiveState: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	reopened, err := openBridgeSQLite(ctx, dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer func() { _ = reopened.Close() }()
	store2, err := NewBridgeStore(ctx, reopened)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}

	archived, archiveFound, err := store2.GetArchiveState(ctx, "85299990000@s.whatsapp.net", "85261112222@c.us")
	if err != nil || !archiveFound || archived {
		t.Fatalf("GetArchiveState after reopen = (%v, %v, %v)", archived, archiveFound, err)
	}

	loadedOpts, found, err := store2.GetPollOptions(ctx, "poll-1")
	if err != nil || !found || len(loadedOpts) != 3 {
		t.Fatalf("GetPollOptions after reopen = (%v, %v, %v)", loadedOpts, found, err)
	}
	hash := sha256.Sum256([]byte("封鎖並封存"))
	resolved := ResolvePollVoteOptions(loadedOpts, [][]byte{hash[:]})
	if len(resolved) != 1 || resolved[0] != "封鎖並封存" {
		t.Fatalf("ResolvePollVoteOptions = %v", resolved)
	}

	imgMsg, found, err := store2.GetMessage(ctx, "m-1")
	if err != nil || !found || imgMsg.MsgType != "image" {
		t.Fatalf("GetMessage(m-1) = (%+v, %v, %v)", imgMsg, found, err)
	}

	last, found, err := store2.GetLastChatMessage(ctx, "85261112222@c.us")
	if err != nil || !found || last.ID != "m-2" || !last.FromMe || last.MsgType != "chat" {
		t.Fatalf("GetLastChatMessage = (%+v, %v, %v)", last, found, err)
	}
}

func TestBridgeStoreMigratesLegacyMessagesTable(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	db, err := openBridgeSQLite(ctx, dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()

	_, err = db.ExecContext(ctx, `
CREATE TABLE bridge_messages (
	msg_id TEXT PRIMARY KEY,
	chat_jid TEXT NOT NULL,
	sender_jid TEXT NOT NULL,
	from_me INTEGER NOT NULL,
	body TEXT NOT NULL,
	ts_unix INTEGER NOT NULL
);
INSERT INTO bridge_messages(msg_id, chat_jid, sender_jid, from_me, body, ts_unix)
VALUES ('legacy-1', '85261112222@c.us', '85261112222@c.us', 0, 'old caption or text', 1700000000);
`)
	if err != nil {
		t.Fatalf("seed legacy table: %v", err)
	}

	store, err := NewBridgeStore(ctx, db)
	if err != nil {
		t.Fatalf("NewBridgeStore migration: %v", err)
	}

	legacy, found, err := store.GetMessage(ctx, "legacy-1")
	if err != nil || !found || legacy.MsgType != "unknown" || legacy.Body != "old caption or text" {
		t.Fatalf("legacy row after migration = (%+v, %v, %v)", legacy, found, err)
	}

	if err := store.SaveMessage(ctx, StoredMessage{
		ID:        "new-1",
		ChatJID:   "85261112222@c.us",
		SenderJID: "85261112222@c.us",
		FromMe:    false,
		MsgType:   "chat",
		Body:      "fresh text",
		Timestamp: time.Unix(1700000010, 0),
	}); err != nil {
		t.Fatalf("SaveMessage after migration: %v", err)
	}
	newest, found, err := store.GetLastChatMessage(ctx, "85261112222@c.us")
	if err != nil || !found || newest.ID != "new-1" || newest.MsgType != "chat" {
		t.Fatalf("GetLastChatMessage after migration = (%+v, %v, %v)", newest, found, err)
	}
}

func TestContactSyncFailClosedGate(t *testing.T) {
	jid := types.NewJID("85261234567", types.DefaultUserServer)

	coldUnsaved := buildContactResponse(jid, types.ContactInfo{Found: true, PushName: "Stranger"}, false, "85299990000@c.us", "")
	if coldUnsaved.IsMyContact != nil {
		t.Fatalf("before contactsSynced, unsaved contact must be unknown (nil), got %v", *coldUnsaved.IsMyContact)
	}

	coldSaved := buildContactResponse(jid, types.ContactInfo{Found: true, FullName: "Mum"}, false, "85299990000@c.us", "")
	if coldSaved.IsMyContact == nil || !*coldSaved.IsMyContact || coldSaved.Name != "Mum" {
		t.Fatalf("saved name present before sync should stay true, got %+v", coldSaved)
	}

	syncedUnsaved := buildContactResponse(jid, types.ContactInfo{Found: true, PushName: "Stranger"}, true, "85299990000@c.us", "")
	if syncedUnsaved.IsMyContact == nil || *syncedUnsaved.IsMyContact {
		t.Fatalf("after contactsSynced, contact without saved name must be false, got %+v", syncedUnsaved)
	}

	selfResp := buildContactResponse(
		types.NewJID("85299990000", types.DefaultUserServer),
		types.ContactInfo{},
		true,
		"85299990000@c.us",
		"123@lid",
	)
	if !selfResp.IsMe {
		t.Fatalf("expected IsMe=true for selfWid, got %+v", selfResp)
	}
}

func TestNewWhatsmeowClientDisablesAutomaticHistoryDownload(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "history-sync.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	if !bridge.client.EmitAppStateEventsOnFullSync {
		t.Fatal("expected EmitAppStateEventsOnFullSync=true so full sync emits lid_contact rows")
	}
	if !bridge.client.ManualHistorySyncDownload {
		t.Fatal("expected ManualHistorySyncDownload=true so pair/reconnect does not auto-download history blobs")
	}
}

func TestLidContactMutationSavedInFullSync(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "lid-contact-sync.db")

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	if !bridge.client.EmitAppStateEventsOnFullSync {
		t.Fatal("full sync must emit app-state events so lid_contact rows reach the bridge")
	}
	emitLidContact := func(jid types.JID, name string) {
		bridge.handleEvent(&events.AppState{
			Index: []string{appstate.IndexLIDContact, jid.String()},
			SyncActionValue: &waSyncAction.SyncActionValue{
				LidContactAction: &waSyncAction.LidContactAction{
					FullName:  proto.String(name),
					FirstName: proto.String(name),
				},
			},
		})
	}

	lidJID := types.NewJID("555000333", types.HiddenUserServer)
	emitLidContact(lidJID, "Mum")

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.mu.Unlock()
	bridge.markContactsSyncedForGen(1)

	contact, err := bridge.GetContact(ctx, lidJID.String())
	if err != nil {
		t.Fatalf("GetContact(lid): %v", err)
	}
	if contact.IsMyContact == nil || !*contact.IsMyContact || contact.Name != "Mum" {
		t.Fatalf("saved lid_contact mutation must read as saved/Mum, got %+v", contact)
	}

	incrementalLID := types.NewJID("555000444", types.HiddenUserServer)
	emitLidContact(incrementalLID, "Auntie")
	incrementalContact, err := bridge.GetContact(ctx, incrementalLID.String())
	if err != nil {
		t.Fatalf("GetContact(incremental lid): %v", err)
	}
	if incrementalContact.IsMyContact == nil || !*incrementalContact.IsMyContact || incrementalContact.Name != "Auntie" {
		t.Fatalf("incremental lid_contact mutation must read as saved/Auntie, got %+v", incrementalContact)
	}
}

func TestContactRecoveryResyncsFailClosed(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "contact-recovery.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	type fetchResult struct {
		fullSync      bool
		syncedAtFetch bool
	}
	fetchDone := make(chan fetchResult, 1)
	attemptDone := make(chan error, 1)
	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		fetchDone <- fetchResult{fullSync: fullSync, syncedAtFetch: bridge.Health().ContactsSynced}
		return nil
	}
	// The gate reopens in completeContactSyncAttempt after the fetch returns, so
	// the completion signal must come from onSyncAttemptDone rather than the
	// fetch itself.
	bridge.onSyncAttemptDone = func(_ uint64, _ bool, err error) { attemptDone <- err }
	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.contactsSynced = true
	bridge.mu.Unlock()

	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow, Recovery: true})
	select {
	case res := <-fetchDone:
		if !res.fullSync {
			t.Fatal("recovery must force a full contact resync")
		}
		if res.syncedAtFetch {
			t.Fatal("recovery must close the contact gate while refetching")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for recovery contact resync")
	}
	select {
	case err := <-attemptDone:
		if err != nil {
			t.Fatalf("recovery resync attempt failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for recovery resync completion")
	}
	if !bridge.Health().ContactsSynced {
		t.Fatal("successful recovery resync should reopen the contact gate")
	}
}

func TestContactSyncAttemptTimeout(t *testing.T) {
	bridge := &WhatsmeowBridge{}
	if got := bridge.contactSyncAttemptTimeout(false); got != 30*time.Second {
		t.Fatalf("contactSyncAttemptTimeout(false) = %v, want 30s", got)
	}
	if got := bridge.contactSyncAttemptTimeout(true); got != 2*time.Minute {
		t.Fatalf("contactSyncAttemptTimeout(true) = %v, want 2m", got)
	}
}

func TestSyncContactsTimeoutMatchesFullSyncAttempt(t *testing.T) {
	cases := []struct {
		name         string
		seedRevision bool
		needsFull    bool
		want         time.Duration
	}{
		{name: "full_sync_flag", seedRevision: true, needsFull: true, want: fullContactSyncTimeout},
		{name: "cold_start_forced_full", seedRevision: false, needsFull: false, want: fullContactSyncTimeout},
		{name: "incremental", seedRevision: true, needsFull: false, want: incrementalContactSyncTimeout},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), tc.name+".db"), "ERROR")
			if err != nil {
				t.Fatalf("NewWhatsmeowBridge: %v", err)
			}
			defer func() { _ = bridge.Close() }()
			if tc.seedRevision {
				if err := bridge.store.SetMeta(ctx, metaKeyContactImportRevision, lidContactImportRevision); err != nil {
					t.Fatalf("SetMeta: %v", err)
				}
			}

			var attemptCtx context.Context
			bridge.fetchContactsFn = func(fetchCtx context.Context, _ bool) error {
				attemptCtx = fetchCtx
				return nil
			}
			bridge.mu.Lock()
			bridge.connected = true
			bridge.loggedIn = true
			bridge.connGen = 1
			bridge.syncNeedsFull = tc.needsFull
			bridge.mu.Unlock()

			bridge.syncContacts(ctx, 1)
			if attemptCtx == nil {
				t.Fatal("expected a contact sync attempt")
			}
			deadline, ok := attemptCtx.Deadline()
			if !ok {
				t.Fatal("contact sync attempt context has no deadline")
			}
			remaining := time.Until(deadline)
			if remaining > tc.want || remaining < tc.want-5*time.Second {
				t.Fatalf("contact sync attempt deadline remaining = %v, want ~%v", remaining, tc.want)
			}
		})
	}
}

func TestLidContactLiveAppStateEventSaved(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "lid-appstate-event.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.mu.Unlock()
	bridge.markContactsSyncedForGen(1)

	lidJID := types.NewJID("555000777", types.HiddenUserServer)
	bridge.handleEvent(&events.AppState{
		Index: []string{appstate.IndexLIDContact, lidJID.String()},
		SyncActionValue: &waSyncAction.SyncActionValue{
			LidContactAction: &waSyncAction.LidContactAction{
				FullName:  proto.String("Live Mum"),
				FirstName: proto.String("Live Mum"),
			},
		},
	})

	contact, err := bridge.GetContact(ctx, lidJID.String())
	if err != nil {
		t.Fatalf("GetContact(live lid): %v", err)
	}
	if contact.IsMyContact == nil || !*contact.IsMyContact || contact.Name != "Live Mum" {
		t.Fatalf("live AppState lid_contact event must save contact as saved/Live Mum, got %+v", contact)
	}
}

func TestContactRecoveryDuringInflightSyncForcesFullResync(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "recovery-inflight.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	type attempt struct {
		fullSync      bool
		syncedAtStart bool
	}
	attempts := make(chan attempt, 4)
	var callNum int
	var callMu sync.Mutex

	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		callMu.Lock()
		callNum++
		n := callNum
		callMu.Unlock()
		attempts <- attempt{fullSync: fullSync, syncedAtStart: bridge.Health().ContactsSynced}
		if n == 1 {
			close(firstStarted)
			<-releaseFirst
		}
		return nil
	}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.syncAttemptActive = true
	bridge.mu.Unlock()

	done := make(chan struct{})
	go func() {
		bridge.syncContacts(bridge.ctx, 1)
		close(done)
	}()

	<-firstStarted
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow, Recovery: true})
	close(releaseFirst)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for syncContacts to finish recovery resync")
	}

	close(attempts)
	var got []attempt
	for a := range attempts {
		got = append(got, a)
	}
	if len(got) != 2 {
		t.Fatalf("expected 2 sync attempts (initial + forced full recovery), got %d: %+v", len(got), got)
	}
	if !got[1].fullSync || got[1].syncedAtStart {
		t.Fatalf("second attempt after inflight recovery must be fullSync=true with ContactsSynced=false, got %+v", got[1])
	}
	if !bridge.Health().ContactsSynced {
		t.Fatal("expected ContactsSynced=true after recovery resync completes")
	}
}

func TestUpgradeFromNonzeroAppStateVersionForcesFullLidReplay(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "upgrade-lid-replay.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(appstate.WAPatchCriticalUnblockLow), 100, [128]byte{1}); err != nil {
		t.Fatalf("seed nonzero app state version: %v", err)
	}

	force, err := bridge.shouldForceFullContactImport(ctx, false)
	if err != nil {
		t.Fatalf("shouldForceFullContactImport: %v", err)
	}
	if !force {
		t.Fatal("upgrade without lid_contact_import_revision must force full replay even with nonzero app-state version")
	}

	if err := bridge.fetchContactAppState(ctx, false); err == nil {
		t.Fatal("expected disconnected FetchAppStatePatches to return error")
	}
	versionAfterFailedUpgrade, _, err := bridge.client.Store.AppState.GetAppStateVersion(ctx, string(appstate.WAPatchCriticalUnblockLow))
	if err != nil {
		t.Fatalf("GetAppStateVersion after failed upgrade replay: %v", err)
	}
	if versionAfterFailedUpgrade != 0 {
		t.Fatalf("expected upgrade replay to reset app-state version to 0 before snapshot fetch, got %d", versionAfterFailedUpgrade)
	}
	if _, found, err := bridge.store.GetMeta(ctx, metaKeyContactImportRevision); err != nil || found {
		t.Fatalf("failed upgrade replay must not persist import revision, got found=%v err=%v", found, err)
	}

	if err := bridge.store.SetMeta(ctx, metaKeyContactImportRevision, lidContactImportRevision); err != nil {
		t.Fatalf("SetMeta: %v", err)
	}
	forceAfterReplay, err := bridge.shouldForceFullContactImport(ctx, false)
	if err != nil {
		t.Fatalf("shouldForceFullContactImport after replay: %v", err)
	}
	if forceAfterReplay {
		t.Fatal("after lid_contact_import_revision is persisted, incremental sync should not force full replay")
	}
}

type failingContactNameStore struct {
	store.ContactStore
	err error
}

func (f failingContactNameStore) PutContactName(context.Context, types.JID, string, string) error {
	return f.err
}

func (f failingContactNameStore) PutAllContactNames(context.Context, []store.ContactEntry) error {
	return f.err
}

func TestLidContactWriteFailureInvalidatesInflightSync(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "lid-write-error.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	rawContacts := bridge.client.Store.Contacts
	writeFail := errors.New("sqlite write failed")
	bridge.client.Store.Contacts = failingContactNameStore{ContactStore: rawContacts, err: writeFail}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.contactsSynced = true
	bridge.syncAttemptActive = true
	startEpoch := bridge.syncEpoch
	bridge.mu.Unlock()

	lidJID := types.NewJID("555000999", types.HiddenUserServer)
	bridge.handleEvent(&events.AppState{
		Index: []string{appstate.IndexLIDContact, lidJID.String()},
		SyncActionValue: &waSyncAction.SyncActionValue{
			LidContactAction: &waSyncAction.LidContactAction{
				FullName:  proto.String("Mum"),
				FirstName: proto.String("Mum"),
			},
		},
	})

	bridge.mu.RLock()
	defer bridge.mu.RUnlock()
	if bridge.contactsSynced {
		t.Fatal("write failure must keep contactsSynced=false")
	}
	if !bridge.syncNeedsFull || !bridge.syncNeedsRetry {
		t.Fatalf("write failure must force a full retry, needsFull=%v needsRetry=%v", bridge.syncNeedsFull, bridge.syncNeedsRetry)
	}
	if bridge.syncEpoch == startEpoch {
		t.Fatal("write failure must invalidate the in-flight sync epoch")
	}
}

func TestContactWriteObserverSurfacesLegacyAndLIDWriteErrorsBounded(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "observer-write-err.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	bridge.ensureContactWritesWrapped()
	oldAttempt, _ := bridge.contactWrites.beginAttempt()
	newAttempt, _ := bridge.contactWrites.beginAttempt()

	writeFail := errors.New("sqlite write failed")
	bridge.contactWrites.ContactStore = failingContactNameStore{
		ContactStore: bridge.contactWrites.ContactStore,
		err:          writeFail,
	}
	_ = bridge.client.Store.Contacts.PutContactName(ctx, types.NewJID("85261234567", types.DefaultUserServer), "Alice", "Alice")
	if swallowed := bridge.contactWrites.takeErrForAttempt(oldAttempt); swallowed != nil {
		t.Fatalf("obsolete attempt %d must not drain write error from attempt %d, got %v", oldAttempt, newAttempt, swallowed)
	}
	if actual := bridge.contactWrites.takeErrForAttempt(newAttempt); !errors.Is(actual, writeFail) {
		t.Fatalf("expected legacy write failure on attempt %d, got %v", newAttempt, actual)
	}

	var attempts int
	bridge.syncRetryDelay = time.Millisecond
	bridge.fetchContactsFn = func(_ context.Context, _ bool) error {
		attempts++
		bridge.invalidateContactSyncForWriteError(writeFail)
		bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow})
		return writeFail
	}
	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.syncAttemptActive = true
	bridge.mu.Unlock()
	bridge.syncContacts(ctx, 1)
	if attempts != maxSyncAttempts {
		t.Fatalf("expected bounded %d syncAttempts on write failure, got %d", maxSyncAttempts, attempts)
	}
	if bridge.Health().ContactsSynced {
		t.Fatal("exhausted write failure retries must leave ContactsSynced=false")
	}
	if _, found, err := bridge.store.GetMeta(ctx, metaKeyContactImportRevision); err != nil || found {
		t.Fatalf("failed import must not persist import revision, got found=%v err=%v", found, err)
	}
}

func TestIndependentAppStateSyncCompleteWakesFinalAttempt(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "key-catchup-final.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	var calls int
	var mu sync.Mutex
	onFinal := make(chan struct{})
	releaseFinal := make(chan struct{})
	bridge.syncRetryDelay = time.Millisecond
	bridge.fetchContactsFn = func(_ context.Context, _ bool) error {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == maxSyncAttempts {
			close(onFinal)
			<-releaseFinal
			return errors.New("err key not found")
		}
		if n < maxSyncAttempts {
			return errors.New("err key not found")
		}
		return nil
	}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.syncAttemptActive = true
	bridge.mu.Unlock()

	done := make(chan struct{})
	go func() {
		bridge.syncContacts(ctx, 1)
		close(done)
	}()

	<-onFinal
	// Simulate an independent whatsmeow key-share AppStateSyncComplete (Recovery=false)
	// arriving after the bridge's final fetch finishes (bridgeFetchInFlight=false)
	// before syncContacts retires the attempt.
	bridge.mu.Lock()
	bridge.syncNeedsRetry = true
	bridge.bridgeFetchInFlight = false
	bridge.mu.Unlock()
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow, Recovery: false})
	close(releaseFinal)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for key-share catch-up retry")
	}
	if !bridge.Health().ContactsSynced {
		t.Fatal("independent AppStateSyncComplete during final attempt must wake a retry and reopen contact gate")
	}
}

func TestPairSuccessInvalidatesContactImportRevision(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "pair-import-revision.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	if err := bridge.store.SetMeta(ctx, metaKeyContactImportRevision, lidContactImportRevision); err != nil {
		t.Fatalf("SetMeta: %v", err)
	}
	bridge.handleEvent(&events.PairSuccess{})
	if _, found, err := bridge.store.GetMeta(ctx, metaKeyContactImportRevision); err != nil || found {
		t.Fatalf("PairSuccess must invalidate the prior contact import revision, found=%v err=%v", found, err)
	}
	force, err := bridge.shouldForceFullContactImport(ctx, false)
	if err != nil {
		t.Fatalf("shouldForceFullContactImport: %v", err)
	}
	if !force {
		t.Fatal("PairSuccess must force a full contact replay")
	}
}

func TestBuildContactLabelPatch(t *testing.T) {
	target := types.NewJID("85261234567", types.DefaultUserServer)

	setPatch := buildContactLabelPatch(target, "（可疑推銷）")
	if setPatch.Type != appstate.WAPatchCriticalUnblockLow {
		t.Fatalf("patch type = %q, want %q", setPatch.Type, appstate.WAPatchCriticalUnblockLow)
	}
	if len(setPatch.Mutations) != 1 {
		t.Fatalf("mutations len = %d", len(setPatch.Mutations))
	}
	act := setPatch.Mutations[0].Value.GetContactAction()
	if act.GetFullName() != "（可疑推銷）" || act.GetSaveOnPrimaryAddressbook() {
		t.Fatalf("unexpected ContactAction: %+v", act)
	}

	clearPatch := buildContactLabelPatch(target, "")
	clearAct := clearPatch.Mutations[0].Value.GetContactAction()
	if clearAct.GetFullName() != "" || clearAct.GetFirstName() != "" || clearAct.GetSaveOnPrimaryAddressbook() {
		t.Fatalf("unexpected clear ContactAction: %+v", clearAct)
	}
}

func newLoggedInTestBridge(t *testing.T, ctx context.Context) *WhatsmeowBridge {
	t.Helper()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "whatsmeow.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}
	bridge.ensureContactWritesWrapped()
	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.mu.Unlock()
	return bridge
}

type versionReadTrackingAppState struct {
	store.AppStateStore
	read *bool
}

func (s *versionReadTrackingAppState) GetAppStateVersion(ctx context.Context, name string) (uint64, [128]byte, error) {
	*s.read = true
	return s.AppStateStore.GetAppStateVersion(ctx, name)
}

func TestSendAppStateValidatesAfterReadingVersion(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	readVersion := false
	bridge.client.Store.AppState = &versionReadTrackingAppState{
		AppStateStore: bridge.client.Store.AppState,
		read:          &readVersion,
	}
	validationErr := errors.New("validation stopped send")
	validate := func(context.Context) error {
		if !readVersion {
			t.Error("validator ran before reading the current app-state version")
		}
		return validationErr
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	err := bridge.sendAppStateWithOperation(ctx, buildContactRemovalPatch(target), waServerSync.SyncdMutation_REMOVE, true, validate)
	if !errors.Is(err, validationErr) {
		t.Fatalf("send error = %v, want validation error", err)
	}
}

type conflictRenameInternals struct {
	bridge    *WhatsmeowBridge
	target    types.JID
	sendCalls int
}

func (f *conflictRenameInternals) SendIQ(context.Context, whatsmeow.DangerousInfoQuery) (*waBinary.Node, error) {
	f.sendCalls++
	return &waBinary.Node{
		Tag: "iq",
		Content: []waBinary.Node{{
			Tag: "sync",
			Content: []waBinary.Node{{
				Tag:   "collection",
				Attrs: waBinary.Attrs{"type": "error", "name": "critical_unblock_low"},
				Content: []waBinary.Node{{
					Tag:   "error",
					Attrs: waBinary.Attrs{"code": "409"},
				}},
			}},
		}},
	}, nil
}

func (f *conflictRenameInternals) DownloadExternalAppStateBlob(context.Context, *waServerSync.ExternalBlobReference) ([]byte, error) {
	return nil, errors.New("unexpected external blob download")
}

func (f *conflictRenameInternals) ApplyAppStatePatches(ctx context.Context, _ appstate.WAPatchName, state appstate.HashState, _ *appstate.PatchList, _ bool, _ *[]any) (appstate.HashState, error) {
	if err := f.bridge.client.Store.Contacts.PutContactName(ctx, f.target, "Delivery driver", "Delivery driver"); err != nil {
		return state, err
	}
	return state, nil
}

func (f *conflictRenameInternals) FetchAppState(context.Context, appstate.WAPatchName, bool, bool) ([]any, error) {
	return nil, errors.New("unexpected fetch after failed validation")
}

func (f *conflictRenameInternals) DispatchEvent(any) bool {
	return false
}

func TestSendAppStateConflictRetryRevalidatesOwnership(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyID := bytes.Repeat([]byte{0x42}, 8)
	keyData := bytes.Repeat([]byte{0x7}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyID, store.AppStateSyncKey{Data: keyData, Fingerprint: bytes.Repeat([]byte{0x1}, 32), Timestamp: 1}); err != nil {
		t.Fatalf("put app state key: %v", err)
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	keys := expandAppStateKeys(keyData)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMAC := concatAndHMAC(sha256.New, keys.index, indexBytes)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 1, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 1, []store.AppStateMutationMAC{{
		IndexMAC: indexMAC,
		ValueMAC: bytes.Repeat([]byte{0x99}, 32),
	}}); err != nil {
		t.Fatalf("put active mutation MAC: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}
	validateOwnership := func(validateCtx context.Context) error {
		latestInfo, err := bridge.client.Store.Contacts.GetContact(validateCtx, target)
		if err != nil {
			return err
		}
		if savedNameFromContactInfo(latestInfo) != "（可疑推銷）" {
			return errContactLabelChanged
		}
		return nil
	}
	internals := &conflictRenameInternals{bridge: bridge, target: target}
	err = bridge.sendAppStateWithOperationAndInternals(ctx, buildContactRemovalPatch(target), waServerSync.SyncdMutation_REMOVE, true, validateOwnership, internals)
	if !errors.Is(err, errContactLabelChanged) {
		t.Fatalf("send error = %v, want contact-label-changed validation error", err)
	}
	if internals.sendCalls != 1 {
		t.Fatalf("send calls = %d, want 1 conflicted attempt only", internals.sendCalls)
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("get renamed contact: %v", err)
	}
	if got := savedNameFromContactInfo(info); got != "Delivery driver" {
		t.Fatalf("contact name = %q, want user rename preserved", got)
	}
}

type captureSendInternals struct {
	bridge      *WhatsmeowBridge
	clearTarget types.JID
	sentPatches [][]byte
}

func (c *captureSendInternals) SendIQ(_ context.Context, query whatsmeow.DangerousInfoQuery) (*waBinary.Node, error) {
	syncNode, _ := query.Content.([]waBinary.Node)
	if len(syncNode) > 0 {
		if col, ok := syncNode[0].GetOptionalChildByTag("collection"); ok {
			if patchNode, ok := col.GetOptionalChildByTag("patch"); ok {
				if raw, ok := patchNode.Content.([]byte); ok {
					c.sentPatches = append(c.sentPatches, append([]byte(nil), raw...))
				}
			}
		}
	}
	return &waBinary.Node{
		Tag: "iq",
		Content: []waBinary.Node{{
			Tag: "sync",
			Content: []waBinary.Node{{
				Tag:   "collection",
				Attrs: waBinary.Attrs{"name": "critical_unblock_low"},
			}},
		}},
	}, nil
}

func (c *captureSendInternals) DownloadExternalAppStateBlob(context.Context, *waServerSync.ExternalBlobReference) ([]byte, error) {
	return nil, errors.New("unexpected external blob download")
}

func (c *captureSendInternals) ApplyAppStatePatches(_ context.Context, _ appstate.WAPatchName, state appstate.HashState, _ *appstate.PatchList, _ bool, _ *[]any) (appstate.HashState, error) {
	return state, nil
}

func (c *captureSendInternals) FetchAppState(ctx context.Context, name appstate.WAPatchName, _ bool, _ bool) ([]any, error) {
	if c.bridge != nil && c.bridge.client != nil && c.bridge.client.Store != nil && c.bridge.client.Store.AppState != nil && len(c.sentPatches) > 0 {
		var patch waServerSync.SyncdPatch
		if err := proto.Unmarshal(c.sentPatches[len(c.sentPatches)-1], &patch); err == nil {
			var removedIndexMACs [][]byte
			var addedMACs []store.AppStateMutationMAC
			for _, m := range patch.GetMutations() {
				switch m.GetOperation() {
				case waServerSync.SyncdMutation_REMOVE:
					if idx := m.GetRecord().GetIndex().GetBlob(); len(idx) > 0 {
						removedIndexMACs = append(removedIndexMACs, idx)
					}
				case waServerSync.SyncdMutation_SET:
					idx := m.GetRecord().GetIndex().GetBlob()
					val := m.GetRecord().GetValue().GetBlob()
					if len(idx) > 0 && len(val) >= 32 {
						addedMACs = append(addedMACs, store.AppStateMutationMAC{
							IndexMAC: idx,
							ValueMAC: val[len(val)-32:],
						})
					}
				}
			}
			if len(addedMACs) > 0 {
				if err := c.bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(name), 1, addedMACs); err != nil {
					return nil, err
				}
			}
			if len(removedIndexMACs) > 0 {
				if err := c.bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(name), removedIndexMACs); err != nil {
					return nil, err
				}
				if !c.clearTarget.IsEmpty() && c.bridge.client.Store.Contacts != nil {
					if err := c.bridge.client.Store.Contacts.PutContactName(ctx, c.clearTarget, "", ""); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return nil, nil
}

func (c *captureSendInternals) DispatchEvent(any) bool {
	return false
}

func TestSendAppStateRemoveAfterKeyRotationUsesOriginatingKey(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}

	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	keysA := expandAppStateKeys(keyDataA)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMACA := concatAndHMAC(sha256.New, keysA.index, indexBytes)
	prevValueMAC := bytes.Repeat([]byte{0x88}, 32)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 5, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 5, []store.AppStateMutationMAC{{
		IndexMAC: indexMACA,
		ValueMAC: prevValueMAC,
	}}); err != nil {
		t.Fatalf("put key-A mutation MAC: %v", err)
	}
	if err := bridge.store.SaveBotContactLabel(ctx, target.String(), keyIDA, indexMACA, prevValueMAC, "（可疑推銷）"); err != nil {
		t.Fatalf("save bot contact label: %v", err)
	}

	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	internals := &captureSendInternals{bridge: bridge}
	err = bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if err != nil {
		t.Fatalf("DeleteContactLabel after key rotation: %v", err)
	}
	if len(internals.sentPatches) != 1 {
		t.Fatalf("sent patches = %d, want 1", len(internals.sentPatches))
	}

	patch, mutation := decodeAppStateMutationForTest(t, internals.sentPatches[0])
	if !bytes.Equal(patch.GetKeyID().GetID(), keyIDA) {
		t.Fatalf("patch key ID = %x, want originating key A %x", patch.GetKeyID().GetID(), keyIDA)
	}
	if !bytes.Equal(mutation.GetRecord().GetKeyID().GetID(), keyIDA) {
		t.Fatalf("mutation key ID = %x, want originating key A %x", mutation.GetRecord().GetKeyID().GetID(), keyIDA)
	}
	if mutation.GetOperation() != waServerSync.SyncdMutation_REMOVE {
		t.Fatalf("mutation operation = %s, want REMOVE", mutation.GetOperation())
	}
	if !bytes.Equal(mutation.GetRecord().GetIndex().GetBlob(), indexMACA) {
		t.Fatalf("mutation index MAC does not match key A record")
	}
	_ = decryptAppStateMutationForTest(t, mutation, keyDataA)

	remainingMAC, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(patchInfo.Type), indexMACA)
	if err != nil {
		t.Fatalf("check remaining key-A MAC: %v", err)
	}
	if remainingMAC != nil {
		t.Fatalf("expected key-A mutation MAC to be removed, still got %x", remainingMAC)
	}

	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}
	if got := savedNameFromContactInfo(info); got != "" {
		t.Fatalf("contact name = %q, want cleared after REMOVE", got)
	}
}

func TestSendAppStateRemoveAfterKeyRotationClearsAllMatchingKeys(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}
	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMACA := concatAndHMAC(sha256.New, expandAppStateKeys(keyDataA).index, indexBytes)
	indexMACB := concatAndHMAC(sha256.New, expandAppStateKeys(keyDataB).index, indexBytes)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 6, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 6, []store.AppStateMutationMAC{
		{IndexMAC: indexMACA, ValueMAC: bytes.Repeat([]byte{0x88}, 32)},
		{IndexMAC: indexMACB, ValueMAC: bytes.Repeat([]byte{0x99}, 32)},
	}); err != nil {
		t.Fatalf("put mutation MACs: %v", err)
	}
	if err := bridge.store.SaveBotContactLabel(ctx, target.String(), keyIDA, indexMACA, bytes.Repeat([]byte{0x88}, 32), "（可疑推銷）"); err != nil {
		t.Fatalf("save bot contact label A: %v", err)
	}
	if err := bridge.store.SaveBotContactLabel(ctx, target.String(), keyIDB, indexMACB, bytes.Repeat([]byte{0x99}, 32), "（可疑推銷）"); err != nil {
		t.Fatalf("save bot contact label B: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	err = bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if err != nil {
		t.Fatalf("DeleteContactLabel across rotated keys: %v", err)
	}
	if len(internals.sentPatches) != 2 {
		t.Fatalf("sent patches = %d, want 2 (one per matching key)", len(internals.sentPatches))
	}
	for _, mac := range [][]byte{indexMACA, indexMACB} {
		remaining, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(patchInfo.Type), mac)
		if err != nil {
			t.Fatalf("check remaining MAC: %v", err)
		}
		if remaining != nil {
			t.Fatalf("expected mutation MAC %x to be removed", mac)
		}
	}
}

func TestDeleteContactLabelPreservesUserRecordUnderOtherKey(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	bridge.fetchContactsFn = func(context.Context, bool) error { return nil }

	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}
	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMACA := concatAndHMAC(sha256.New, expandAppStateKeys(keyDataA).index, indexBytes)
	indexMACB := concatAndHMAC(sha256.New, expandAppStateKeys(keyDataB).index, indexBytes)
	userValueMAC := bytes.Repeat([]byte{0x77}, 32)
	botValueMAC := bytes.Repeat([]byte{0x99}, 32)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 6, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 6, []store.AppStateMutationMAC{
		{IndexMAC: indexMACA, ValueMAC: userValueMAC},
		{IndexMAC: indexMACB, ValueMAC: botValueMAC},
	}); err != nil {
		t.Fatalf("put mutation MACs: %v", err)
	}
	if err := bridge.store.SaveBotContactLabel(ctx, target.String(), keyIDB, indexMACB, botValueMAC, "（可疑推銷）"); err != nil {
		t.Fatalf("save bot contact label ownership: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	err = bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if err != nil {
		t.Fatalf("DeleteContactLabel on mixed-key contact: %v", err)
	}
	if len(internals.sentPatches) != 1 {
		t.Fatalf("sent patches = %d, want 1 (only bot-owned key B)", len(internals.sentPatches))
	}
	patch, _ := decodeAppStateMutationForTest(t, internals.sentPatches[0])
	if !bytes.Equal(patch.GetKeyID().GetID(), keyIDB) {
		t.Fatalf("removed key ID = %x, want bot-owned key B %x", patch.GetKeyID().GetID(), keyIDB)
	}
	remainingUserMAC, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(patchInfo.Type), indexMACA)
	if err != nil {
		t.Fatalf("check user key-A MAC: %v", err)
	}
	if !bytes.Equal(remainingUserMAC, userValueMAC) {
		t.Fatalf("user record under key A was deleted or altered: got %x, want %x", remainingUserMAC, userValueMAC)
	}
	remainingBotMAC, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(patchInfo.Type), indexMACB)
	if err != nil {
		t.Fatalf("check bot key-B MAC: %v", err)
	}
	if remainingBotMAC != nil {
		t.Fatalf("bot record under key B should be removed, still got %x", remainingBotMAC)
	}

	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	contactResp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after preserving user record: %v", err)
	}
	if contactResp.IsMyContact != nil {
		t.Fatalf("expected IsMyContact=nil (unknown saved status) while surviving user record is unreconciled, got %v", *contactResp.IsMyContact)
	}

	if err := bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(patchInfo.Type), [][]byte{indexMACA}); err != nil {
		t.Fatalf("delete surviving user MAC: %v", err)
	}
	afterDeleteResp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after user deleted surviving record: %v", err)
	}
	if afterDeleteResp.IsMyContact == nil || *afterDeleteResp.IsMyContact {
		t.Fatalf("expected IsMyContact=false once surviving record is deleted, got %v", afterDeleteResp.IsMyContact)
	}
}

func TestSetContactLabelRecordsExactKeyAcrossRotation(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 1, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := bridge.setContactLabelWithInternals(ctx, "85261234567", "（可疑推銷）", internals); err != nil {
		t.Fatalf("setContactLabelWithInternals under key A: %v", err)
	}

	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	err := bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if err != nil {
		t.Fatalf("deleteContactLabelWithSender after key rotation: %v", err)
	}
	if len(internals.sentPatches) != 2 {
		t.Fatalf("sent patches = %d, want 2 (SET under A, REMOVE under A)", len(internals.sentPatches))
	}
	removePatch, _ := decodeAppStateMutationForTest(t, internals.sentPatches[1])
	if !bytes.Equal(removePatch.GetKeyID().GetID(), keyIDA) {
		t.Fatalf("REMOVE key ID = %x, want key A %x", removePatch.GetKeyID().GetID(), keyIDA)
	}
}

type sameKeyUserRenameInternals struct {
	captureSendInternals
	target   types.JID
	userMAC  []byte
	userName string
}

func (s *sameKeyUserRenameInternals) FetchAppState(ctx context.Context, name appstate.WAPatchName, fullSync bool, onlyIfNotSynced bool) ([]any, error) {
	if _, err := s.captureSendInternals.FetchAppState(ctx, name, fullSync, onlyIfNotSynced); err != nil {
		return nil, err
	}
	if len(s.sentPatches) > 0 {
		var patch waServerSync.SyncdPatch
		if err := proto.Unmarshal(s.sentPatches[len(s.sentPatches)-1], &patch); err == nil && len(patch.GetMutations()) > 0 {
			idx := patch.GetMutations()[0].GetRecord().GetIndex().GetBlob()
			if len(idx) > 0 {
				if err := s.bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(name), 2, []store.AppStateMutationMAC{{
					IndexMAC: idx,
					ValueMAC: s.userMAC,
				}}); err != nil {
					return nil, err
				}
				if err := s.bridge.client.Store.Contacts.PutContactName(ctx, s.target, s.userName, s.userName); err != nil {
					return nil, err
				}
			}
		}
	}
	return nil, nil
}

func TestSetContactLabelDoesNotOverwriteSameKeyUserRenameDuringFetch(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyID := bytes.Repeat([]byte{0x41}, 8)
	keyData := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyID, store.AppStateSyncKey{
		Data:        keyData,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key: %v", err)
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(appstate.WAPatchCriticalUnblockLow), 1, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}

	userMAC := bytes.Repeat([]byte{0xAB}, 32)
	internals := &sameKeyUserRenameInternals{
		captureSendInternals: captureSendInternals{bridge: bridge},
		target:               target,
		userMAC:              userMAC,
		userName:             "Ada",
	}
	if err := bridge.setContactLabelWithInternals(ctx, "85261234567", "（可疑推銷）", internals); err != nil {
		t.Fatalf("setContactLabelWithInternals: %v", err)
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}
	if got := savedNameFromContactInfo(info); got != "Ada" {
		t.Fatalf("contact name = %q, want synced user rename Ada preserved", got)
	}
	owned, err := bridge.store.ListBotContactLabels(ctx, target.String())
	if err != nil {
		t.Fatalf("list bot contact labels: %v", err)
	}
	if len(owned) != 0 {
		t.Fatalf("expected 0 bot ownership rows when post-write sync superseded SET, got %d", len(owned))
	}
}

type sameKeyRemovedDuringFetchInternals struct {
	captureSendInternals
	target types.JID
}

func (s *sameKeyRemovedDuringFetchInternals) FetchAppState(ctx context.Context, name appstate.WAPatchName, fullSync bool, onlyIfNotSynced bool) ([]any, error) {
	if _, err := s.captureSendInternals.FetchAppState(ctx, name, fullSync, onlyIfNotSynced); err != nil {
		return nil, err
	}
	if len(s.sentPatches) > 0 {
		var patch waServerSync.SyncdPatch
		if err := proto.Unmarshal(s.sentPatches[len(s.sentPatches)-1], &patch); err == nil && len(patch.GetMutations()) > 0 {
			idx := patch.GetMutations()[0].GetRecord().GetIndex().GetBlob()
			if len(idx) > 0 {
				if err := s.bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(name), [][]byte{idx}); err != nil {
					return nil, err
				}
				if err := s.bridge.client.Store.Contacts.PutContactName(ctx, s.target, "", ""); err != nil {
					return nil, err
				}
			}
		}
	}
	return nil, nil
}

func TestSetContactLabelDoesNotRestoreSameKeyRemovedDuringFetch(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyID := bytes.Repeat([]byte{0x41}, 8)
	keyData := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyID, store.AppStateSyncKey{
		Data:        keyData,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key: %v", err)
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(appstate.WAPatchCriticalUnblockLow), 1, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}

	internals := &sameKeyRemovedDuringFetchInternals{
		captureSendInternals: captureSendInternals{bridge: bridge},
		target:               target,
	}
	if err := bridge.setContactLabelWithInternals(ctx, "85261234567", "（可疑推銷）", internals); err != nil {
		t.Fatalf("setContactLabelWithInternals: %v", err)
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}
	if got := savedNameFromContactInfo(info); got != "" {
		t.Fatalf("contact name = %q, want absent when post-write sync removed label", got)
	}
	owned, err := bridge.store.ListBotContactLabels(ctx, target.String())
	if err != nil {
		t.Fatalf("list bot contact labels: %v", err)
	}
	if len(owned) != 0 {
		t.Fatalf("expected 0 bot ownership rows when post-write sync removed SET, got %d", len(owned))
	}
}

func TestDeleteContactLabelRefusesUnownedHistoricalKey(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}
	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	target := types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMACA := concatAndHMAC(sha256.New, expandAppStateKeys(keyDataA).index, indexBytes)
	userValueMAC := bytes.Repeat([]byte{0x77}, 32)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 5, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 5, []store.AppStateMutationMAC{{
		IndexMAC: indexMACA,
		ValueMAC: userValueMAC,
	}}); err != nil {
		t.Fatalf("put unowned key-A MAC: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put visible name: %v", err)
	}

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	err = bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if !errors.Is(err, errActiveAppStateRecordNotFound) {
		t.Fatalf("expected errActiveAppStateRecordNotFound, got %v", err)
	}
	if len(internals.sentPatches) != 0 {
		t.Fatalf("sent patches = %d, want 0 when only unowned historical key exists", len(internals.sentPatches))
	}
	remainingMAC, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(patchInfo.Type), indexMACA)
	if err != nil || !bytes.Equal(remainingMAC, userValueMAC) {
		t.Fatalf("unowned historical record under key A was altered: got %x, err=%v", remainingMAC, err)
	}
}

// seedTwoKeyContactLabel installs app-state keys A and B where B holds the bot
// warning label and A holds a surviving user record for the same contact index,
// then marks the contact with the visible bot label.
func seedTwoKeyContactLabel(t *testing.T, ctx context.Context, bridge *WhatsmeowBridge) (target types.JID, indexMACA, indexMACB []byte) {
	t.Helper()
	keyIDA := bytes.Repeat([]byte{0x41}, 8)
	keyDataA := bytes.Repeat([]byte{0x11}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDA, store.AppStateSyncKey{
		Data:        keyDataA,
		Fingerprint: bytes.Repeat([]byte{0x01}, 32),
		Timestamp:   100,
	}); err != nil {
		t.Fatalf("put key A: %v", err)
	}
	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}

	target = types.NewJID("85261234567", types.DefaultUserServer)
	patchInfo := buildContactRemovalPatch(target)
	indexBytes, err := json.Marshal(patchInfo.Mutations[0].Index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	indexMACA = concatAndHMAC(sha256.New, expandAppStateKeys(keyDataA).index, indexBytes)
	indexMACB = concatAndHMAC(sha256.New, expandAppStateKeys(keyDataB).index, indexBytes)
	botValueMAC := bytes.Repeat([]byte{0x99}, 32)
	if err := bridge.client.Store.AppState.PutAppStateVersion(ctx, string(patchInfo.Type), 6, [128]byte{}); err != nil {
		t.Fatalf("put app state version: %v", err)
	}
	if err := bridge.client.Store.AppState.PutAppStateMutationMACs(ctx, string(patchInfo.Type), 6, []store.AppStateMutationMAC{
		{IndexMAC: indexMACA, ValueMAC: bytes.Repeat([]byte{0x55}, 32)},
		{IndexMAC: indexMACB, ValueMAC: botValueMAC},
	}); err != nil {
		t.Fatalf("put mutation MACs: %v", err)
	}
	if err := bridge.store.SaveBotContactLabel(ctx, target.String(), keyIDB, indexMACB, botValueMAC, "（可疑推銷）"); err != nil {
		t.Fatalf("save bot contact label: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}
	return target, indexMACA, indexMACB
}

func runDeleteContactLabelWithInternals(ctx context.Context, bridge *WhatsmeowBridge, internals *captureSendInternals) error {
	return bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
}

func awaitRebuildSignals(t *testing.T, rebuildCalls <-chan bool, rebuildDone <-chan error) {
	t.Helper()
	select {
	case fullSync := <-rebuildCalls:
		if !fullSync {
			t.Fatal("contact rebuild after a surviving record must be a full sync")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for contact rebuild fetch")
	}
	select {
	case err := <-rebuildDone:
		if err != nil {
			t.Fatalf("contact rebuild failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for contact rebuild completion")
	}
}

func TestDeleteContactLabelRebuildRestoresSurvivingUserName(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, _, _ := seedTwoKeyContactLabel(t, ctx, bridge)

	rebuildCalls := make(chan bool, 4)
	rebuildDone := make(chan error, 4)
	fetchGate := make(chan struct{})
	bridge.onSyncAttemptDone = func(_ uint64, _ bool, err error) { rebuildDone <- err }
	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		rebuildCalls <- fullSync
		<-fetchGate
		if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "Alice", "Alice"); err != nil {
			return err
		}
		bridge.handleEvent(&events.Contact{
			JID: target,
			Action: &waSyncAction.ContactAction{
				FullName:  proto.String("Alice"),
				FirstName: proto.String("Alice"),
			},
		})
		return nil
	}
	bridge.mu.Lock()
	bridge.connGen = 1
	bridge.mu.Unlock()

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := runDeleteContactLabelWithInternals(ctx, bridge, internals); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	close(fetchGate)
	awaitRebuildSignals(t, rebuildCalls, rebuildDone)

	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after rebuild restored user name: %v", err)
	}
	if resp.Name != "Alice" || resp.IsMyContact == nil || !*resp.IsMyContact {
		t.Fatalf("expected Name=Alice and IsMyContact=true after rebuild, got Name=%q IsMyContact=%v", resp.Name, resp.IsMyContact)
	}
}

func TestDeleteContactLabelStaysUnknownWhenSurvivingRecordNameBlank(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, indexMACA, _ := seedTwoKeyContactLabel(t, ctx, bridge)

	rebuildCalls := make(chan bool, 4)
	rebuildDone := make(chan error, 4)
	fetchGate := make(chan struct{})
	bridge.onSyncAttemptDone = func(_ uint64, _ bool, err error) { rebuildDone <- err }
	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		rebuildCalls <- fullSync
		<-fetchGate
		if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "", ""); err != nil {
			return err
		}
		bridge.handleEvent(&events.Contact{
			JID:    target,
			Action: &waSyncAction.ContactAction{},
		})
		return nil
	}
	bridge.mu.Lock()
	bridge.connGen = 1
	bridge.mu.Unlock()

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := runDeleteContactLabelWithInternals(ctx, bridge, internals); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	close(fetchGate)
	awaitRebuildSignals(t, rebuildCalls, rebuildDone)

	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after blank rebuild: %v", err)
	}
	if resp.IsMyContact != nil {
		t.Fatalf("expected IsMyContact=nil (name cannot be established from surviving records), got %v", *resp.IsMyContact)
	}
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("unreconciled marker must survive while the surviving record keeps the name unknown, got %v err=%v", unreconciled, err)
	}
	if _, err := bridge.client.Store.AppState.GetAppStateMutationMAC(ctx, string(buildContactRemovalPatch(target).Type), indexMACA); err != nil {
		t.Fatalf("check surviving MAC: %v", err)
	}
}

func TestDeleteContactLabelClearsMarkerAfterVerifiedRebuildOmitsTarget(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, _, _ := seedTwoKeyContactLabel(t, ctx, bridge)
	patchInfo := buildContactRemovalPatch(target)

	rebuildCalls := make(chan bool, 4)
	rebuildDone := make(chan error, 4)
	fetchGate := make(chan struct{})
	bridge.onSyncAttemptDone = func(_ uint64, _ bool, err error) { rebuildDone <- err }
	bridge.fetchContactsFn = func(fetchCtx context.Context, fullSync bool) error {
		rebuildCalls <- fullSync
		<-fetchGate
		// A verified full rebuild resets the collection and the snapshot holds
		// no record for the target, so the surviving MACs are gone for good.
		if err := bridge.client.Store.AppState.DeleteAppStateVersion(fetchCtx, string(patchInfo.Type)); err != nil {
			return err
		}
		if err := bridge.client.Store.AppState.PutAppStateVersion(fetchCtx, string(patchInfo.Type), 7, [128]byte{}); err != nil {
			return err
		}
		if err := bridge.client.Store.Contacts.PutAllContactNames(fetchCtx, []store.ContactEntry{{
			JID:      types.NewJID("85260000000", types.DefaultUserServer),
			FullName: "Other Contact",
		}}); err != nil {
			return err
		}
		return nil
	}
	bridge.mu.Lock()
	bridge.connGen = 1
	bridge.mu.Unlock()

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := runDeleteContactLabelWithInternals(ctx, bridge, internals); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	close(fetchGate)
	awaitRebuildSignals(t, rebuildCalls, rebuildDone)

	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after verified rebuild omitted target: %v", err)
	}
	if resp.IsMyContact == nil || *resp.IsMyContact {
		t.Fatalf("expected IsMyContact=false once a verified rebuild confirms no record survives, got %v", resp.IsMyContact)
	}
}

func TestDeleteContactLabelStaysFailClosedUntilRebuildVerifies(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, _, _ := seedTwoKeyContactLabel(t, ctx, bridge)
	patchInfo := buildContactRemovalPatch(target)

	bridge.syncRetryDelay = time.Hour
	releaseFetch := make(chan struct{})
	fetchGate := make(chan struct{})
	fetchCalls := make(chan bool, 4)
	var fetchMu sync.Mutex
	fetchCount := 0
	bridge.fetchContactsFn = func(fetchCtx context.Context, fullSync bool) error {
		fetchMu.Lock()
		fetchCount++
		n := fetchCount
		fetchMu.Unlock()
		fetchCalls <- fullSync
		<-fetchGate
		if n == 1 {
			// Mirror whatsmeow's destructive full fetch: the version row is
			// deleted (cascading to the mutation MACs) before the snapshot
			// download, which then fails.
			if err := bridge.client.Store.AppState.DeleteAppStateVersion(fetchCtx, string(patchInfo.Type)); err != nil {
				return err
			}
			close(releaseFetch)
			return errors.New("snapshot download failed")
		}
		<-releaseFetch
		if !fullSync {
			return errors.New("contact rebuild retry must stay a full sync")
		}
		if err := bridge.client.Store.AppState.PutAppStateVersion(fetchCtx, string(patchInfo.Type), 7, [128]byte{}); err != nil {
			return err
		}
		if err := bridge.client.Store.Contacts.PutContactName(fetchCtx, target, "Alice", "Alice"); err != nil {
			return err
		}
		bridge.handleEvent(&events.Contact{
			JID: target,
			Action: &waSyncAction.ContactAction{
				FullName:  proto.String("Alice"),
				FirstName: proto.String("Alice"),
			},
		})
		return nil
	}
	bridge.mu.Lock()
	bridge.connGen = 1
	bridge.mu.Unlock()

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := runDeleteContactLabelWithInternals(ctx, bridge, internals); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	close(fetchGate)

	// The removal invalidates contact authority before the destructive rebuild
	// and the failed snapshot download must not reopen the saved-status gate.
	if bridge.Health().ContactsSynced {
		t.Fatal("contact sync must stay invalid while the rebuild is unverified")
	}
	select {
	case fullSync := <-fetchCalls:
		if !fullSync {
			t.Fatal("contact rebuild must request a full sync")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for contact rebuild fetch")
	}
	<-releaseFetch

	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact during failed rebuild: %v", err)
	}
	if resp.IsMyContact != nil {
		t.Fatalf("expected IsMyContact=nil while the MAC cache is wiped and rebuild unverified, got %v", *resp.IsMyContact)
	}
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("unreconciled marker must not clear from MAC absence before the rebuild verifies, got %v err=%v", unreconciled, err)
	}

	// Wake the retry; the verified rebuild restores the surviving user name.
	select {
	case bridge.syncRetryWake <- struct{}{}:
	default:
	}
	deadline := time.Now().Add(2 * time.Second)
	for !bridge.Health().ContactsSynced && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !bridge.Health().ContactsSynced {
		t.Fatal("verified contact rebuild must reopen the contact gate")
	}
	resp, err = bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after verified rebuild: %v", err)
	}
	if resp.Name != "Alice" || resp.IsMyContact == nil || !*resp.IsMyContact {
		t.Fatalf("expected Name=Alice IsMyContact=true after verified rebuild, got Name=%q IsMyContact=%v", resp.Name, resp.IsMyContact)
	}
}

func TestContactEventKeepsMarkerWhenSnapshotSetPrecedesRemove(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, indexMACA, indexMACB := seedTwoKeyContactLabel(t, ctx, bridge)
	patchInfo := buildContactRemovalPatch(target)

	// Simulate the post-REMOVE replay state: the bot label's REMOVE already
	// blanked the stored name while the key-A user record stays active.
	if err := bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(patchInfo.Type), [][]byte{indexMACB}); err != nil {
		t.Fatalf("delete bot label MAC: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "", ""); err != nil {
		t.Fatalf("blank contact name: %v", err)
	}
	if err := bridge.store.MarkUnreconciledContact(ctx, target.String()); err != nil {
		t.Fatalf("mark unreconciled: %v", err)
	}
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()

	// The queued snapshot SET event for the surviving user record arrives after
	// the REMOVE already blanked the local name; it must not clear the marker.
	bridge.handleContactEvent(&events.Contact{
		JID: target,
		Action: &waSyncAction.ContactAction{
			FullName:  proto.String("Alice"),
			FirstName: proto.String("Alice"),
		},
	})
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("snapshot SET event must not clear the marker while the final name is unresolved, got %v err=%v", unreconciled, err)
	}
	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after snapshot-then-remove replay: %v", err)
	}
	if resp.IsMyContact != nil {
		t.Fatalf("expected IsMyContact=nil while the surviving record keeps saved status unknown, got %v", *resp.IsMyContact)
	}

	// Once the surviving record is gone too, the marker reconciles to unsaved.
	if err := bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(patchInfo.Type), [][]byte{indexMACA}); err != nil {
		t.Fatalf("delete surviving MAC: %v", err)
	}
	resp, err = bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after surviving record deleted: %v", err)
	}
	if resp.IsMyContact == nil || *resp.IsMyContact {
		t.Fatalf("expected IsMyContact=false once no record survives, got %v", resp.IsMyContact)
	}
}

func TestContactEventClearsMarkerWhenFinalNamePresent(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, _, _ := seedTwoKeyContactLabel(t, ctx, bridge)

	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "Alice", "Alice"); err != nil {
		t.Fatalf("restore user name: %v", err)
	}
	if err := bridge.store.MarkUnreconciledContact(ctx, target.String()); err != nil {
		t.Fatalf("mark unreconciled: %v", err)
	}
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	bridge.handleContactEvent(&events.Contact{
		JID: target,
		Action: &waSyncAction.ContactAction{
			FullName:  proto.String("Alice"),
			FirstName: proto.String("Alice"),
		},
	})
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || unreconciled {
		t.Fatalf("contact event with a verified saved name must clear the marker, got %v err=%v", unreconciled, err)
	}
}

// onGetContactStore invokes a hook inside the contacts read so tests can
// interleave an invalidation into a lookup or event-handling window.
type onGetContactStore struct {
	store.ContactStore
	onGetContact func()
}

func (s *onGetContactStore) GetContact(ctx context.Context, user types.JID) (types.ContactInfo, error) {
	s.onGetContact()
	return s.ContactStore.GetContact(ctx, user)
}

// seedAbsenceEvidenceContact blanks the contact name, removes both mutation
// MACs and marks the contact unreconciled: exactly the state where a verified
// lookup would reconcile the marker to unsaved.
func seedAbsenceEvidenceContact(t *testing.T, ctx context.Context, bridge *WhatsmeowBridge) types.JID {
	t.Helper()
	target, indexMACA, indexMACB := seedTwoKeyContactLabel(t, ctx, bridge)
	patchInfo := buildContactRemovalPatch(target)
	if err := bridge.client.Store.AppState.DeleteAppStateMutationMACs(ctx, string(patchInfo.Type), [][]byte{indexMACA, indexMACB}); err != nil {
		t.Fatalf("delete mutation MACs: %v", err)
	}
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "", ""); err != nil {
		t.Fatalf("blank contact name: %v", err)
	}
	if err := bridge.store.MarkUnreconciledContact(ctx, target.String()); err != nil {
		t.Fatalf("mark unreconciled: %v", err)
	}
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	return target
}

func TestGetContactKeepsMarkerWhenInvalidationInterleavesLookup(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target := seedAbsenceEvidenceContact(t, ctx, bridge)

	// connGen stays 0 so invalidateContactSync cannot spawn a background
	// syncContacts goroutine; the invalidation only closes the gate and bumps
	// the epoch inside the lookup window.
	var invalidateOnce sync.Once
	bridge.client.Store.Contacts = &onGetContactStore{
		ContactStore: bridge.client.Store.Contacts,
		onGetContact: func() {
			invalidateOnce.Do(func() { bridge.invalidateContactSync() })
		},
	}

	resp, err := bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact during interleaved invalidation: %v", err)
	}
	if resp.IsMyContact != nil {
		t.Fatalf("expected IsMyContact=nil while invalidation interleaves the lookup, got %v", *resp.IsMyContact)
	}
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("marker must survive: MAC absence observed across an invalidation is not proof, got %v err=%v", unreconciled, err)
	}

	// Once the rebuild verifies and the gate reopens, the same absence evidence
	// reconciles the marker to unsaved on a clean lookup.
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	resp, err = bridge.GetContact(ctx, target.String())
	if err != nil {
		t.Fatalf("GetContact after gate reopens: %v", err)
	}
	if resp.IsMyContact == nil || *resp.IsMyContact {
		t.Fatalf("expected IsMyContact=false on a verified lookup with no surviving record, got %v", resp.IsMyContact)
	}
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || unreconciled {
		t.Fatalf("verified lookup must reconcile the marker, got %v err=%v", unreconciled, err)
	}
}

func TestContactEventKeepsMarkerWhenInvalidationInterleavesEvent(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target := seedAbsenceEvidenceContact(t, ctx, bridge)

	var invalidateOnce sync.Once
	bridge.client.Store.Contacts = &onGetContactStore{
		ContactStore: bridge.client.Store.Contacts,
		onGetContact: func() {
			invalidateOnce.Do(func() { bridge.invalidateContactSync() })
		},
	}

	bridge.handleContactEvent(&events.Contact{
		JID:    target,
		Action: &waSyncAction.ContactAction{},
	})
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("event-driven deletion must not trust MAC absence gathered across an invalidation, got %v err=%v", unreconciled, err)
	}

	// A later event outside any invalidation window reconciles the marker.
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	bridge.handleContactEvent(&events.Contact{
		JID:    target,
		Action: &waSyncAction.ContactAction{},
	})
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || unreconciled {
		t.Fatalf("event on a verified gate must reconcile the marker, got %v err=%v", unreconciled, err)
	}
}

func TestContactEventKeepsMarkerWhileGateClosed(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target := seedAbsenceEvidenceContact(t, ctx, bridge)

	// contactsSynced starts true in the seed; close the gate as a rebuild
	// would, then fire the removal replay event.
	bridge.mu.Lock()
	bridge.contactsSynced = false
	bridge.mu.Unlock()
	bridge.handleContactEvent(&events.Contact{
		JID:    target,
		Action: &waSyncAction.ContactAction{},
	})
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("event-driven deletion must stay fail-closed while the gate is closed, got %v err=%v", unreconciled, err)
	}
}

func TestDeleteContactLabelClosesOpenGateOnSurvivingRecord(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target, _, _ := seedTwoKeyContactLabel(t, ctx, bridge)
	bridge.fetchContactsFn = func(context.Context, bool) error { return nil }
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()

	internals := &captureSendInternals{bridge: bridge, clearTarget: target}
	if err := runDeleteContactLabelWithInternals(ctx, bridge, internals); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	if bridge.Health().ContactsSynced {
		t.Fatal("label removal with a surviving record must close the contact gate before the rebuild verifies")
	}
	if unreconciled, err := bridge.store.HasUnreconciledContact(ctx, target.String()); err != nil || !unreconciled {
		t.Fatalf("unreconciled marker must be set while the rebuild is unverified, got %v err=%v", unreconciled, err)
	}
}

func TestDeleteContactLabelFailsWhenNoKeyMatchesActiveMutation(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	keyIDB := bytes.Repeat([]byte{0x42}, 8)
	keyDataB := bytes.Repeat([]byte{0x22}, 32)
	if err := bridge.client.Store.AppStateKeys.PutAppStateSyncKey(ctx, keyIDB, store.AppStateSyncKey{
		Data:        keyDataB,
		Fingerprint: bytes.Repeat([]byte{0x02}, 32),
		Timestamp:   200,
	}); err != nil {
		t.Fatalf("put key B: %v", err)
	}
	target := types.NewJID("85261234567", types.DefaultUserServer)
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	internals := &captureSendInternals{}
	err := bridge.deleteContactLabelWithSender(ctx, "85261234567", "（可疑推銷）", func(
		sendCtx context.Context,
		p appstate.PatchInfo,
		op waServerSync.SyncdMutation_SyncdOperation,
		allowRetry bool,
		validate appStateMutationValidator,
	) error {
		return bridge.sendAppStateWithOperationAndInternals(sendCtx, p, op, allowRetry, validate, internals)
	})
	if !errors.Is(err, errActiveAppStateRecordNotFound) {
		t.Fatalf("DeleteContactLabel error = %v, want errActiveAppStateRecordNotFound", err)
	}
	if len(internals.sentPatches) != 0 {
		t.Fatalf("sent patches = %d, want 0 when no active record matches", len(internals.sentPatches))
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}
	if got := savedNameFromContactInfo(info); got != "（可疑推銷）" {
		t.Fatalf("contact name = %q, want preserved when removal fails", got)
	}
}

func TestDeleteContactLabelSkipsRetryWhenConflictSyncsUserRename(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)

	target := types.NewJID("85261234567", types.DefaultUserServer)
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	senderCalls := 0
	sendAfterConflictRename := func(
		sendCtx context.Context,
		_ appstate.PatchInfo,
		_ waServerSync.SyncdMutation_SyncdOperation,
		_ bool,
		validateAttempt appStateMutationValidator,
	) error {
		senderCalls++
		if senderCalls > 1 {
			t.Fatalf("removal retry ran after the contact was renamed")
		}
		if err := bridge.client.Store.Contacts.PutContactName(sendCtx, target, "Delivery driver", "Delivery driver"); err != nil {
			t.Fatalf("simulate conflict-synced user rename: %v", err)
		}
		return validateAttempt(sendCtx)
	}

	if err := bridge.deleteContactLabelWithSender(ctx, target.User, "（可疑推銷）", appStateOperationSender(sendAfterConflictRename)); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("read renamed contact: %v", err)
	}
	if info.FullName != "Delivery driver" || info.FirstName != "Delivery driver" {
		t.Fatalf("user rename must survive skipped removal, got %+v", info)
	}
}

func TestDeleteContactLabelClearsOnlyMatchingBotLabel(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	target := types.NewJID("85261234567", types.DefaultUserServer)
	if err := bridge.client.Store.Contacts.PutContactName(ctx, target, "（可疑推銷）", "（可疑推銷）"); err != nil {
		t.Fatalf("put bot label: %v", err)
	}

	senderCalls := 0
	sendSuccessfully := appStateOperationSender(func(
		sendCtx context.Context,
		_ appstate.PatchInfo,
		_ waServerSync.SyncdMutation_SyncdOperation,
		_ bool,
		validateAttempt appStateMutationValidator,
	) error {
		senderCalls++
		if validateAttempt == nil {
			t.Fatalf("delete contact sender did not receive retry validator")
		}
		if err := validateAttempt(sendCtx); err != nil {
			t.Fatalf("unchanged bot label should pass retry validation: %v", err)
		}
		return nil
	})
	if err := bridge.deleteContactLabelWithSender(ctx, target.User, "（可疑推銷）", sendSuccessfully); err != nil {
		t.Fatalf("deleteContactLabelWithSender: %v", err)
	}
	if senderCalls != 1 {
		t.Fatalf("sender calls = %d, want 1", senderCalls)
	}
	info, err := bridge.client.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		t.Fatalf("read cleared contact: %v", err)
	}
	if info.FullName != "" || info.FirstName != "" {
		t.Fatalf("matching bot label should be cleared locally, got %+v", info)
	}

	renamedTarget := types.NewJID("85261234568", types.DefaultUserServer)
	if err := bridge.client.Store.Contacts.PutContactName(ctx, renamedTarget, "Delivery driver", "Delivery driver"); err != nil {
		t.Fatalf("put user-renamed contact: %v", err)
	}
	if err := bridge.deleteContactLabelWithSender(ctx, renamedTarget.User, "（可疑推銷）", sendSuccessfully); err != nil {
		t.Fatalf("deleteContactLabelWithSender renamed contact: %v", err)
	}
	if senderCalls != 1 {
		t.Fatalf("sender ran for a contact that no longer has the bot label")
	}
	renamedInfo, err := bridge.client.Store.Contacts.GetContact(ctx, renamedTarget)
	if err != nil {
		t.Fatalf("read user-renamed contact: %v", err)
	}
	if renamedInfo.FullName != "Delivery driver" || renamedInfo.FirstName != "Delivery driver" {
		t.Fatalf("user-renamed contact must survive skipped removal, got %+v", renamedInfo)
	}
}

func TestExtractMessageContent(t *testing.T) {
	plain := extractMessageContent(&waE2E.Message{Conversation: proto.String("hello")})
	if plain.msgType != "chat" || plain.body != "hello" || plain.isEdit || plain.isPollVote {
		t.Fatalf("unexpected plain extract: %+v", plain)
	}

	ext := extractMessageContent(&waE2E.Message{
		EphemeralMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{
				ExtendedTextMessage: &waE2E.ExtendedTextMessage{
					Text: proto.String("check link"),
					ContextInfo: &waE2E.ContextInfo{
						StanzaID:        proto.String("quoted-1"),
						ForwardingScore: proto.Uint32(2),
					},
				},
			},
		},
	})
	if ext.msgType != "chat" || ext.body != "check link" || ext.quotedID != "quoted-1" || !ext.isForwarded {
		t.Fatalf("unexpected extended extract: %+v", ext)
	}

	edit := extractMessageContent(&waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:  &waCommon.MessageKey{ID: proto.String("orig-1")},
			EditedMessage: &waE2E.Message{
				Conversation: proto.String("edited text"),
			},
		},
	})
	if !edit.isEdit || edit.editedTargetID != "orig-1" || edit.body != "edited text" {
		t.Fatalf("unexpected edit extract: %+v", edit)
	}

	vote := extractMessageContent(&waE2E.Message{
		PollUpdateMessage: &waE2E.PollUpdateMessage{
			PollCreationMessageKey: &waCommon.MessageKey{ID: proto.String("poll-1")},
		},
	})
	if !vote.isPollVote {
		t.Fatalf("expected isPollVote=true, got %+v", vote)
	}
}

func TestHandlePollVotePublishesOriginMetadataAndSkipsIgnoredChats(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "poll-vote-origin.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	pollSecret := sha256.Sum256([]byte("poll-vote-secret"))
	makeVote := func(t *testing.T, chat, sender types.JID, isGroup bool, pollID string) *events.Message {
		t.Helper()
		if err := bridge.store.SavePollOptions(ctx, pollID, canonicalJID(chat), []string{"Yes", "No"}); err != nil {
			t.Fatalf("SavePollOptions(%s): %v", pollID, err)
		}
		if err := bridge.client.Store.MsgSecrets.PutMessageSecret(ctx, chat, sender, types.MessageID(pollID), pollSecret[:]); err != nil {
			t.Fatalf("PutMessageSecret(%s): %v", pollID, err)
		}
		pollInfo := &types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsGroup: isGroup},
			ID:            types.MessageID(pollID),
		}
		pollUpdate, err := bridge.client.EncryptPollVote(ctx, pollInfo, &waE2E.PollVoteMessage{
			SelectedOptions: whatsmeow.HashPollOptions([]string{"Yes"}),
		})
		if err != nil {
			t.Fatalf("EncryptPollVote(%s): %v", pollID, err)
		}
		return &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsGroup: isGroup},
				ID:            types.MessageID("vote-" + pollID),
				Timestamp:     time.Now(),
			},
			Message: &waE2E.Message{PollUpdateMessage: pollUpdate},
		}
	}

	ch, cancel := bridge.Events().Subscribe(16)
	defer cancel()

	bridge.handleIncomingMessage(makeVote(t, selfJID, selfJID, false, "self-poll"))
	select {
	case evt := <-ch:
		data, ok := evt.Data.(map[string]any)
		if evt.Type != "vote_update" || !ok {
			t.Fatalf("expected vote_update event, got %+v", evt)
		}
		if data["parentMessageId"] != "self-poll" || data["isForwarded"] != false ||
			data["chatId"] != "85299990000@c.us" || data["voter"] != "85299990000@c.us" {
			t.Fatalf("unexpected vote_update origin metadata: %+v", data)
		}
		selected, ok := data["selectedOptions"].([]string)
		if !ok || len(selected) != 1 || selected[0] != "Yes" {
			t.Fatalf("selectedOptions = %#v, want [Yes]", data["selectedOptions"])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for self-chat vote_update")
	}

	forwardedVote := makeVote(t, selfJID, selfJID, false, "forwarded-poll")
	forwardedVote.Message = &waE2E.Message{
		BotForwardedMessage: &waE2E.FutureProofMessage{Message: forwardedVote.Message},
	}
	bridge.handleIncomingMessage(forwardedVote)
	select {
	case evt := <-ch:
		data, ok := evt.Data.(map[string]any)
		if evt.Type != "vote_update" || !ok || data["parentMessageId"] != "forwarded-poll" || data["isForwarded"] != true {
			t.Fatalf("expected forwarded vote_update with isForwarded=true, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for forwarded vote_update")
	}

	groupJID := types.NewJID("1203630001", types.GroupServer)
	bridge.handleIncomingMessage(makeVote(t, groupJID, selfJID, true, "group-poll"))
	bridge.handleIncomingMessage(makeVote(t, types.StatusBroadcastJID, selfJID, false, "broadcast-poll"))
	select {
	case evt := <-ch:
		t.Fatalf("ignored group/broadcast poll vote must not be published, got %+v", evt)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestExtractMessageContentReviewableKinds(t *testing.T) {
	forwarded := &waE2E.ContextInfo{StanzaID: proto.String("quoted-9"), IsForwarded: proto.Bool(true)}
	cases := []struct {
		name     string
		msg      *waE2E.Message
		wantType string
		wantBody string
		wantMeta bool
	}{
		{
			name: "contact card",
			msg: &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
				DisplayName: proto.String("HSBC 客服"),
				Vcard:       proto.String("BEGIN:VCARD\r\nVERSION:3.0\r\nN:;HSBC 客服;;;\r\nFN:HSBC 客服\r\nTEL;type=CELL;waid=85291234567:+852 9123 4567\r\nURL:https://hsbc-hk.example/verify\r\nEND:VCARD"),
				ContextInfo: forwarded,
			}},
			wantType: "vcard",
			wantBody: "HSBC 客服\n+852 9123 4567\nhttps://hsbc-hk.example/verify",
			wantMeta: true,
		},
		{
			name: "contact card keeps URI values whole",
			msg: &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
				DisplayName: proto.String("報案中心"),
				Vcard:       proto.String("BEGIN:VCARD\nFN:報案中心\nURL:https://example.org/report;hutong.biz\nADR:;;旺角彌敦道 1 號;九龍;;;香港\nEND:VCARD"),
			}},
			wantType: "vcard",
			wantBody: "報案中心\nhttps://example.org/report;hutong.biz\n旺角彌敦道 1 號 九龍 香港",
		},
		{
			name: "contact card array",
			msg: &waE2E.Message{ContactsArrayMessage: &waE2E.ContactsArrayMessage{
				DisplayName: proto.String("2 個聯絡人"),
				Contacts: []*waE2E.ContactMessage{
					{DisplayName: proto.String("王經理"), Vcard: proto.String("BEGIN:VCARD\nFN:王經理\nTEL:+852 6000 0001\nEND:VCARD")},
					{DisplayName: proto.String("李主任"), Vcard: proto.String("BEGIN:VCARD\nFN:李主任\nEMAIL:li@claim.example\nEND:VCARD")},
				},
			}},
			wantType: "multi_vcard",
			wantBody: "2 個聯絡人\n王經理\n+852 6000 0001\n李主任\nli@claim.example",
		},
		{
			name: "location",
			msg: &waE2E.Message{LocationMessage: &waE2E.LocationMessage{
				DegreesLatitude: proto.Float64(22.3),
				Name:            proto.String("交收地點"),
				Address:         proto.String("旺角彌敦道 1 號"),
				URL:             proto.String("https://evil.example/pay"),
				ContextInfo:     forwarded,
			}},
			wantType: "location",
			wantBody: "交收地點\n旺角彌敦道 1 號\nhttps://evil.example/pay",
			wantMeta: true,
		},
		{
			name:     "location pin without text",
			msg:      &waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(22.3)}},
			wantType: "location",
			wantBody: "",
		},
		{
			name: "live location",
			msg: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
				Caption: proto.String("跟住我嚟 https://evil.example/track"),
			}},
			wantType: "location",
			wantBody: "跟住我嚟 https://evil.example/track",
		},
		{
			name: "buttons",
			msg: &waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{
				Header:      &waE2E.ButtonsMessage_Text{Text: "退稅通知"},
				ContentText: proto.String("你有一筆退稅未領取 https://evil.example/tax"),
				FooterText:  proto.String("稅務局"),
				Buttons: []*waE2E.ButtonsMessage_Button{
					{ButtonID: proto.String("btn-1"), ButtonText: &waE2E.ButtonsMessage_Button_ButtonText{DisplayText: proto.String("立即領取")}},
				},
				ContextInfo: forwarded,
			}},
			wantType: "buttons",
			wantBody: "退稅通知\n你有一筆退稅未領取 https://evil.example/tax\n稅務局\n立即領取",
			wantMeta: true,
		},
		{
			name: "list",
			msg: &waE2E.Message{ListMessage: &waE2E.ListMessage{
				Title:       proto.String("投資計劃"),
				Description: proto.String("每日回報 5%"),
				ButtonText:  proto.String("揀計劃"),
				Sections: []*waE2E.ListMessage_Section{{
					Title: proto.String("VIP"),
					Rows: []*waE2E.ListMessage_Row{
						{RowID: proto.String("row-1"), Title: proto.String("黃金"), Description: proto.String("https://evil.example/gold")},
					},
				}},
				FooterText: proto.String("名額有限"),
			}},
			wantType: "list",
			wantBody: "投資計劃\n每日回報 5%\n揀計劃\nVIP\n黃金\nhttps://evil.example/gold\n名額有限",
		},
		{
			name: "product list",
			msg: &waE2E.Message{ListMessage: &waE2E.ListMessage{
				Title: proto.String("精選"),
				ProductListInfo: &waE2E.ListMessage_ProductListInfo{
					ProductSections: []*waE2E.ListMessage_ProductSection{{Title: proto.String("限時優惠 https://evil.example/shop")}},
				},
			}},
			wantType: "list",
			wantBody: "精選\n限時優惠 https://evil.example/shop",
		},
		{
			name: "template",
			msg: &waE2E.Message{TemplateMessage: &waE2E.TemplateMessage{
				HydratedTemplate: &waE2E.TemplateMessage_HydratedFourRowTemplate{
					Title:               &waE2E.TemplateMessage_HydratedFourRowTemplate_HydratedTitleText{HydratedTitleText: "包裹派送失敗"},
					HydratedContentText: proto.String("請更新地址"),
					HydratedFooterText:  proto.String("HK Post"),
					HydratedButtons: []*waE2E.HydratedTemplateButton{
						{HydratedButton: &waE2E.HydratedTemplateButton_UrlButton{UrlButton: &waE2E.HydratedTemplateButton_HydratedURLButton{
							DisplayText: proto.String("更新"), URL: proto.String("https://evil.example/post"),
						}}},
						{HydratedButton: &waE2E.HydratedTemplateButton_CallButton{CallButton: &waE2E.HydratedTemplateButton_HydratedCallButton{
							DisplayText: proto.String("致電"), PhoneNumber: proto.String("+852 3000 0000"),
						}}},
					},
				},
			}},
			wantType: "template",
			wantBody: "包裹派送失敗\n請更新地址\nHK Post\n更新\nhttps://evil.example/post\n致電\n+852 3000 0000",
		},
		{
			name: "interactive native flow",
			msg: &waE2E.Message{InteractiveMessage: &waE2E.InteractiveMessage{
				Header: &waE2E.InteractiveMessage_Header{Title: proto.String("帳戶凍結")},
				Body:   &waE2E.InteractiveMessage_Body{Text: proto.String("請即驗證身份")},
				Footer: &waE2E.InteractiveMessage_Footer{Text: proto.String("客戶服務部")},
				InteractiveMessage: &waE2E.InteractiveMessage_NativeFlowMessage_{NativeFlowMessage: &waE2E.InteractiveMessage_NativeFlowMessage{
					Buttons: []*waE2E.InteractiveMessage_NativeFlowMessage_NativeFlowButton{
						{Name: proto.String("cta_url"), ButtonParamsJSON: proto.String(`{"display_text":"驗證","url":"https://evil.example/kyc","merchant_url":"https://evil.example"}`)},
						{Name: proto.String("quick_reply"), ButtonParamsJSON: proto.String(`{"display_text":"稍後","id":"later-1"}`)},
					},
				}},
				ContextInfo: forwarded,
			}},
			wantType: "interactive",
			wantBody: "帳戶凍結\n請即驗證身份\n客戶服務部\n驗證\nhttps://evil.example/kyc\nhttps://evil.example\n稍後",
			wantMeta: true,
		},
		{
			name: "poll creation",
			msg: &waE2E.Message{PollCreationMessageV3: &waE2E.PollCreationMessage{
				Name: proto.String("領取獎金方式 https://evil.example/prize"),
				Options: []*waE2E.PollCreationMessage_Option{
					{OptionName: proto.String("轉數快")},
					{OptionName: proto.String("現金")},
				},
			}},
			wantType: "poll_creation",
			wantBody: "領取獎金方式 https://evil.example/prize\n轉數快\n現金",
		},
		{
			name: "wrapped poll creation",
			msg: &waE2E.Message{PollCreationMessageV4: &waE2E.FutureProofMessage{Message: &waE2E.Message{
				PollCreationMessage: &waE2E.PollCreationMessage{
					Name:    proto.String("揀獎品 https://evil.example/prize"),
					Options: []*waE2E.PollCreationMessage_Option{{OptionName: proto.String("iPhone")}},
				},
			}}},
			wantType: "poll_creation",
			wantBody: "揀獎品 https://evil.example/prize\niPhone",
		},
		{
			name: "event",
			msg: &waE2E.Message{EventMessage: &waE2E.EventMessage{
				Name:        proto.String("免費講座"),
				Description: proto.String("保證回報"),
				JoinLink:    proto.String("https://evil.example/join"),
			}},
			wantType: "event",
			wantBody: "免費講座\n保證回報\nhttps://evil.example/join",
		},
		{
			name: "group invite",
			msg: &waE2E.Message{GroupInviteMessage: &waE2E.GroupInviteMessage{
				GroupName: proto.String("股票貼士群"),
				Caption:   proto.String("老師帶你賺錢"),
			}},
			wantType: "groups_v4_invite",
			wantBody: "股票貼士群\n老師帶你賺錢",
		},
		{
			name: "product",
			msg: &waE2E.Message{ProductMessage: &waE2E.ProductMessage{
				Product: &waE2E.ProductMessage_ProductSnapshot{
					Title:       proto.String("iPhone 半價"),
					Description: proto.String("先付訂金"),
					URL:         proto.String("https://evil.example/shop"),
				},
				Body: proto.String("今日限定"),
			}},
			wantType: "product",
			wantBody: "iPhone 半價\n先付訂金\nhttps://evil.example/shop\n今日限定",
		},
		{
			name: "button reply",
			msg: &waE2E.Message{ButtonsResponseMessage: &waE2E.ButtonsResponseMessage{
				Response: &waE2E.ButtonsResponseMessage_SelectedDisplayText{SelectedDisplayText: "立即領取"},
			}},
			wantType: "buttons_response",
			wantBody: "立即領取",
		},
		{
			name: "list reply",
			msg: &waE2E.Message{ListResponseMessage: &waE2E.ListResponseMessage{
				Title:       proto.String("黃金"),
				Description: proto.String("https://evil.example/gold"),
			}},
			wantType: "list_response",
			wantBody: "黃金\nhttps://evil.example/gold",
		},
		{
			name: "template reply",
			msg: &waE2E.Message{TemplateButtonReplyMessage: &waE2E.TemplateButtonReplyMessage{
				SelectedDisplayText: proto.String("更新"),
			}},
			wantType: "template_button_reply",
			wantBody: "更新",
		},
		{
			name: "interactive reply",
			msg: &waE2E.Message{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage{
				Body: &waE2E.InteractiveResponseMessage_Body{Text: proto.String("已驗證")},
			}},
			wantType: "interactive_response",
			wantBody: "已驗證",
		},
		{
			name: "edited buttons message",
			msg: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
				Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
				Key:  &waCommon.MessageKey{ID: proto.String("orig-2")},
				EditedMessage: &waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{
					ContentText: proto.String("新連結 https://evil.example/new"),
				}},
			}},
			wantType: "buttons",
			wantBody: "新連結 https://evil.example/new",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := extractMessageContent(tc.msg)
			if got.msgType != tc.wantType || got.body != tc.wantBody {
				t.Fatalf("extractMessageContent = (%q, %q), want (%q, %q)", got.msgType, got.body, tc.wantType, tc.wantBody)
			}
			if tc.wantMeta && (got.quotedID != "quoted-9" || !got.isForwarded) {
				t.Fatalf("context meta lost: quotedID=%q isForwarded=%v", got.quotedID, got.isForwarded)
			}
		})
	}
}

func TestExtractMessageContentUnwrapsEveryWrapper(t *testing.T) {
	caption := "Pay now https://evil.example/x"
	image := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(caption)}}
	document := &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Caption: proto.String(caption)}}
	sticker := &waE2E.Message{StickerMessage: &waE2E.StickerMessage{}}
	futureProof := func(inner *waE2E.Message) *waE2E.FutureProofMessage {
		return &waE2E.FutureProofMessage{Message: inner}
	}
	cases := []struct {
		name     string
		msg      *waE2E.Message
		wantType string
		wantBody string
	}{
		{"device sent", &waE2E.Message{DeviceSentMessage: &waE2E.DeviceSentMessage{Message: image}}, "image", caption},
		{"bot invoke", &waE2E.Message{BotInvokeMessage: futureProof(image)}, "image", caption},
		{"ephemeral", &waE2E.Message{EphemeralMessage: futureProof(image)}, "image", caption},
		{"view once", &waE2E.Message{ViewOnceMessage: futureProof(image)}, "image", caption},
		{"view once v2", &waE2E.Message{ViewOnceMessageV2: futureProof(image)}, "image", caption},
		{"view once v2 extension", &waE2E.Message{ViewOnceMessageV2Extension: futureProof(image)}, "image", caption},
		{"lottie sticker", &waE2E.Message{LottieStickerMessage: futureProof(sticker)}, "sticker", ""},
		{"document with caption", &waE2E.Message{DocumentWithCaptionMessage: futureProof(document)}, "document", caption},
		{"edited", &waE2E.Message{EditedMessage: futureProof(image)}, "image", caption},
		{"ephemeral document with caption", &waE2E.Message{EphemeralMessage: futureProof(&waE2E.Message{DocumentWithCaptionMessage: futureProof(document)})}, "document", caption},
		{"edited ephemeral document with caption", &waE2E.Message{EditedMessage: futureProof(&waE2E.Message{EphemeralMessage: futureProof(&waE2E.Message{DocumentWithCaptionMessage: futureProof(document)})})}, "document", caption},
	}
	for _, tc := range cases {
		t.Run(tc.name+"/top level", func(t *testing.T) {
			got := extractMessageContent(tc.msg)
			if got.msgType != tc.wantType || got.body != tc.wantBody || got.isEdit {
				t.Fatalf("extractMessageContent = (%q, %q, isEdit=%v), want (%q, %q, isEdit=false)", got.msgType, got.body, got.isEdit, tc.wantType, tc.wantBody)
			}
		})
		t.Run(tc.name+"/inside edit", func(t *testing.T) {
			got := extractMessageContent(&waE2E.Message{EditedMessage: futureProof(&waE2E.Message{
				ProtocolMessage: &waE2E.ProtocolMessage{
					Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
					Key:           &waCommon.MessageKey{ID: proto.String("orig-wrapped")},
					EditedMessage: tc.msg,
				},
			})})
			if !got.isEdit || got.editedTargetID != "orig-wrapped" || got.msgType != tc.wantType || got.body != tc.wantBody {
				t.Fatalf("extractMessageContent = (%q, %q, isEdit=%v, target=%q), want (%q, %q, isEdit=true, target=orig-wrapped)", got.msgType, got.body, got.isEdit, got.editedTargetID, tc.wantType, tc.wantBody)
			}
		})
	}
}

func TestExtractMessageContentNewerEnvelopesAndMedia(t *testing.T) {
	caption := "Pay now https://evil.example/x"
	futureProof := func(inner *waE2E.Message) *waE2E.FutureProofMessage {
		return &waE2E.FutureProofMessage{Message: inner}
	}
	image := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(caption)}}
	text := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(caption)}}
	cases := []struct {
		name     string
		msg      *waE2E.Message
		wantType string
	}{
		{"album photo", &waE2E.Message{AssociatedChildMessage: futureProof(image)}, "image"},
		{"spoiler", &waE2E.Message{SpoilerMessage: futureProof(text)}, "chat"},
		{"question", &waE2E.Message{QuestionMessage: futureProof(text)}, "chat"},
		{"bot forwarded", &waE2E.Message{BotForwardedMessage: futureProof(text)}, "chat"},
		{"limit sharing", &waE2E.Message{LimitSharingMessage: futureProof(text)}, "chat"},
		{"status mention", &waE2E.Message{StatusMentionMessage: futureProof(image)}, "image"},
		{"instant image", &waE2E.Message{InstantImageMessage: &waE2E.ImageMessage{Caption: proto.String(caption)}}, "image"},
		{"instant video", &waE2E.Message{InstantVideoMessage: &waE2E.VideoMessage{Caption: proto.String(caption)}}, "video"},
		{"video note", &waE2E.Message{PtvMessage: &waE2E.VideoMessage{Caption: proto.String(caption)}}, "video"},
		{"ephemeral album photo", &waE2E.Message{EphemeralMessage: futureProof(&waE2E.Message{AssociatedChildMessage: futureProof(image)})}, "image"},
		{"payment request note", &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{NoteMessage: text}}, "chat"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := extractMessageContent(tc.msg)
			if got.msgType != tc.wantType || got.body != caption {
				t.Fatalf("extractMessageContent = (%q, %q), want (%q, %q)", got.msgType, got.body, tc.wantType, caption)
			}
		})
	}
}

// Every FutureProofMessage field of waE2E.Message is an envelope, so a field added
// by a whatsmeow update is covered here without editing the test.
func TestExtractMessageContentUnwrapsEveryFutureProofField(t *testing.T) {
	caption := "Pay now https://evil.example/x"
	image := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(caption)}}
	envelopeName := (&waE2E.FutureProofMessage{}).ProtoReflect().Descriptor().FullName()
	fields := (&waE2E.Message{}).ProtoReflect().Descriptor().Fields()
	tested := 0
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if fd.Message() == nil || fd.Message().FullName() != envelopeName {
			continue
		}
		tested++
		t.Run(string(fd.Name()), func(t *testing.T) {
			msg := &waE2E.Message{}
			envelope := &waE2E.FutureProofMessage{Message: image}
			msg.ProtoReflect().Set(fd, protoreflect.ValueOfMessage(envelope.ProtoReflect()))
			got := extractMessageContent(msg)
			if got.msgType != "image" || got.body != caption {
				t.Fatalf("extractMessageContent = (%q, %q), want (image, %q)", got.msgType, got.body, caption)
			}
			if !proto.Equal(got.content, image) && !proto.Equal(got.content.GetViewOnceMessageV2().GetMessage(), image) {
				t.Fatalf("cached content still wrapped: %v", got.content)
			}
		})
	}
	if tested < 30 {
		t.Fatalf("found %d FutureProofMessage fields, want at least 30", tested)
	}
}

// Media is recognised by its message type, so every field that holds an image,
// video or document (instant media, video notes, …) gets its caption reviewed.
func TestExtractMessageContentReadsEveryMediaField(t *testing.T) {
	caption := "Pay now https://evil.example/x"
	media := map[protoreflect.FullName]struct {
		msgType string
		content proto.Message
	}{
		(&waE2E.ImageMessage{}).ProtoReflect().Descriptor().FullName():    {"image", &waE2E.ImageMessage{Caption: proto.String(caption)}},
		(&waE2E.VideoMessage{}).ProtoReflect().Descriptor().FullName():    {"video", &waE2E.VideoMessage{Caption: proto.String(caption)}},
		(&waE2E.DocumentMessage{}).ProtoReflect().Descriptor().FullName(): {"document", &waE2E.DocumentMessage{Caption: proto.String(caption)}},
	}
	fields := (&waE2E.Message{}).ProtoReflect().Descriptor().Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if fd.Message() == nil {
			continue
		}
		want, ok := media[fd.Message().FullName()]
		if !ok {
			continue
		}
		t.Run(string(fd.Name()), func(t *testing.T) {
			msg := &waE2E.Message{}
			msg.ProtoReflect().Set(fd, protoreflect.ValueOfMessage(want.content.ProtoReflect()))
			got := extractMessageContent(msg)
			if got.msgType != want.msgType || got.body != caption {
				t.Fatalf("extractMessageContent = (%q, %q), want (%q, %q)", got.msgType, got.body, want.msgType, caption)
			}
		})
	}
}

func TestWrappedCaptionEditPublishesNewCaption(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	ch, cancel := bridge.Events().Subscribe(4)
	defer cancel()

	chatJID := types.NewJID("85261114444", types.DefaultUserServer)
	info := func(id types.MessageID) types.MessageInfo {
		return types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID},
			ID:            id,
			Timestamp:     time.Now(),
		}
	}
	document := func(caption string) *waE2E.Message {
		return &waE2E.Message{DocumentWithCaptionMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{
			DocumentMessage: &waE2E.DocumentMessage{Caption: proto.String(caption)},
		}}}
	}
	read := func(wantType string) map[string]any {
		t.Helper()
		select {
		case evt := <-ch:
			data, ok := evt.Data.(map[string]any)
			if evt.Type != wantType || !ok {
				t.Fatalf("expected %s event, got %+v", wantType, evt)
			}
			return data
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for %s event", wantType)
			return nil
		}
	}

	bridge.handleIncomingMessage(&events.Message{Info: info("doc-1"), Message: document("Invoice attached")})
	read("message")

	bridge.handleIncomingMessage(&events.Message{
		Info: info("edit-doc-1"),
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("doc-1")},
			EditedMessage: document("Invoice attached, pay now https://evil.example/x"),
		}},
	})
	edit := read("message_edit")
	if edit["editId"] != "edit-doc-1" {
		t.Fatalf("published edit ID = %v, want the edit's own envelope ID", edit["editId"])
	}
	if edit["id"] != "doc-1" || edit["type"] != "document" || edit["body"] != "Invoice attached, pay now https://evil.example/x" || edit["prevBody"] != "Invoice attached" {
		t.Fatalf("published edit = id %v type %v body %q prevBody %v", edit["id"], edit["type"], edit["body"], edit["prevBody"])
	}
	stored, found, err := bridge.store.GetMessage(ctx, "doc-1")
	if err != nil || !found || stored.MsgType != "document" || stored.Body != "Invoice attached, pay now https://evil.example/x" {
		t.Fatalf("stored edited message = (%+v, %v, %v)", stored, found, err)
	}
}

func TestEditKeepsOriginalMessageTimeForLastChatMessage(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	chatJID := types.NewJID("85261115555", types.DefaultUserServer)
	sentA := time.Unix(1700000000, 0)
	sentB := sentA.Add(time.Minute)
	editedA := sentB.Add(time.Minute)
	info := func(id types.MessageID, ts time.Time) types.MessageInfo {
		return types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID},
			ID:            id,
			Timestamp:     ts,
		}
	}

	bridge.handleIncomingMessage(&events.Message{Info: info("msg-a", sentA), Message: &waE2E.Message{Conversation: proto.String("A")}})
	bridge.handleIncomingMessage(&events.Message{Info: info("msg-b", sentB), Message: &waE2E.Message{Conversation: proto.String("B")}})
	bridge.handleIncomingMessage(&events.Message{
		Info: info("edit-a", editedA),
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("msg-a")},
			EditedMessage: &waE2E.Message{Conversation: proto.String("A edited")},
		}},
	})

	last, found, err := bridge.store.GetLastChatMessage(ctx, canonicalJID(chatJID))
	if err != nil || !found || last.ID != "msg-b" || !last.Timestamp.Equal(sentB) {
		t.Fatalf("GetLastChatMessage after editing an older message = (%s at %d, %v, %v), want msg-b at %d", last.ID, last.Timestamp.Unix(), found, err, sentB.Unix())
	}
	edited, found, err := bridge.store.GetMessage(ctx, "msg-a")
	if err != nil || !found || edited.Body != "A edited" || !edited.Timestamp.Equal(sentA) {
		t.Fatalf("edited message = (%q at %d, %v, %v), want %q at original time %d", edited.Body, edited.Timestamp.Unix(), found, err, "A edited", sentA.Unix())
	}
}

func TestRedeliveredOriginalDoesNotUndoEdit(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	chatJID := types.NewJID("85261115556", types.DefaultUserServer)
	sent := time.Unix(1700000000, 0)
	info := func(id types.MessageID, ts time.Time) types.MessageInfo {
		return types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID},
			ID:            id,
			Timestamp:     ts,
		}
	}
	ch, cancel := bridge.Events().Subscribe(8)
	defer cancel()
	original := &events.Message{Info: info("msg-a", sent), Message: &waE2E.Message{Conversation: proto.String("A")}}
	bridge.handleIncomingMessage(original)
	bridge.handleIncomingMessage(&events.Message{
		Info: info("edit-a", sent.Add(time.Minute)),
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("msg-a")},
			EditedMessage: &waE2E.Message{Conversation: proto.String("A edited")},
		}},
	})

	bridge.handleIncomingMessage(original)

	stored, found, err := bridge.store.GetMessage(ctx, "msg-a")
	if err != nil || !found || stored.Body != "A edited" || !stored.Timestamp.Equal(sent) {
		t.Fatalf("after redelivered original = (%q at %d, %v, %v), want %q at %d", stored.Body, stored.Timestamp.Unix(), found, err, "A edited", sent.Unix())
	}
	var published []string
	for done := false; !done; {
		select {
		case evt := <-ch:
			published = append(published, evt.Type)
		case <-time.After(100 * time.Millisecond):
			done = true
		}
	}
	if strings.Join(published, ",") != "message,message_edit" {
		t.Fatalf("published %v, want the original and its edit only", published)
	}
}

func TestStructuredMessagePublishesReviewableBody(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	ch, cancel := bridge.Events().Subscribe(4)
	defer cancel()

	sender := types.NewJID("85261114444", types.DefaultUserServer)
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: sender, Sender: sender},
			ID:            "buttons-1",
			Timestamp:     time.Now(),
		},
		Message: &waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{
			ContentText: proto.String("你有一筆退稅未領取 https://evil.example/tax"),
			Buttons: []*waE2E.ButtonsMessage_Button{
				{ButtonText: &waE2E.ButtonsMessage_Button_ButtonText{DisplayText: proto.String("立即領取")}},
			},
		}},
	})

	select {
	case evt := <-ch:
		data, ok := evt.Data.(map[string]any)
		if evt.Type != "message" || !ok {
			t.Fatalf("expected message event, got %+v", evt)
		}
		if data["type"] != "buttons" || data["body"] != "你有一筆退稅未領取 https://evil.example/tax\n立即領取" {
			t.Fatalf("published type/body = (%v, %q)", data["type"], data["body"])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for message event")
	}
	stored, found, err := bridge.store.GetMessage(ctx, "buttons-1")
	if err != nil || !found || stored.Body != "你有一筆退稅未領取 https://evil.example/tax\n立即領取" {
		t.Fatalf("stored message = (%+v, %v, %v)", stored, found, err)
	}
}

func TestGroupAndChannelTrafficDoesNotEvictDMMessages(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()
	bridge.store, err = newBridgeStoreWithLimits(ctx, bridge.db, 5, 5, 1)
	if err != nil {
		t.Fatalf("newBridgeStoreWithLimits: %v", err)
	}

	dm := types.NewJID("85261115555", types.DefaultUserServer)
	group := types.NewJID("1203630001", types.GroupServer)
	channel := types.NewJID("1203630002", types.NewsletterServer)
	member := types.NewJID("85261116666", types.DefaultUserServer)
	base := time.Now()
	text := func(body string) *waE2E.Message { return &waE2E.Message{Conversation: proto.String(body)} }

	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: dm, Sender: dm},
			ID:            "dm-1",
			Timestamp:     base,
		},
		Message: text("你好，我係銀行職員"),
	})
	for i := 1; i <= 10; i++ {
		ts := base.Add(time.Duration(i) * time.Second)
		bridge.handleIncomingMessage(&events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: group, Sender: member, IsGroup: true},
				ID:            types.MessageID(fmt.Sprintf("group-%d", i)),
				Timestamp:     ts,
			},
			Message: text(fmt.Sprintf("group chatter %d", i)),
		})
		bridge.handleIncomingMessage(&events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: channel, Sender: channel},
				ID:            types.MessageID(fmt.Sprintf("channel-%d", i)),
				Timestamp:     ts,
			},
			Message: text(fmt.Sprintf("channel post %d", i)),
		})
	}
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: group, Sender: member, IsGroup: true},
			ID:            "group-edit-1",
			Timestamp:     base.Add(time.Minute),
		},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("group-1")},
			EditedMessage: text("group chatter 1 (edited)"),
		}},
	})

	if stored, found, err := bridge.store.GetMessage(ctx, "dm-1"); err != nil || !found || stored.Body != "你好，我係銀行職員" {
		t.Fatalf("DM message evicted by group/channel traffic: (%+v, %v, %v)", stored, found, err)
	}
	if last, found, err := bridge.store.GetLastChatMessage(ctx, canonicalJID(dm)); err != nil || !found || last.ID != "dm-1" {
		t.Fatalf("DM chat lost its last message for archive ranges: (%+v, %v, %v)", last, found, err)
	}
	if got := orderedMessageIDs(t, bridge.db); len(got) != 1 || got[0] != "dm-1" {
		t.Fatalf("bridge_messages must hold only DM rows, got %v", got)
	}
}

func TestStatusBroadcastTrafficIgnoredBeforeStorageAndEvents(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "broadcast.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	ch, cancel := bridge.Events().Subscribe(16)
	defer cancel()

	statusChat := types.StatusBroadcastJID
	sender := types.NewJID("85261117777", types.DefaultUserServer)
	dm := types.NewJID("85261115555", types.DefaultUserServer)
	base := time.Now()
	text := func(body string) *waE2E.Message { return &waE2E.Message{Conversation: proto.String(body)} }

	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: statusChat, Sender: sender},
			ID:            "status-1",
			Timestamp:     base,
		},
		Message: text("my status update"),
	})
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: statusChat, Sender: sender},
			ID:            "status-edit-1",
			Timestamp:     base.Add(time.Second),
		},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("status-1")},
			EditedMessage: text("my status update (edited)"),
		}},
	})
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: statusChat, Sender: sender},
			ID:            "status-revoke-1",
			Timestamp:     base.Add(2 * time.Second),
		},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_REVOKE.Enum(),
			Key:  &waCommon.MessageKey{ID: proto.String("status-1"), FromMe: proto.Bool(false)},
		}},
	})
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: dm, Sender: dm},
			ID:            "dm-1",
			Timestamp:     base.Add(3 * time.Second),
		},
		Message: text("hello"),
	})

	select {
	case evt := <-ch:
		data, ok := evt.Data.(map[string]any)
		if evt.Type != "message" || !ok {
			t.Fatalf("expected only the DM message event, got %+v", evt)
		}
		if data["id"] != "dm-1" || data["chatId"] != canonicalJID(dm) {
			t.Fatalf("unexpected event data: %+v", data)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for DM message event")
	}
	select {
	case evt, ok := <-ch:
		if ok {
			t.Fatalf("status@broadcast traffic must not be published, got %+v", evt)
		}
	default:
	}

	if got := orderedMessageIDs(t, bridge.db); len(got) != 1 || got[0] != "dm-1" {
		t.Fatalf("bridge_messages must hold only the DM row, got %v", got)
	}
	if _, found, err := bridge.store.GetMessage(ctx, "status-1"); err != nil || found {
		t.Fatalf("status@broadcast message must not be stored, got found=%v err=%v", found, err)
	}

	var journalEvents int
	if err := bridge.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM bridge_event_journal WHERE type IN ('message', 'message_edit', 'message_revoke')`,
	).Scan(&journalEvents); err != nil {
		t.Fatalf("count message journal events: %v", err)
	}
	if journalEvents != 1 {
		t.Fatalf("bridge_event_journal must contain only the DM message event, got %d", journalEvents)
	}
	var journalData string
	if err := bridge.db.QueryRowContext(ctx,
		`SELECT data_json FROM bridge_event_journal WHERE type = 'message'`,
	).Scan(&journalData); err != nil {
		t.Fatalf("read DM journal event: %v", err)
	}
	if !strings.Contains(journalData, "dm-1") || strings.Contains(journalData, "status") {
		t.Fatalf("unexpected DM journal payload: %s", journalData)
	}
}

func TestEditEventDistinguishesUncachedPreviousBody(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	ch, cancel := bridge.Events().Subscribe(4)
	defer cancel()

	chatJID := types.NewJID("85261113333", types.DefaultUserServer)
	targetID := "uncached-caption-edit"
	newEdit := func() *events.Message {
		return &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID},
				ID:            "edit-protocol-1",
				Timestamp:     time.Now(),
			},
			Message: &waE2E.Message{
				ProtocolMessage: &waE2E.ProtocolMessage{
					Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
					Key:  &waCommon.MessageKey{ID: proto.String(targetID)},
					EditedMessage: &waE2E.Message{
						ImageMessage: &waE2E.ImageMessage{Caption: proto.String("")},
					},
				},
			},
		}
	}
	readEdit := func() map[string]any {
		t.Helper()
		select {
		case evt := <-ch:
			if evt.Type != "message_edit" {
				t.Fatalf("expected message_edit event, got %+v", evt)
			}
			data, ok := evt.Data.(map[string]any)
			if !ok {
				t.Fatalf("message_edit data has unexpected type %T", evt.Data)
			}
			return data
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for message_edit event")
			return nil
		}
	}

	bridge.handleIncomingMessage(newEdit())
	first := readEdit()
	prev, ok := first["prevBody"]
	if !ok || prev != nil {
		t.Fatalf("uncached previous body must be present as null, got (%v, %v) in %+v", prev, ok, first)
	}

	bridge.handleIncomingMessage(newEdit())
	second := readEdit()
	if prev, ok := second["prevBody"]; !ok || prev != "" {
		t.Fatalf("cached empty previous body must stay an empty string, got (%v, %v) in %+v", prev, ok, second)
	}
}

func TestRevokePublishesMessageRevokeEvent(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	ch, cancel := bridge.Events().Subscribe(8)
	defer cancel()

	chatJID := types.NewJID("85261114444", types.DefaultUserServer)
	senderJID := types.NewJID("85261114444", types.DefaultUserServer)
	targetID := "revoked-msg-1"
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chatJID, Sender: senderJID},
			ID:            "revoke-event-1",
			Timestamp:     time.Now(),
			PushName:      "Sender",
		},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_REVOKE.Enum(),
			Key:  &waCommon.MessageKey{ID: proto.String(targetID), FromMe: proto.Bool(false)},
		}},
	})

	select {
	case evt := <-ch:
		data, ok := evt.Data.(map[string]any)
		if evt.Type != "message_revoke" || !ok {
			t.Fatalf("expected message_revoke event, got %+v", evt)
		}
		if data["id"] != targetID {
			t.Fatalf("revoked id = %v, want %s", data["id"], targetID)
		}
		if data["chatId"] != canonicalJID(chatJID) || data["from"] != canonicalJID(chatJID) {
			t.Fatalf("revoke chat metadata = chatId %v from %v", data["chatId"], data["from"])
		}
		if data["author"] != canonicalJID(senderJID) || data["fromMe"] != false {
			t.Fatalf("revoke sender metadata = author %v fromMe %v", data["author"], data["fromMe"])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for message_revoke event")
	}
}

func TestCloseClosesSubscribersAndWaitsForContactSync(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.mu.Unlock()

	started := make(chan struct{})
	bridge.fetchContactsFn = func(syncCtx context.Context, fullSync bool) error {
		close(started)
		<-syncCtx.Done()
		return syncCtx.Err()
	}
	bridge.startSyncContacts(bridge.ctx, 1)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("contact sync did not start")
	}

	ch, cancel := bridge.Events().Subscribe(4)
	defer cancel()

	done := make(chan error, 1)
	go func() { done <- bridge.Close() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Close: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Close blocked on contact sync or subscriber")
	}
	select {
	case _, ok := <-ch:
		if ok {
			t.Fatal("expected subscriber channel to be closed on Close")
		}
	case <-time.After(time.Second):
		t.Fatal("subscriber channel was not closed on Close")
	}
}

func TestLoopbackHostValidationAndIPv6Bind(t *testing.T) {
	for _, allowed := range []string{"127.0.0.1", "localhost", "::1", "[::1]"} {
		if !isLoopbackHost(allowed) {
			t.Fatalf("expected loopback allowed for %q", allowed)
		}
	}
	for _, denied := range []string{"", "0.0.0.0", "::", "192.168.1.5", "example.com"} {
		if isLoopbackHost(denied) {
			t.Fatalf("expected non-loopback denied for %q", denied)
		}
	}
	if got := net.JoinHostPort(normalizeBindHost("[::1]"), "8767"); got != "[::1]:8767" {
		t.Fatalf("JoinHostPort for bracketed IPv6 = %q, want [::1]:8767", got)
	}
}

func TestEventHubQRReplayAndHistory(t *testing.T) {
	hub := NewEventHub()
	hub.Publish(BridgeEvent{Type: "qr", Data: map[string]any{"qr": "qr-code-1"}})

	ch, cancel := hub.Subscribe(8)
	select {
	case evt := <-ch:
		if evt.Type != "qr" {
			t.Fatalf("expected replayed qr event, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for replayed qr")
	}
	cancel()

	hub.Publish(BridgeEvent{Type: "auth_failure", Data: map[string]any{"reason": "timeout"}})
	chAfterFail, cancelAfterFail := hub.Subscribe(8)
	for {
		select {
		case evt := <-chAfterFail:
			if evt.Type == "qr" {
				t.Fatalf("expired qr must not replay after auth_failure, got %+v", evt)
			}
		default:
			goto doneFail
		}
	}
doneFail:
	cancelAfterFail()

	hub.Publish(BridgeEvent{Type: "qr", Data: map[string]any{"qr": "qr-code-2"}})
	hub.Publish(BridgeEvent{Type: "disconnected", Data: map[string]any{"reason": "net"}})
	chAfterDisc, cancelAfterDisc := hub.Subscribe(8)
	for {
		select {
		case evt := <-chAfterDisc:
			if evt.Type == "qr" {
				t.Fatalf("expired qr must not replay after disconnect, got %+v", evt)
			}
		default:
			goto doneDisc
		}
	}
doneDisc:
	cancelAfterDisc()

	hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	hub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "early-msg"}})

	var lastCursor string
	chReplay, cancelReplay := hub.Subscribe(16)
	var seenTypes []string
	for {
		select {
		case evt := <-chReplay:
			seenTypes = append(seenTypes, evt.Type)
			lastCursor = evt.ID
		default:
			goto checkReplay
		}
	}
checkReplay:
	cancelReplay()
	if !strings.Contains(strings.Join(seenTypes, ","), "ready,message") {
		t.Fatalf("expected startup ready + early message replay, got %v", seenTypes)
	}

	hub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "newer-msg"}})
	chSince, cancelSince := hub.SubscribeWithCursor(8, lastCursor)
	select {
	case evt := <-chSince:
		if evt.Type != "message" || evt.ID == lastCursor {
			t.Fatalf("expected only newer event after cursor=%q, got %+v", lastCursor, evt)
		}
	case <-time.After(time.Second):
		t.Fatal("expected newer event from SubscribeWithCursor")
	}
	cancelSince()

	restartedHub := NewEventHub()
	restartedHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	restartedHub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "post-restart"}})
	chAfterRestart, cancelAfterRestart := restartedHub.SubscribeWithCursor(16, lastCursor)
	var afterRestartTypes []string
	for {
		select {
		case evt := <-chAfterRestart:
			afterRestartTypes = append(afterRestartTypes, evt.Type)
		default:
			goto checkRestart
		}
	}
checkRestart:
	cancelAfterRestart()
	if strings.Join(afterRestartTypes, ",") != "replay_gap,ready,message" {
		t.Fatalf("stale cursor from prior hub epoch must signal the gap then replay startup ready+message, got %v", afterRestartTypes)
	}

	evictHub := NewEventHub()
	evictHub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	for i := 0; i < maxReplayEvents+5; i++ {
		evictHub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"n": i}})
	}
	chEvicted, cancelEvicted := evictHub.Subscribe(maxReplayEvents + 16)
	defer cancelEvicted()
	var evictedEvents []BridgeEvent
	for {
		select {
		case evt := <-chEvicted:
			evictedEvents = append(evictedEvents, evt)
		default:
			goto checkEvicted
		}
	}
checkEvicted:
	if len(evictedEvents) != maxReplayEvents+1 {
		t.Fatalf("expected prepended ready + %d retained messages, got %d", maxReplayEvents, len(evictedEvents))
	}
	if evictedEvents[0].Type != "ready" {
		t.Fatalf("expected first replayed event to be retained ready, got %+v", evictedEvents[0])
	}
	if evictedEvents[1].Type != "message" || evictedEvents[1].Seq <= evictedEvents[0].Seq {
		t.Fatalf("expected messages in sequence order after ready, got %+v", evictedEvents[1])
	}
}

func TestEventHubConcurrentPublishAndCancel(t *testing.T) {
	hub := NewEventHub()
	var wg sync.WaitGroup
	stop := make(chan struct{})

	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					hub.Publish(BridgeEvent{Type: "qr", Data: map[string]any{"qr": "rotating"}})
				}
			}
		}()
	}

	for i := 0; i < 100; i++ {
		ch, cancel := hub.Subscribe(2)
		select {
		case <-ch:
		default:
		}
		cancel()
	}
	close(stop)
	wg.Wait()
}

type fakeBackend struct {
	hub            *EventHub
	health         HealthStatus
	lastCall       string
	notReady       bool
	notForwardable bool
}

func (f *fakeBackend) Health() HealthStatus { return f.health }
func (f *fakeBackend) StoreID() string      { return f.health.StoreID }
func (f *fakeBackend) Events() *EventHub    { return f.hub }
func (f *fakeBackend) GetContact(_ context.Context, rawID string) (*ContactResponse, error) {
	f.lastCall = "contact:" + rawID
	flag := false
	return &ContactResponse{ID: rawID, Number: "85261230001", IsMyContact: &flag, ContactsSynced: true}, nil
}
func (f *fakeBackend) ResolveLidMappings(_ context.Context, ids []string) ([]LidMapping, error) {
	f.lastCall = "lid:" + strings.Join(ids, ",")
	return []LidMapping{{Lid: "123@lid", Pn: "85261230001@c.us"}}, nil
}
func (f *fakeBackend) SendText(_ context.Context, chatID, text string) (string, error) {
	if f.notReady {
		return "", errNotReady
	}
	f.lastCall = "text:" + chatID + ":" + text
	return "msg-text-1", nil
}
func (f *fakeBackend) SendPoll(_ context.Context, chatID, name string, options []string, _ bool) (string, error) {
	f.lastCall = "poll:" + chatID + ":" + name + ":" + strings.Join(options, "|")
	return "msg-poll-1", nil
}
func (f *fakeBackend) ForwardMessage(_ context.Context, messageID, targetChatID string) (string, error) {
	if f.notForwardable {
		return "", errNotForwardable
	}
	f.lastCall = "forward:" + messageID + ":" + targetChatID
	return "msg-fwd-1", nil
}
func (f *fakeBackend) ArchiveChat(_ context.Context, chatID string, archived bool) error {
	f.lastCall = "archive:" + chatID
	if !archived {
		f.lastCall = "unarchive:" + chatID
	}
	return nil
}
func (f *fakeBackend) MuteChat(_ context.Context, chatID string, muted bool) error {
	f.lastCall = "mute:" + chatID
	if !muted {
		f.lastCall = "unmute:" + chatID
	}
	return nil
}
func (f *fakeBackend) BlockContact(_ context.Context, id string, blocked bool) error {
	f.lastCall = "block:" + id
	if !blocked {
		f.lastCall = "unblock:" + id
	}
	return nil
}
func (f *fakeBackend) SetContactLabel(_ context.Context, phone, name string) error {
	f.lastCall = "label:" + phone + ":" + name
	return nil
}
func (f *fakeBackend) DeleteContactLabel(_ context.Context, phone, expectedName string) error {
	f.lastCall = "unlabel:" + phone + ":" + expectedName
	return nil
}

func TestBridgeWritesRequireCurrentSession(t *testing.T) {
	sends := 0
	b := &WhatsmeowBridge{
		connected: true, loggedIn: true, sessionID: "second-link",
		sendMessageFn: func(context.Context, types.JID, *waE2E.Message, ...whatsmeow.SendRequestExtra) (string, error) {
			sends++
			return "sent", nil
		},
	}
	h := NewBridgeHandler(b, "test-token")
	run := func(route, body, session string) *httptest.ResponseRecorder {
		method, path, _ := strings.Cut(route, " ")
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer test-token")
		r.Header.Set("X-WA-Session", session)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for route, body := range map[string]string{
		"POST /v1/send/text":       `{"chatId":"1@c.us","text":"private"}`,
		"POST /v1/send/poll":       `{"chatId":"1@c.us","name":"Choose","options":["A","B"]}`,
		"POST /v1/message/forward": `{"messageId":"old","targetChatId":"1@c.us"}`,
		"POST /v1/chat/archive":    `{"chatId":"1@c.us"}`,
		"POST /v1/chat/mute":       `{"chatId":"1@c.us"}`,
		"POST /v1/contact/block":   `{"id":"1@c.us"}`,
		"POST /v1/contact/label":   `{"phone":"1","name":"label"}`,
		"DELETE /v1/contact/label": `{"phone":"1","expectedName":"label"}`,
	} {
		for _, session := range []string{"first-link", ""} {
			if got := run(route, body, session); got.Code != http.StatusConflict {
				t.Errorf("%s accepted stale/missing session %q: %d %s", route, session, got.Code, got.Body)
			}
		}
	}
	if sends != 0 {
		t.Fatalf("stale sends = %d", sends)
	}
	if got := run("POST /v1/send/text", `{"chatId":"1@c.us","text":"current"}`, b.Health().SessionID); got.Code != http.StatusOK || sends != 1 {
		t.Fatalf("current session: %d %s, sends = %d", got.Code, got.Body, sends)
	}
}

func TestHTTPAndSSEServer(t *testing.T) {
	backend := &fakeBackend{
		hub: NewEventHub(),
		health: HealthStatus{
			StoreID:        "current-store",
			OK:             true,
			State:          "ready",
			Connected:      true,
			LoggedIn:       true,
			ContactsSynced: true,
			SelfWid:        "85299990000@c.us",
			SelfLid:        "1234567890@lid",
			SessionID:      "current-link",
		},
	}

	emptyTokenSrv := httptest.NewServer(NewBridgeHandler(backend, ""))
	defer emptyTokenSrv.Close()
	failClosedResp, err := http.Get(emptyTokenSrv.URL + "/v1/contact?id=85261230001@c.us")
	if err != nil || failClosedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("empty token must fail closed with 401, got (%v, %v)", failClosedResp, err)
	}
	_ = failClosedResp.Body.Close()

	backend.hub.Publish(BridgeEvent{Type: "qr", Data: map[string]any{"qr": "hello-qr"}})

	srv := httptest.NewServer(NewBridgeHandler(backend, "secret-token"))
	defer srv.Close()

	res, err := http.Get(srv.URL + "/health")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /health = (%v, %v)", res, err)
	}
	var unauthHealth HealthStatus
	if err := json.NewDecoder(res.Body).Decode(&unauthHealth); err != nil {
		t.Fatalf("decode unauth /health: %v", err)
	}
	_ = res.Body.Close()
	if unauthHealth.SelfWid != "" || unauthHealth.SelfLid != "" || unauthHealth.StoreID != "" || unauthHealth.SessionID != "" {
		t.Fatalf("unauthenticated /health must omit selfWid/selfLid/storeId, got %+v", unauthHealth)
	}

	authHealthReq, err := http.NewRequest(http.MethodGet, srv.URL+"/health", nil)
	if err != nil {
		t.Fatalf("new auth /health request: %v", err)
	}
	authHealthReq.Header.Set("Authorization", "Bearer secret-token")
	authHealthRes, err := http.DefaultClient.Do(authHealthReq)
	if err != nil || authHealthRes.StatusCode != http.StatusOK {
		t.Fatalf("authenticated GET /health = (%v, %v)", authHealthRes, err)
	}
	var authHealth HealthStatus
	if err := json.NewDecoder(authHealthRes.Body).Decode(&authHealth); err != nil {
		t.Fatalf("decode auth /health: %v", err)
	}
	_ = authHealthRes.Body.Close()
	if authHealth.SelfWid == "" || authHealth.SelfLid == "" {
		t.Fatalf("authenticated /health should include selfWid and selfLid, got %+v", authHealth)
	}

	unauth, err := http.Get(srv.URL + "/v1/contact?id=85261230001@c.us")
	if err != nil || unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got (%v, %v)", unauth, err)
	}
	_ = unauth.Body.Close()

	doReq := func(method, path string, body any) *http.Response {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rdr = bytes.NewReader(raw)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, srv.URL+path, rdr)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer secret-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}

	for _, tc := range []struct {
		method string
		path   string
		body   any
		want   string
	}{
		{"GET", "/v1/contact?id=85261230001@c.us", nil, "contact:85261230001@c.us"},
		{"POST", "/v1/lid/resolve", map[string]any{"ids": []string{"123@lid"}}, "lid:123@lid"},
		{"POST", "/v1/send/text", map[string]any{"chatId": "852@c.us", "text": "hi"}, "text:852@c.us:hi"},
		{"POST", "/v1/send/poll", map[string]any{"chatId": "852@c.us", "name": "Q", "options": []string{"A", "B"}}, "poll:852@c.us:Q:A|B"},
		{"POST", "/v1/message/forward", map[string]any{"messageId": "m1", "targetChatId": "me@c.us"}, "forward:m1:me@c.us"},
		{"POST", "/v1/chat/archive", map[string]any{"chatId": "852@c.us"}, "archive:852@c.us"},
		{"POST", "/v1/chat/mute", map[string]any{"chatId": "852@c.us", "muted": false}, "unmute:852@c.us"},
		{"POST", "/v1/contact/block", map[string]any{"id": "852@c.us"}, "block:852@c.us"},
		{"POST", "/v1/contact/label", map[string]any{"phone": "85261230001", "name": "（可疑推銷）"}, "label:85261230001:（可疑推銷）"},
		{"DELETE", "/v1/contact/label", map[string]any{"phone": "85261230001", "expectedName": "（可疑推銷）"}, "unlabel:85261230001:（可疑推銷）"},
	} {
		resp := doReq(tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s %s status = %d", tc.method, tc.path, resp.StatusCode)
		}
		_ = resp.Body.Close()
		if backend.lastCall != tc.want {
			t.Fatalf("%s %s lastCall = %q, want %q", tc.method, tc.path, backend.lastCall, tc.want)
		}
	}

	backend.notReady = true
	notReadyResp := doReq("POST", "/v1/send/text", map[string]any{"chatId": "852@c.us", "text": "hi"})
	if notReadyResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when not ready, got %d", notReadyResp.StatusCode)
	}
	_ = notReadyResp.Body.Close()

	backend.notForwardable = true
	mediaResp := doReq("POST", "/v1/message/forward", map[string]any{"messageId": "img-1", "targetChatId": "me@c.us"})
	if mediaResp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for unforwardable message, got %d", mediaResp.StatusCode)
	}
	_ = mediaResp.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/v1/events", nil)
	sseReq.Header.Set("Authorization", "Bearer secret-token")
	sseReq.Header.Set("X-WA-Bridge-Store-Id", "old-store")
	stale, err := http.DefaultClient.Do(sseReq)
	if err != nil || stale.StatusCode != http.StatusConflict {
		t.Fatalf("stale store must refresh health before streaming, got (%v, %v)", stale, err)
	}
	_ = stale.Body.Close()
	sseReq.Header.Set("X-WA-Bridge-Store-Id", backend.health.StoreID)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil || sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/events = (%v, %v)", sseResp, err)
	}
	defer func() { _ = sseResp.Body.Close() }()
	if got := sseResp.Header.Get("X-WA-Bridge-Store-Id"); got != backend.health.StoreID {
		t.Fatalf("SSE response store = %q", got)
	}

	scanner := bufio.NewScanner(sseResp.Body)
	var lines []string
	for scanner.Scan() {
		line := scanner.Text()
		if line != "" {
			lines = append(lines, line)
		}
		if len(lines) >= 2 {
			break
		}
	}
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "event: qr") || !strings.Contains(joined, "hello-qr") {
		t.Fatalf("unexpected SSE output: %q", joined)
	}

	readSSEEvents := func(url, lastEventID string, count int) []string {
		t.Helper()
		rctx, rcancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer rcancel()
		req, _ := http.NewRequestWithContext(rctx, "GET", url+"/v1/events", nil)
		req.Header.Set("Authorization", "Bearer secret-token")
		if lastEventID != "" {
			req.Header.Set("Last-Event-ID", lastEventID)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("SSE %s = (%v, %v)", url, resp, err)
		}
		defer func() { _ = resp.Body.Close() }()
		sc := bufio.NewScanner(resp.Body)
		var blocks []string
		var cur []string
		for sc.Scan() {
			line := sc.Text()
			if line == "" {
				if len(cur) > 0 {
					blocks = append(blocks, strings.Join(cur, "\n"))
					cur = nil
					if len(blocks) >= count {
						break
					}
				}
				continue
			}
			cur = append(cur, line)
		}
		return blocks
	}

	backend.hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	backend.hub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "wire-1"}})
	initialBlocks := readSSEEvents(srv.URL, "", 2)
	if len(initialBlocks) != 2 || !strings.Contains(initialBlocks[1], "wire-1") {
		t.Fatalf("unexpected initial wire SSE blocks: %v", initialBlocks)
	}
	var wireID string
	for _, l := range strings.Split(initialBlocks[1], "\n") {
		if strings.HasPrefix(l, "id: ") {
			wireID = strings.TrimPrefix(l, "id: ")
		}
	}
	if wireID == "" {
		t.Fatalf("missing SSE id line in %q", initialBlocks[1])
	}

	backend.hub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "wire-2"}})
	resumedBlocks := readSSEEvents(srv.URL, wireID, 1)
	if len(resumedBlocks) != 1 || !strings.Contains(resumedBlocks[0], "wire-2") {
		t.Fatalf("Last-Event-ID=%q should resume at wire-2, got %v", wireID, resumedBlocks)
	}

	restartedBackend := &fakeBackend{hub: NewEventHub(), health: backend.health}
	restartedBackend.hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": "85299990000@c.us"}})
	restartedBackend.hub.Publish(BridgeEvent{Type: "message", Data: map[string]any{"id": "wire-post-restart"}})
	restartedSrv := httptest.NewServer(NewBridgeHandler(restartedBackend, "secret-token"))
	defer restartedSrv.Close()

	restartedBlocks := readSSEEvents(restartedSrv.URL, wireID, 3)
	if len(restartedBlocks) != 3 || !strings.Contains(restartedBlocks[0], "event: replay_gap") || !strings.Contains(restartedBlocks[1], "event: ready") || !strings.Contains(restartedBlocks[2], "wire-post-restart") {
		t.Fatalf("stale Last-Event-ID=%q after restart must signal replay_gap then replay ready + wire-post-restart, got %v", wireID, restartedBlocks)
	}
}

func TestNewWhatsmeowBridgeSQLiteInitSyncReconnectAndLID(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "whatsmeow.db")

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	health := bridge.Health()
	if !health.OK || health.ContactsSynced {
		t.Fatalf("unexpected initial health: %+v", health)
	}
	if _, err := bridge.GetContact(ctx, "85261234567@c.us"); !errors.Is(err, errNotReady) {
		t.Fatalf("expected errNotReady before login, got %v", err)
	}

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}
	savedJID := types.NewJID("85261110001", types.DefaultUserServer)
	if err := bridge.client.Store.Contacts.PutContactName(ctx, savedJID, "Mum", "Mum"); err != nil {
		t.Fatalf("put saved contact: %v", err)
	}
	savedLID := types.NewJID("555000111", types.HiddenUserServer)
	if err := bridge.client.Store.LIDs.PutLIDMapping(ctx, savedLID, savedJID); err != nil {
		t.Fatalf("put lid mapping: %v", err)
	}
	unsavedPN := types.NewJID("85261234567", types.DefaultUserServer)
	unsavedLID := types.NewJID("555000222", types.HiddenUserServer)
	if err := bridge.client.Store.LIDs.PutLIDMapping(ctx, unsavedLID, unsavedPN); err != nil {
		t.Fatalf("put unsaved lid mapping: %v", err)
	}

	unknownBeforeSync, err := bridge.GetContact(ctx, "85261234567@c.us")
	if err != nil {
		t.Fatalf("GetContact before sync: %v", err)
	}
	if unknownBeforeSync.IsMyContact != nil {
		t.Fatalf("expected unknown IsMyContact before sync, got %v", *unknownBeforeSync.IsMyContact)
	}

	savedBeforeSync, err := bridge.GetContact(ctx, "85261110001@c.us")
	if err != nil {
		t.Fatalf("GetContact saved before sync: %v", err)
	}
	if savedBeforeSync.IsMyContact == nil || !*savedBeforeSync.IsMyContact {
		t.Fatalf("expected saved contact to stay true before sync, got %+v", savedBeforeSync)
	}

	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.connGen = 1
	bridge.mu.Unlock()
	bridge.markContactsSyncedForGen(1)

	if !bridge.Health().ContactsSynced {
		t.Fatal("expected ContactsSynced=true for current connection gen 1")
	}

	unsavedAfterSync, err := bridge.GetContact(ctx, "85261234567@c.us")
	if err != nil {
		t.Fatalf("GetContact after sync: %v", err)
	}
	if unsavedAfterSync.IsMyContact == nil || *unsavedAfterSync.IsMyContact {
		t.Fatalf("expected IsMyContact=false after sync, got %+v", unsavedAfterSync)
	}

	lidSavedContact, err := bridge.GetContact(ctx, "555000111@lid")
	if err != nil {
		t.Fatalf("GetContact(savedLID): %v", err)
	}
	if lidSavedContact.IsMyContact == nil || !*lidSavedContact.IsMyContact || lidSavedContact.Name != "Mum" {
		t.Fatalf("expected LID saved via phone contact to be true/Mum, got %+v", lidSavedContact)
	}

	lidUnsavedContact, err := bridge.GetContact(ctx, "555000222@lid")
	if err != nil {
		t.Fatalf("GetContact(unsavedLID): %v", err)
	}
	if lidUnsavedContact.IsMyContact == nil || *lidUnsavedContact.IsMyContact {
		t.Fatalf("expected phone-verified unsaved LID to be false, got %+v", lidUnsavedContact)
	}

	unmappedLID, err := bridge.GetContact(ctx, "999888777@lid")
	if err != nil {
		t.Fatalf("GetContact(unmappedLID): %v", err)
	}
	if unmappedLID.IsMyContact != nil {
		t.Fatalf("unmapped LID must fail closed as unknown (nil), got %v", *unmappedLID.IsMyContact)
	}

	bridge.handleEvent(&events.Disconnected{})
	if bridge.Health().ContactsSynced {
		t.Fatal("Disconnected must invalidate ContactsSynced")
	}

	type syncAttempt struct {
		fullSync bool
		err      error
	}
	var fetchMu sync.Mutex
	fetchFail := true
	fetchCalls := 0
	attemptDone := make(chan syncAttempt, 16)
	bridge.syncRetryDelay = 800 * time.Millisecond
	bridge.onSyncAttemptDone = func(_ uint64, fullSync bool, err error) {
		attemptDone <- syncAttempt{fullSync: fullSync, err: err}
	}
	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		fetchMu.Lock()
		fetchCalls++
		fail := fetchFail
		fetchMu.Unlock()
		if fail {
			return errors.New("app state key not found after snapshot checkpoint")
		}
		if !fullSync {
			return errors.New("incremental retry cannot recover skipped snapshot contacts")
		}
		return nil
	}

	bridge.handleEvent(&events.Connected{})
	select {
	case res := <-attemptDone:
		if res.err == nil || res.fullSync {
			t.Fatalf("expected initial incremental sync attempt to fail, got %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial failing syncContacts")
	}
	if bridge.Health().ContactsSynced {
		t.Fatal("failed syncContacts (missing key) must leave ContactsSynced=false")
	}

	bridge.mu.RLock()
	curGen := bridge.connGen
	bridge.mu.RUnlock()

	bridge.markContactsSyncedForGen(curGen - 1)
	if bridge.Health().ContactsSynced {
		t.Fatal("stale connection generation must not reopen contact gate")
	}

	unknownBeforeKey, err := bridge.GetContact(ctx, "85261234567@c.us")
	if err != nil {
		t.Fatalf("GetContact before key recovery: %v", err)
	}
	if unknownBeforeKey.IsMyContact != nil {
		t.Fatalf("expected unknown IsMyContact before key recovery, got %v", *unknownBeforeKey.IsMyContact)
	}

	fetchMu.Lock()
	fetchFail = false
	fetchMu.Unlock()
	select {
	case bridge.syncRetryWake <- struct{}{}:
	default:
	}

	deadline := time.After(2 * time.Second)
	for {
		select {
		case res := <-attemptDone:
			if res.err == nil {
				if !res.fullSync {
					t.Fatal("retry after failed fetch must force fullSync=true")
				}
				goto recovered
			}
		case <-deadline:
			t.Fatal("timed out waiting for generation-scoped fullSync retry after key recovery")
		}
	}
recovered:
	if !bridge.Health().ContactsSynced {
		t.Fatal("expected ContactsSynced=true after fullSync retry succeeded")
	}
	fetchMu.Lock()
	callsAfterRecovery := fetchCalls
	fetchMu.Unlock()
	if callsAfterRecovery != 2 {
		t.Fatalf("successful retry must complete without an extra full refetch, got %d fetches", callsAfterRecovery)
	}
	unsavedAfterCatchup, err := bridge.GetContact(ctx, "85261234567@c.us")
	if err != nil {
		t.Fatalf("GetContact after key recovery: %v", err)
	}
	if unsavedAfterCatchup.IsMyContact == nil || *unsavedAfterCatchup.IsMyContact {
		t.Fatalf("expected IsMyContact=false after key recovery, got %+v", unsavedAfterCatchup)
	}

	bridge.handleEvent(&events.Disconnected{})
	var finalAttemptCount int
	var finalMu sync.Mutex
	finalDone := make(chan syncAttempt, 16)
	bridge.syncRetryDelay = 2 * time.Millisecond
	bridge.onSyncAttemptDone = func(_ uint64, fullSync bool, err error) {
		finalDone <- syncAttempt{fullSync: fullSync, err: err}
	}
	bridge.fetchContactsFn = func(_ context.Context, fullSync bool) error {
		finalMu.Lock()
		finalAttemptCount++
		n := finalAttemptCount
		finalMu.Unlock()
		if n < maxSyncAttempts {
			return errors.New("still missing key")
		}
		if n == maxSyncAttempts {
			bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow})
			return errors.New("key arrived mid-final-attempt")
		}
		if !fullSync {
			return errors.New("expected fullSync on wake retry")
		}
		return nil
	}
	bridge.handleEvent(&events.Connected{})
	finalDeadline := time.After(2 * time.Second)
	completedAttempts := 0
	for completedAttempts < maxSyncAttempts {
		select {
		case res := <-finalDone:
			if res.err == nil {
				t.Fatal("ordinary AppStateSyncComplete during the final failed attempt must not bypass the retry budget")
			}
			completedAttempts++
		case <-finalDeadline:
			t.Fatalf("timed out waiting for bounded sync attempts, got %d", completedAttempts)
		}
	}
	finalMu.Lock()
	gotFinalAttempts := finalAttemptCount
	finalMu.Unlock()
	if gotFinalAttempts != maxSyncAttempts {
		t.Fatalf("ordinary AppStateSyncComplete wake must not extend attempts beyond %d, got %d", maxSyncAttempts, gotFinalAttempts)
	}
	if bridge.Health().ContactsSynced {
		t.Fatal("expected ContactsSynced=false after bounded final-attempt failure")
	}

	if err := bridge.store.SaveMessage(ctx, StoredMessage{
		ID:        "img-msg-1",
		ChatJID:   "85261234567@c.us",
		SenderJID: "85261234567@c.us",
		MsgType:   "image",
		Body:      "See screenshot",
	}); err != nil {
		t.Fatalf("SaveMessage image: %v", err)
	}
	if _, err := bridge.ForwardMessage(ctx, "img-msg-1", "85299990000@c.us"); !errors.Is(err, errNotFound) {
		t.Fatalf("expected errNotFound when the original content is not cached, got %v", err)
	}
}

func TestBridgeArchiveEventReconcilesSyncRestores(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "archive-events.db")

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	if !bridge.client.EmitAppStateEventsOnFullSync {
		t.Fatal("expected EmitAppStateEventsOnFullSync=true so full sync emits lid_contact rows")
	}

	selfJID := types.NewJID("85299990000", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	ch, cancel := bridge.Events().Subscribe(16)
	defer cancel()

	// Simulates initial QR pairing completing Store initialization and installing the archive wrapper.
	bridge.handleEvent(&events.PairSuccess{})
	select {
	case evt := <-ch:
		if evt.Type != "authenticated" {
			t.Fatalf("expected authenticated event after PairSuccess, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for authenticated event")
	}

	chatJID := types.NewJID("85261112222", types.DefaultUserServer)
	raceJID := types.NewJID("85264443333", types.DefaultUserServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, raceJID, false); err != nil {
		t.Fatalf("PutArchived sync restore before live archive: %v", err)
	}
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, raceJID, true); err != nil {
		t.Fatalf("PutArchived live archive after sync restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          raceJID,
		Timestamp:    time.Now(),
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(true)},
	})
	select {
	case evt := <-ch:
		if evt.Type != "chat_archived" {
			t.Fatalf("expected live archive event before sync completion, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for live archive event")
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow})
	select {
	case unexpected := <-ch:
		t.Fatalf("sync completion must use the final archived=true state, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}

	t1 := time.Date(2026, 11, 24, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Minute)
	t3 := t2.Add(time.Minute)
	t4 := t3.Add(time.Minute)

	// Full sync seeds whatsmeow_chat_settings directly through Store.ChatSettings.PutArchived without emitting SSE events.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, true); err != nil {
		t.Fatalf("PutArchived full-sync seed: %v", err)
	}
	select {
	case unexpected := <-ch:
		t.Fatalf("full-sync ChatSettings seeding must not emit SSE event, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}

	readNext := func() BridgeEvent {
		t.Helper()
		select {
		case evt := <-ch:
			return evt
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for chat_archived event")
			return BridgeEvent{}
		}
	}

	// Un-archiving after full sync updates ChatSettings first and emits archived=false, wasArchived=true.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived live un-archive: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t2,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	evt := readNext()
	data, _ := evt.Data.(map[string]any)
	if evt.Type != "chat_archived" || data["chatId"] != "85261112222@c.us" || data["isGroup"] != false || data["isChannel"] != false || data["archived"] != false || data["wasArchived"] != true {
		t.Fatalf("unexpected un-archive event payload: %+v", evt)
	}

	// Redundant live un-archive uses stored prev=false so wasArchived=false.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived duplicate un-archive: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t2,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	dup := readNext()
	dupData, _ := dup.Data.(map[string]any)
	if dupData["archived"] != false || dupData["wasArchived"] != false {
		t.Fatalf("duplicate un-archive must preserve wasArchived=false, got %+v", dup)
	}

	// Recovery updates ChatSettings directly via PutArchived (no events.Archive emitted) and updates baseline state.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, true); err != nil {
		t.Fatalf("PutArchived live archive before recovery: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t3,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(true)},
	})
	_ = readNext()

	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived recovery un-archive: %v", err)
	}
	select {
	case unexpected := <-ch:
		t.Fatalf("recovery ChatSettings write must not emit SSE event, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}
	settingsAfterRecovery, err := bridge.rawChatSettingsStore().GetChatSettings(ctx, chatJID)
	if err != nil || !settingsAfterRecovery.Found || settingsAfterRecovery.Archived {
		t.Fatalf("expected recovery ChatSettings Archived=false, got (%+v, %v)", settingsAfterRecovery, err)
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow})
	select {
	case unexpected := <-ch:
		t.Fatalf("contact sync completion must leave archive restores pending, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow})
	recoveryEvt := readNext()
	recoveryData, _ := recoveryEvt.Data.(map[string]any)
	if recoveryData["chatId"] != "85261112222@c.us" || recoveryData["archived"] != false || recoveryData["wasArchived"] != true {
		t.Fatalf("sync completion must reconcile the recovery un-archive, got %+v", recoveryEvt)
	}

	// Redundant live un-archive after recovery reads recovered prev=false so wasArchived=false.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived duplicate un-archive after recovery: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t4,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	afterRecoveryDup := readNext()
	afterRecoveryDupData, _ := afterRecoveryDup.Data.(map[string]any)
	if afterRecoveryDupData["archived"] != false || afterRecoveryDupData["wasArchived"] != false {
		t.Fatalf("redundant un-archive after recovery must report wasArchived=false, got %+v", afterRecoveryDup)
	}

	// Valid live restore whose event timestamp precedes a prior archive (e.g. phone clock skew) still emits wasArchived=true.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, true); err != nil {
		t.Fatalf("PutArchived live archive before clock-skewed restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t3,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(true)},
	})
	_ = readNext()

	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived clock-skewed restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t1,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	skewedEvt := readNext()
	skewedData, _ := skewedEvt.Data.(map[string]any)
	if skewedData["archived"] != false || skewedData["wasArchived"] != true {
		t.Fatalf("clock-skewed valid restore must not be dropped and must keep wasArchived=true, got %+v", skewedEvt)
	}

	// Out-of-order concurrent live dispatch preserves each transition's recorded prior state.
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, true); err != nil {
		t.Fatalf("PutArchived out-of-order archive: %v", err)
	}
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, chatJID, false); err != nil {
		t.Fatalf("PutArchived out-of-order restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t4,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	oooRestore := readNext()
	oooRestoreData, _ := oooRestore.Data.(map[string]any)
	if oooRestoreData["archived"] != false || oooRestoreData["wasArchived"] != true {
		t.Fatalf("out-of-order restore must keep wasArchived=true, got %+v", oooRestore)
	}
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t3,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(true)},
	})
	oooArchive := readNext()
	oooArchiveData, _ := oooArchive.Data.(map[string]any)
	if oooArchiveData["archived"] != true || oooArchiveData["wasArchived"] != false {
		t.Fatalf("out-of-order archive must keep wasArchived=false, got %+v", oooArchive)
	}

	// First restore of an unseen chat after PutArchived(false) still defaults wasArchived to true.
	unseenJID := types.NewJID("85263334444", types.DefaultUserServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, unseenJID, false); err != nil {
		t.Fatalf("PutArchived unseen chat restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          unseenJID,
		Timestamp:    t4,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	unseenEvt := readNext()
	unseenData, _ := unseenEvt.Data.(map[string]any)
	if unseenData["chatId"] != "85263334444@c.us" || unseenData["archived"] != false || unseenData["wasArchived"] != true {
		t.Fatalf("first restore of unseen chat must emit wasArchived=true, got %+v", unseenEvt)
	}

	// Full sync applies archive mutations through ChatSettings without emitting events;
	// completing regular_low reconciles only unconsumed unarchived states that were not already unarchived.
	alreadyUnarchivedJID := types.NewJID("85265558888", types.DefaultUserServer)
	if err := bridge.rawChatSettingsStore().PutArchived(ctx, alreadyUnarchivedJID, false); err != nil {
		t.Fatalf("raw PutArchived already-unarchived seed: %v", err)
	}
	if err := bridge.store.PutArchiveState(ctx, bridge.selfDeviceJID(), canonicalJID(alreadyUnarchivedJID), false); err != nil {
		t.Fatalf("seed explicit already-unarchived archive state: %v", err)
	}
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, alreadyUnarchivedJID, false); err != nil {
		t.Fatalf("PutArchived full-sync already-unarchived chat: %v", err)
	}
	fullSyncJID := types.NewJID("85265556666", types.DefaultUserServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, fullSyncJID, false); err != nil {
		t.Fatalf("PutArchived full-sync restore: %v", err)
	}
	mutedRestoreJID := types.NewJID("85265559999", types.DefaultUserServer)
	if err := bridge.rawChatSettingsStore().PutMutedUntil(ctx, mutedRestoreJID, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("raw PutMutedUntil mute-only seed: %v", err)
	}
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, mutedRestoreJID, false); err != nil {
		t.Fatalf("PutArchived full-sync muted restore: %v", err)
	}
	stillArchivedJID := types.NewJID("85265557777", types.DefaultUserServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, stillArchivedJID, true); err != nil {
		t.Fatalf("PutArchived full-sync still-archived chat: %v", err)
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchCriticalUnblockLow})
	select {
	case unexpected := <-ch:
		t.Fatalf("critical_unblock_low completion must not flush regular_low restores, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow})
	restored := make(map[string]bool)
	for range []string{"85265556666@c.us", "85265559999@c.us"} {
		fullSyncEvt := readNext()
		fullSyncData, _ := fullSyncEvt.Data.(map[string]any)
		chatID, _ := fullSyncData["chatId"].(string)
		if fullSyncData["archived"] != false || fullSyncData["wasArchived"] != true {
			t.Fatalf("full-sync restore must emit wasArchived=true, got %+v", fullSyncEvt)
		}
		restored[chatID] = true
	}
	for _, chatID := range []string{"85265556666@c.us", "85265559999@c.us"} {
		if !restored[chatID] {
			t.Fatalf("full-sync reconciliation missing %s, got %v", chatID, restored)
		}
	}
	select {
	case unexpected := <-ch:
		t.Fatalf("live-consumed, already-unarchived, or archived=true chats must not emit a restore, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}

	// Defensive guard: FromFullSync=true events are ignored, and group chats set isGroup=true.
	bridge.handleEvent(&events.Archive{
		JID:          chatJID,
		Timestamp:    t1,
		FromFullSync: true,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(true)},
	})
	select {
	case unexpected := <-ch:
		t.Fatalf("FromFullSync=true event must not emit SSE event, got %+v", unexpected)
	case <-time.After(30 * time.Millisecond):
	}
	groupJID := types.NewJID("1203630000", types.GroupServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, groupJID, false); err != nil {
		t.Fatalf("PutArchived unseen group restore: %v", err)
	}
	bridge.handleEvent(&events.Archive{
		JID:          groupJID,
		Timestamp:    t4,
		FromFullSync: false,
		Action:       &waSyncAction.ArchiveChatAction{Archived: proto.Bool(false)},
	})
	grpEvt := readNext()
	grpData, _ := grpEvt.Data.(map[string]any)
	if grpData["chatId"] != "1203630000@g.us" || grpData["isGroup"] != true || grpData["archived"] != false || grpData["wasArchived"] != true {
		t.Fatalf("unexpected group un-archive event: %+v", grpEvt)
	}
}

func TestBridgeArchiveTrackingEdgeCases(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "archive-edge.db")

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	selfJID := types.NewJID("85299990001", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save device store: %v", err)
	}

	ch, cancel := bridge.Events().Subscribe(16)
	defer cancel()
	bridge.handleEvent(&events.PairSuccess{})
	<-ch // authenticated

	// 1. Previously unpinned chat (whatsmeow_chat_settings row with archived=false, pinned=false,
	// muted_until=0 and no bridge_archive_state row) must still emit a restore on first PutArchived(false).
	unpinnedJID := types.NewJID("85261001111", types.DefaultUserServer)
	if err := bridge.rawChatSettingsStore().PutPinned(ctx, unpinnedJID, false); err != nil {
		t.Fatalf("raw PutPinned unpinned row: %v", err)
	}
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, unpinnedJID, false); err != nil {
		t.Fatalf("PutArchived after unpin: %v", err)
	}
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow})
	select {
	case evt := <-ch:
		data, _ := evt.Data.(map[string]any)
		if evt.Type != "chat_archived" || data["chatId"] != "85261001111@c.us" || data["archived"] != false || data["wasArchived"] != true {
			t.Fatalf("expected restore for previously unpinned chat, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for restore after unpin")
	}

	// 2. Secondary putArchiveState failure must still enqueue and emit the restore on sync completion.
	tracker := bridge.client.Store.ChatSettings.(*archiveTrackingChatSettings)
	origPut := tracker.putArchiveState
	tracker.putArchiveState = func(ctx context.Context, chatID string, archived bool) error {
		return errors.New("simulated sqlite full")
	}
	failStateJID := types.NewJID("85261002222", types.DefaultUserServer)
	if err := bridge.client.Store.ChatSettings.PutArchived(ctx, failStateJID, false); err == nil {
		t.Fatal("expected PutArchived to return simulated secondary write error")
	}
	tracker.putArchiveState = origPut
	bridge.handleEvent(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow})
	select {
	case evt := <-ch:
		data, _ := evt.Data.(map[string]any)
		if evt.Type != "chat_archived" || data["chatId"] != "85261002222@c.us" || data["archived"] != false || data["wasArchived"] != true {
			t.Fatalf("expected restore despite secondary write failure, got %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for restore after secondary write failure")
	}

	// 3. Device scoping: bridge_archive_state baselines are isolated per full device JID (including :AD).
	if foundArchived, found, err := bridge.store.GetArchiveState(ctx, "85299990001:2@s.whatsapp.net", canonicalJID(unpinnedJID)); err != nil || found || foundArchived {
		t.Fatalf("expected other linked device JID to have no archive baseline, got (%v, %v, %v)", foundArchived, found, err)
	}

	// 4. Schema upgrade from 3-column bridge_archive_state preserves existing baselines.
	if _, err := bridge.db.ExecContext(ctx, `
DROP TABLE bridge_archive_state;
CREATE TABLE bridge_archive_state (
	chat_jid TEXT PRIMARY KEY,
	archived INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
INSERT INTO bridge_archive_state (chat_jid, archived, updated_at) VALUES ('85261003333@c.us', 0, 12345);`); err != nil {
		t.Fatalf("seed legacy 3-column bridge_archive_state: %v", err)
	}
	migratedStore, err := NewBridgeStore(ctx, bridge.db)
	if err != nil {
		t.Fatalf("NewBridgeStore migration: %v", err)
	}
	if archived, found, err := migratedStore.GetArchiveState(ctx, selfJID.String(), "85261003333@c.us"); err != nil || !found || archived {
		t.Fatalf("expected migrated baseline preserved for selfJID, got (%v, %v, %v)", archived, found, err)
	}

	// 5. Interrupted upgrade recovery copies leftover old rows without dropping rows already in the new table.
	if _, err := bridge.db.ExecContext(ctx, `
INSERT OR REPLACE INTO bridge_archive_state (our_jid, chat_jid, archived, updated_at) VALUES (?, '85261004444@c.us', 0, 12346);
CREATE TABLE bridge_archive_state_old (
	chat_jid TEXT PRIMARY KEY,
	archived INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
INSERT INTO bridge_archive_state_old (chat_jid, archived, updated_at) VALUES ('85261005555@c.us', 0, 12347);`, selfJID.String()); err != nil {
		t.Fatalf("seed interrupted bridge_archive_state migration: %v", err)
	}
	recoveredStore, err := NewBridgeStore(ctx, bridge.db)
	if err != nil {
		t.Fatalf("NewBridgeStore interrupted migration recovery: %v", err)
	}
	for _, chatID := range []string{"85261004444@c.us", "85261005555@c.us"} {
		if archived, found, err := recoveredStore.GetArchiveState(ctx, selfJID.String(), chatID); err != nil || !found || archived {
			t.Fatalf("expected recovered baseline for %s, got (%v, %v, %v)", chatID, archived, found, err)
		}
	}
}

func TestEventHubHistoryBackingStoreBoundedAndCleared(t *testing.T) {
	hub := NewEventHub()
	for i := 0; i < maxReplayEvents+50; i++ {
		hub.Publish(BridgeEvent{Type: "test", Data: "chat@c.us"})
	}
	if hub.history.count != maxReplayEvents || len(hub.history.buf) != maxReplayEvents {
		t.Fatalf("history size = %d buffer = %d, want %d", hub.history.count, len(hub.history.buf), maxReplayEvents)
	}
	if got := hub.evictedThrough; got != 50 {
		t.Fatalf("evictedThrough = %d, want 50", got)
	}
	if oldest, newest := hub.history.at(0), hub.history.at(maxReplayEvents-1); oldest.Seq != 51 || newest.Seq != uint64(maxReplayEvents+50) {
		t.Fatalf("ring order oldest=%d newest=%d", oldest.Seq, newest.Seq)
	}
	backing := hub.history.buf
	if err := hub.ResetForNewSession(context.Background()); err != nil {
		t.Fatalf("reset: %v", err)
	}
	if hub.history.buf != nil || hub.history.count != 0 || hub.history.head != 0 || hub.evictedThrough != 0 {
		t.Fatalf("history was not reset: %+v evicted=%d", hub.history, hub.evictedThrough)
	}
	for i := range backing {
		if backing[i].Type != "" || backing[i].Data != nil {
			t.Fatalf("cleared backing slot %d retained data: %#v", i, backing[i])
		}
	}
}

func TestParseMemoryLimit(t *testing.T) {
	valid := map[string]int64{
		"64MiB":   64 * 1024 * 1024,
		"128MB":   128 * 1000 * 1000,
		"1048576": 1048576,
		"1GiB":    1024 * 1024 * 1024,
	}
	for raw, want := range valid {
		got, enabled, err := parseMemoryLimit(raw)
		if err != nil || !enabled || got != want {
			t.Fatalf("parseMemoryLimit(%q) = (%d, %v, %v), want (%d, true, nil)", raw, got, enabled, err, want)
		}
	}
	for _, raw := range []string{"0", "off", "none"} {
		got, enabled, err := parseMemoryLimit(raw)
		if err != nil || enabled || got != 0 {
			t.Fatalf("parseMemoryLimit(%q) = (%d, %v, %v), want disabled", raw, got, enabled, err)
		}
	}
	for _, raw := range []string{"-5MiB", "abc", "MiB", "0MiB"} {
		if got, enabled, err := parseMemoryLimit(raw); err == nil || enabled || got != 0 {
			t.Fatalf("parseMemoryLimit(%q) = (%d, %v, %v), want error", raw, got, enabled, err)
		}
	}
}

func TestBridgeStoreIDIsStableAcrossReopenAndUniquePerDB(t *testing.T) {
	ctx := context.Background()
	storeID := func(dbPath string) string {
		t.Helper()
		db, err := openBridgeSQLite(ctx, dbPath)
		if err != nil {
			t.Fatalf("open sqlite: %v", err)
		}
		defer func() { _ = db.Close() }()
		store, err := NewBridgeStore(ctx, db)
		if err != nil {
			t.Fatalf("new store: %v", err)
		}
		id, err := store.StoreID(ctx)
		if err != nil || id == "" {
			t.Fatalf("StoreID = (%q, %v)", id, err)
		}
		return id
	}
	dir := t.TempDir()
	first := storeID(filepath.Join(dir, "a.db"))
	if again := storeID(filepath.Join(dir, "a.db")); again != first {
		t.Fatalf("StoreID after reopen = %q, want %q", again, first)
	}
	if other := storeID(filepath.Join(dir, "b.db")); other == first {
		t.Fatalf("separate databases share StoreID %q", other)
	}
}

// A view-once envelope stays view-once whichever envelope it sits in, so the
// cached copy guided review forwards is never a regular media message.
func TestExtractMessageContentKeepsViewOnceInsideEveryFutureProofField(t *testing.T) {
	caption := "Pay now https://evil.example/x"
	image := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(caption)}}
	viewOnce := &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: image}}
	envelopeName := (&waE2E.FutureProofMessage{}).ProtoReflect().Descriptor().FullName()
	fields := (&waE2E.Message{}).ProtoReflect().Descriptor().Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if fd.Message() == nil || fd.Message().FullName() != envelopeName {
			continue
		}
		t.Run(string(fd.Name()), func(t *testing.T) {
			msg := &waE2E.Message{}
			envelope := &waE2E.FutureProofMessage{Message: viewOnce}
			msg.ProtoReflect().Set(fd, protoreflect.ValueOfMessage(envelope.ProtoReflect()))
			got := extractMessageContent(msg)
			if got.msgType != "image" || got.body != caption {
				t.Fatalf("extractMessageContent = (%q, %q), want (image, %q)", got.msgType, got.body, caption)
			}
			if !proto.Equal(got.content.GetViewOnceMessageV2().GetMessage(), image) {
				t.Fatalf("cached content lost view-once: %v", got.content)
			}
		})
	}
}

func waitForBridgeEvent(t *testing.T, ch <-chan BridgeEvent, wantType string, timeout time.Duration) BridgeEvent {
	t.Helper()
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		select {
		case evt, ok := <-ch:
			if !ok {
				t.Fatalf("event channel closed before receiving %q", wantType)
			}
			if evt.Type == wantType {
				return evt
			}
		case <-deadline.C:
			t.Fatalf("timed out waiting for %q event", wantType)
		}
	}
}

func TestStartRestartsPairingAfterQRTimeout(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()
	bridge.pairingRetryDelay = 10 * time.Millisecond

	var attemptsMu sync.Mutex
	attempts := 0
	bridge.startPairingAttemptFn = func(attemptCtx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
		attemptsMu.Lock()
		attempts++
		n := attempts
		attemptsMu.Unlock()

		switch n {
		case 1:
			ch := make(chan whatsmeow.QRChannelItem, 2)
			ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-round-1"}
			ch <- whatsmeow.QRChannelTimeout
			close(ch)
			return ch, nil
		case 2:
			return nil, errors.New("temporary dial failure")
		case 3:
			ch := make(chan whatsmeow.QRChannelItem, 2)
			ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-round-2"}
			ch <- whatsmeow.QRChannelSuccess
			close(ch)
			return ch, nil
		default:
			t.Errorf("unexpected extra pairing attempt %d after success", n)
			ch := make(chan whatsmeow.QRChannelItem)
			close(ch)
			return ch, nil
		}
	}

	subCh, unsub := bridge.Events().Subscribe(32)
	defer unsub()

	if err := bridge.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	firstQR := waitForBridgeEvent(t, subCh, "qr", 2*time.Second)
	if got := firstQR.Data.(map[string]any)["qr"]; got != "qr-round-1" {
		t.Fatalf("first qr = %v, want qr-round-1", got)
	}
	authFail := waitForBridgeEvent(t, subCh, "auth_failure", 2*time.Second)
	if got := authFail.Data.(map[string]any)["reason"]; got != "timeout" {
		t.Fatalf("auth_failure reason = %v, want timeout", got)
	}
	secondQR := waitForBridgeEvent(t, subCh, "qr", 2*time.Second)
	if got := secondQR.Data.(map[string]any)["qr"]; got != "qr-round-2" {
		t.Fatalf("second qr = %v, want qr-round-2", got)
	}
	waitForBridgeEvent(t, subCh, "authenticated", 2*time.Second)

	bridge.pairingWG.Wait()
	attemptsMu.Lock()
	gotAttempts := attempts
	attemptsMu.Unlock()
	if gotAttempts != 3 {
		t.Fatalf("pairing attempts = %d, want 3", gotAttempts)
	}
}

func TestPermanentDisconnectEventsResetHealthAndPublishReason(t *testing.T) {
	cases := []struct {
		name       string
		event      func() any
		wantReason string
	}{
		{name: "stream_replaced", event: func() any { return &events.StreamReplaced{} }, wantReason: "stream_replaced"},
		{name: "client_outdated", event: func() any { return &events.ClientOutdated{} }, wantReason: "client_outdated"},
		{
			name:       "temporary_ban",
			event:      func() any { return &events.TemporaryBan{Code: events.TempBanBlockedByUsers, Expire: 2 * time.Hour} },
			wantReason: "temporary_ban",
		},
		{name: "cat_refresh_error", event: func() any { return &events.CATRefreshError{} }, wantReason: "cat_refresh_error"},
		{
			name:       "connect_failure",
			event:      func() any { return &events.ConnectFailure{Reason: events.ConnectFailureGeneric} },
			wantReason: "connect_failure",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
			if err != nil {
				t.Fatalf("NewWhatsmeowBridge: %v", err)
			}
			defer func() { _ = bridge.Close() }()
			bridge.mu.Lock()
			bridge.connected = true
			bridge.loggedIn = true
			bridge.readyEmitted = true
			bridge.contactsSynced = true
			bridge.syncAttemptActive = true
			bridge.syncNeedsRetry = true
			bridge.syncNeedsFull = true
			genBefore := bridge.connGen
			bridge.mu.Unlock()

			subCh, unsub := bridge.Events().Subscribe(16)
			defer unsub()

			bridge.handleEvent(tc.event())

			if health := bridge.Health(); health.Connected || health.LoggedIn || health.ContactsSynced || health.State == "ready" {
				t.Fatalf("health after %s = %+v, want disconnected and not ready", tc.name, health)
			}
			bridge.mu.RLock()
			genAfter := bridge.connGen
			readyEmitted := bridge.readyEmitted
			syncAttemptActive := bridge.syncAttemptActive
			syncNeedsRetry := bridge.syncNeedsRetry
			syncNeedsFull := bridge.syncNeedsFull
			bridge.mu.RUnlock()
			if genAfter != genBefore+1 {
				t.Fatalf("connGen after %s = %d, want %d", tc.name, genAfter, genBefore+1)
			}
			if readyEmitted || syncAttemptActive || syncNeedsRetry || syncNeedsFull {
				t.Fatalf(
					"state after %s not fully reset: readyEmitted=%v syncAttemptActive=%v syncNeedsRetry=%v syncNeedsFull=%v",
					tc.name, readyEmitted, syncAttemptActive, syncNeedsRetry, syncNeedsFull,
				)
			}

			disc := waitForBridgeEvent(t, subCh, "disconnected", 2*time.Second)
			data, ok := disc.Data.(map[string]any)
			if !ok {
				t.Fatalf("disconnected data = %T, want map[string]any", disc.Data)
			}
			if got := data["reason"]; got != tc.wantReason {
				t.Fatalf("disconnected reason = %v, want %q", got, tc.wantReason)
			}
			if tc.wantReason == "temporary_ban" {
				if got, ok := data["expireSeconds"].(int64); !ok || got != 7200 {
					t.Fatalf("temporary_ban expireSeconds = %v, want 7200", data["expireSeconds"])
				}
			}
		})
	}
}

func TestLoggedOutResetsDeviceAndRestartsPairing(t *testing.T) {
	for _, tc := range []struct {
		name           string
		preDeleteStore bool
	}{
		{name: "before_store_delete_finishes", preDeleteStore: false},
		{name: "after_store_already_deleted", preDeleteStore: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
			if err != nil {
				t.Fatalf("NewWhatsmeowBridge: %v", err)
			}
			defer func() { _ = bridge.Close() }()
			bridge.pairingRetryDelay = 10 * time.Millisecond
			bridge.fetchContactsFn = func(context.Context, bool) error { return nil }

			selfJID := types.NewJID("85291234567", types.DefaultUserServer)
			bridge.client.Store.ID = &selfJID
			bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
				Details:             []byte("details"),
				AccountSignatureKey: make([]byte, 32),
				AccountSignature:    make([]byte, 64),
				DeviceSignature:     make([]byte, 64),
			}
			if err := bridge.client.Store.Save(ctx); err != nil {
				t.Fatalf("save paired device: %v", err)
			}
			oldClient := bridge.currentClient()
			bridge.handleEvent(&events.Connected{})

			if tc.preDeleteStore {
				if err := oldClient.Store.Delete(ctx); err != nil {
					t.Fatalf("pre-delete store: %v", err)
				}
			}

			var checkedNewClient sync.Mutex
			var replacedClient bool
			bridge.startPairingAttemptFn = func(attemptCtx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
				cur := bridge.currentClient()
				if cur == nil || cur == oldClient {
					return nil, errors.New("expected fresh whatsmeow client after logout")
				}
				if cur.Store == nil || cur.Store.ID != nil || cur.Store.Deleted {
					return nil, fmt.Errorf("expected fresh unpaired store, got id=%v deleted=%v", cur.Store.ID, cur.Store.Deleted)
				}
				devs, err := bridge.container.GetAllDevices(attemptCtx)
				if err != nil {
					return nil, err
				}
				if len(devs) != 0 {
					return nil, fmt.Errorf("expected stale logged-out devices deleted, found %d", len(devs))
				}
				checkedNewClient.Lock()
				replacedClient = true
				checkedNewClient.Unlock()

				ch := make(chan whatsmeow.QRChannelItem, 2)
				ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-after-logout"}
				ch <- whatsmeow.QRChannelSuccess
				close(ch)
				return ch, nil
			}

			subCh, unsub := bridge.Events().Subscribe(32)
			defer unsub()

			bridge.handleEvent(&events.LoggedOut{
				OnConnect: false,
				Reason:    events.ConnectFailureLoggedOut,
			})

			disc := waitForBridgeEvent(t, subCh, "disconnected", 2*time.Second)
			if got := disc.Data.(map[string]any)["reason"]; got != events.ConnectFailureLoggedOut.String() {
				t.Fatalf("disconnected reason = %v, want %q", got, events.ConnectFailureLoggedOut.String())
			}
			qrEvt := waitForBridgeEvent(t, subCh, "qr", 2*time.Second)
			if got := qrEvt.Data.(map[string]any)["qr"]; got != "qr-after-logout" {
				t.Fatalf("qr after logout = %v, want qr-after-logout", got)
			}
			waitForBridgeEvent(t, subCh, "authenticated", 2*time.Second)
			bridge.pairingWG.Wait()

			checkedNewClient.Lock()
			ok := replacedClient
			checkedNewClient.Unlock()
			if !ok {
				t.Fatal("startPairingAttemptFn did not observe replaced client")
			}
			if health := bridge.Health(); health.LoggedIn || health.Connected {
				t.Fatalf("expected unpaired health after logout, got %+v", health)
			}
		})
	}
}

func TestPairingStopsOnClientOutdatedAndShutdown(t *testing.T) {
	t.Run("client_outdated_does_not_retry", func(t *testing.T) {
		ctx := context.Background()
		bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
		if err != nil {
			t.Fatalf("NewWhatsmeowBridge: %v", err)
		}
		defer func() { _ = bridge.Close() }()
		bridge.pairingRetryDelay = 10 * time.Millisecond

		var mu sync.Mutex
		attempts := 0
		bridge.startPairingAttemptFn = func(context.Context) (<-chan whatsmeow.QRChannelItem, error) {
			mu.Lock()
			attempts++
			mu.Unlock()
			ch := make(chan whatsmeow.QRChannelItem, 1)
			ch <- whatsmeow.QRChannelClientOutdated
			close(ch)
			return ch, nil
		}

		subCh, unsub := bridge.Events().Subscribe(32)
		defer unsub()

		if err := bridge.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}
		evt := waitForBridgeEvent(t, subCh, "auth_failure", 2*time.Second)
		if got := evt.Data.(map[string]any)["reason"]; got != "err-client-outdated" {
			t.Fatalf("auth_failure reason = %v, want err-client-outdated", got)
		}
		bridge.pairingWG.Wait()
		mu.Lock()
		gotAttempts := attempts
		mu.Unlock()
		if gotAttempts != 1 {
			t.Fatalf("attempts = %d, want 1", gotAttempts)
		}
	})

	t.Run("close_stops_active_pairing_loop", func(t *testing.T) {
		ctx := context.Background()
		bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
		if err != nil {
			t.Fatalf("NewWhatsmeowBridge: %v", err)
		}
		bridge.pairingRetryDelay = time.Hour

		started := make(chan struct{})
		bridge.startPairingAttemptFn = func(context.Context) (<-chan whatsmeow.QRChannelItem, error) {
			ch := make(chan whatsmeow.QRChannelItem, 1)
			ch <- whatsmeow.QRChannelTimeout
			close(ch)
			close(started)
			return ch, nil
		}

		if err := bridge.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}
		<-started
		done := make(chan error, 1)
		go func() { done <- bridge.Close() }()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("Close: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Close blocked on pairing loop")
		}
	})
}

func TestPairingRetriesAfterFailedDeviceSave(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()
	bridge.pairingRetryDelay = 10 * time.Millisecond

	var mu sync.Mutex
	attempts := 0
	var firstClient *whatsmeow.Client
	bridge.startPairingAttemptFn = func(attemptCtx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
		mu.Lock()
		attempts++
		n := attempts
		mu.Unlock()

		switch n {
		case 1:
			firstClient = bridge.currentClient()
			// Simulate whatsmeow/pair.go assigning Store.ID before Store.Save fails:
			// ID is non-nil in memory, but no device row exists in SQLite.
			unsavedJID := types.NewJID("85291234567", types.DefaultUserServer)
			firstClient.Store.ID = &unsavedJID
			ch := make(chan whatsmeow.QRChannelItem, 2)
			ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-before-save-err"}
			ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventError, Error: errors.New("failed to save device store")}
			close(ch)
			return ch, nil
		case 2:
			cur := bridge.currentClient()
			if cur == nil || cur == firstClient {
				return nil, errors.New("expected tainted client to be replaced after pair error")
			}
			if cur.Store.ID != nil {
				return nil, fmt.Errorf("expected fresh unpaired client, got ID=%v", cur.Store.ID)
			}
			ch := make(chan whatsmeow.QRChannelItem, 2)
			ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-after-save-err"}
			ch <- whatsmeow.QRChannelSuccess
			close(ch)
			return ch, nil
		default:
			t.Errorf("unexpected attempt %d", n)
			ch := make(chan whatsmeow.QRChannelItem)
			close(ch)
			return ch, nil
		}
	}

	subCh, unsub := bridge.Events().Subscribe(32)
	defer unsub()

	if err := bridge.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	firstQR := waitForBridgeEvent(t, subCh, "qr", 2*time.Second)
	if got := firstQR.Data.(map[string]any)["qr"]; got != "qr-before-save-err" {
		t.Fatalf("first qr = %v, want qr-before-save-err", got)
	}
	authFail := waitForBridgeEvent(t, subCh, "auth_failure", 2*time.Second)
	if got := authFail.Data.(map[string]any)["reason"]; got != "failed to save device store" {
		t.Fatalf("auth_failure reason = %v", got)
	}
	secondQR := waitForBridgeEvent(t, subCh, "qr", 2*time.Second)
	if got := secondQR.Data.(map[string]any)["qr"]; got != "qr-after-save-err" {
		t.Fatalf("second qr = %v, want qr-after-save-err", got)
	}
	waitForBridgeEvent(t, subCh, "authenticated", 2*time.Second)
	bridge.pairingWG.Wait()
}

func TestLoggedOutClearsPreviousAccountStateAndReplay(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, ":memory:", "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()
	bridge.pairingRetryDelay = 10 * time.Millisecond
	bridge.fetchContactsFn = func(context.Context, bool) error { return nil }

	selfJID := types.NewJID("85291234567", types.DefaultUserServer)
	bridge.client.Store.ID = &selfJID
	bridge.client.Store.Account = &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte("details"),
		AccountSignatureKey: make([]byte, 32),
		AccountSignature:    make([]byte, 64),
		DeviceSignature:     make([]byte, 64),
	}
	if err := bridge.client.Store.Save(ctx); err != nil {
		t.Fatalf("save paired device: %v", err)
	}
	bridge.handleEvent(&events.Connected{})
	oldStoreID := bridge.Health().StoreID

	// Cache a previous-account DM and publish an unseen DM event after a known cursor.
	if err := bridge.store.SaveMessage(ctx, StoredMessage{
		ID:        "old-acct-msg-1",
		ChatJID:   "85260001111@c.us",
		SenderJID: "85260001111@c.us",
		MsgType:   "chat",
		Body:      "private previous-account message",
		Timestamp: time.Now(),
		Content:   []byte("raw-content"),
	}); err != nil {
		t.Fatalf("SaveMessage: %v", err)
	}

	preSub, preUnsub := bridge.Events().Subscribe(32)
	bridge.Events().Publish(BridgeEvent{
		Type: "message",
		Data: map[string]any{"id": "cursor-anchor", "body": "seen"},
	})
	anchorEvt := waitForBridgeEvent(t, preSub, "message", 2*time.Second)
	preLogoutCursor := anchorEvt.ID
	preUnsub()

	// Unseen DM published while client was disconnected.
	bridge.Events().Publish(BridgeEvent{
		Type: "message",
		Data: map[string]any{"id": "old-acct-msg-1", "body": "private previous-account message"},
	})

	qrStarted := make(chan struct{})
	bridge.startPairingAttemptFn = func(attemptCtx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
		ch := make(chan whatsmeow.QRChannelItem, 2)
		ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "qr-new-account"}
		ch <- whatsmeow.QRChannelSuccess
		close(ch)
		close(qrStarted)
		return ch, nil
	}

	bridge.handleEvent(&events.LoggedOut{
		OnConnect: false,
		Reason:    events.ConnectFailureLoggedOut,
	})
	<-qrStarted
	bridge.pairingWG.Wait()

	if newStoreID := bridge.Health().StoreID; newStoreID == "" || newStoreID == oldStoreID {
		t.Fatalf("StoreID did not rotate after logout: old=%q new=%q", oldStoreID, newStoreID)
	}
	if _, found, err := bridge.store.GetMessage(ctx, "old-acct-msg-1"); err != nil || found {
		t.Fatalf("previous-account cached message still present after logout: found=%v err=%v", found, err)
	}

	// Reconnecting with the pre-logout cursor must not replay any previous-account DM.
	replayCh, replayUnsub := bridge.Events().SubscribeWithCursor(32, preLogoutCursor)
	defer replayUnsub()
	drainTimer := time.NewTimer(100 * time.Millisecond)
	defer drainTimer.Stop()
	for {
		select {
		case evt, ok := <-replayCh:
			if !ok {
				return
			}
			if evt.Type == "message" {
				t.Fatalf("replayed previous-account message after logout: %+v", evt)
			}
		case <-drainTimer.C:
			return
		}
	}
}

func TestRedeliveredOriginalKeepsMediaUnderEarlierCaptionEdit(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	chatJID := types.NewJID("85261115557", types.DefaultUserServer)
	sent := time.Unix(1700000000, 0)
	info := func(id types.MessageID, ts time.Time) types.MessageInfo {
		return types.MessageInfo{MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID}, ID: id, Timestamp: ts}
	}
	bridge.handleIncomingMessage(&events.Message{
		Info: info("edit-img", sent.Add(time.Minute)),
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("img-a")},
			EditedMessage: &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("new caption")}},
		}},
	})
	bridge.handleIncomingMessage(&events.Message{Info: info("img-a", sent), Message: &waE2E.Message{
		ImageMessage:       &waE2E.ImageMessage{Caption: proto.String("old caption"), MediaKey: []byte{1, 2, 3}, Mimetype: proto.String("image/jpeg")},
		MessageContextInfo: &waE2E.MessageContextInfo{MessageSecret: []byte{9, 9, 9}},
	}})

	stored, found, err := bridge.store.GetMessage(ctx, "img-a")
	if err != nil || !found {
		t.Fatalf("GetMessage = %v, %v", found, err)
	}
	content := &waE2E.Message{}
	if err := proto.Unmarshal(stored.Content, content); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	img := content.GetImageMessage()
	if content.GetMessageContextInfo() != nil {
		t.Fatalf("stored content keeps the per-message secret: %v", content.GetMessageContextInfo())
	}
	if stored.Body != "new caption" || img.GetCaption() != "new caption" || len(img.GetMediaKey()) == 0 {
		t.Fatalf("stored body %q caption %q media key %v, want the edited caption over the original media", stored.Body, img.GetCaption(), img.GetMediaKey())
	}
}

func TestRedeliveredOriginalKeepsClearedCaption(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	chatJID := types.NewJID("85261115558", types.DefaultUserServer)
	sent := time.Unix(1700000000, 0)
	info := func(id types.MessageID, ts time.Time) types.MessageInfo {
		return types.MessageInfo{MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID}, ID: id, Timestamp: ts}
	}
	original := &events.Message{Info: info("img-b", sent), Message: &waE2E.Message{
		ImageMessage: &waE2E.ImageMessage{Caption: proto.String("old caption"), MediaKey: []byte{1}},
	}}
	ch, cancel := bridge.Events().Subscribe(8)
	defer cancel()
	bridge.handleIncomingMessage(original)
	bridge.handleIncomingMessage(&events.Message{
		Info: info("edit-b", sent.Add(time.Minute)),
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("img-b")},
			EditedMessage: &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("")}},
		}},
	})
	bridge.handleIncomingMessage(original)
	stored, found, err := bridge.store.GetMessage(ctx, "img-b")
	if err != nil || !found || stored.Body != "" {
		t.Fatalf("stored = (%q, %v, %v), want the cleared caption", stored.Body, found, err)
	}
	var published []string
	for done := false; !done; {
		select {
		case evt := <-ch:
			published = append(published, evt.Type)
		case <-time.After(100 * time.Millisecond):
			done = true
		}
	}
	if strings.Join(published, ",") != "message,message_edit" {
		t.Fatalf("published %v, want the original and its edit only", published)
	}
}

func TestRedeliveredOriginalReplacesUneditedCachedBody(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	chatJID := types.NewJID("85261115559", types.DefaultUserServer)
	sent := time.Unix(1700000000, 0)
	// An older bridge cached this structured message without a readable body.
	if err := bridge.store.SaveMessage(ctx, StoredMessage{ID: "legacy-a", ChatJID: chatJID.String(), SenderJID: chatJID.String(), Timestamp: sent}); err != nil {
		t.Fatalf("SaveMessage: %v", err)
	}
	ch, cancel := bridge.Events().Subscribe(8)
	defer cancel()
	bridge.handleIncomingMessage(&events.Message{
		Info:    types.MessageInfo{MessageSource: types.MessageSource{Chat: chatJID, Sender: chatJID}, ID: "legacy-a", Timestamp: sent},
		Message: &waE2E.Message{Conversation: proto.String("A")},
	})
	stored, found, err := bridge.store.GetMessage(ctx, "legacy-a")
	if err != nil || !found || stored.Body != "A" || stored.Edited {
		t.Fatalf("stored = (%q, edited %v, %v, %v), want %q unedited", stored.Body, stored.Edited, found, err, "A")
	}
	select {
	case evt := <-ch:
		if evt.Type != "message" {
			t.Fatalf("published %q, want message", evt.Type)
		}
	case <-time.After(time.Second):
		t.Fatal("redelivered message with an unedited cached body was not published")
	}
}

func TestSendPollSavesOptionsBeforeSending(t *testing.T) {
	bridge := newLoggedInTestBridge(t, context.Background())
	sends := 0
	bridge.sendMessageFn = func(_ context.Context, _ types.JID, _ *waE2E.Message, extra ...whatsmeow.SendRequestExtra) (string, error) {
		sends++
		if len(extra) != 1 || extra[0].ID == "" {
			t.Fatalf("poll sent without a pre-generated ID: %+v", extra)
		}
		options, found, err := bridge.store.GetPollOptions(context.Background(), string(extra[0].ID))
		if err != nil || !found || strings.Join(options, ",") != "a,b" {
			t.Fatalf("options at send time = (%v, %v, %v), want a,b already saved", options, found, err)
		}
		return string(extra[0].ID), nil
	}
	pollID, err := bridge.SendPoll(context.Background(), "85261115556@c.us", "q", []string{"a", "b"}, false)
	if err != nil || pollID == "" || sends != 1 {
		t.Fatalf("SendPoll = (%q, %v) after %d sends, want one send and its ID", pollID, err, sends)
	}
}

func TestSendPollSendsNothingWhenOptionsCannotBeSaved(t *testing.T) {
	bridge := newLoggedInTestBridge(t, context.Background())
	if _, err := bridge.store.db.Exec("DROP TABLE bridge_polls"); err != nil {
		t.Fatalf("drop poll table: %v", err)
	}
	bridge.sendMessageFn = func(_ context.Context, _ types.JID, _ *waE2E.Message, _ ...whatsmeow.SendRequestExtra) (string, error) {
		t.Fatal("poll sent although its options could not be saved")
		return "", nil
	}
	if pollID, err := bridge.SendPoll(context.Background(), "85261115556@c.us", "q", []string{"a", "b"}, false); err == nil {
		t.Fatalf("SendPoll = %q with nil error, want an error when options are not saved", pollID)
	}
}

func TestSendPollForgetsOptionsOfAPollThatFailedToSend(t *testing.T) {
	ctx := context.Background()
	bridge := newLoggedInTestBridge(t, ctx)
	var attempted string
	bridge.sendMessageFn = func(_ context.Context, _ types.JID, _ *waE2E.Message, extra ...whatsmeow.SendRequestExtra) (string, error) {
		attempted = string(extra[0].ID)
		return "", errors.New("websocket closed")
	}
	if _, err := bridge.SendPoll(ctx, "85261115556@c.us", "q", []string{"a", "b"}, false); err == nil {
		t.Fatal("SendPoll succeeded although the send failed")
	}
	if _, found, err := bridge.store.GetPollOptions(ctx, attempted); err != nil || found {
		t.Fatalf("options of unsent poll %q still stored (found=%v, err=%v); they would push a delivered poll out of retention", attempted, found, err)
	}
}

func TestSendPollKeepsOptionsOfAPollThatMayHaveBeenDelivered(t *testing.T) {
	for _, sendErr := range []error{whatsmeow.ErrMessageTimedOut, context.DeadlineExceeded, context.Canceled} {
		ctx := context.Background()
		bridge := newLoggedInTestBridge(t, ctx)
		var attempted string
		bridge.sendMessageFn = func(_ context.Context, _ types.JID, _ *waE2E.Message, extra ...whatsmeow.SendRequestExtra) (string, error) {
			attempted = string(extra[0].ID)
			return "", fmt.Errorf("send: %w", sendErr)
		}
		if _, err := bridge.SendPoll(ctx, "85261115556@c.us", "q", []string{"a", "b"}, false); err == nil {
			t.Fatalf("SendPoll succeeded although the send returned %v", sendErr)
		}
		if options, found, err := bridge.store.GetPollOptions(ctx, attempted); err != nil || !found || strings.Join(options, ",") != "a,b" {
			t.Fatalf("after %v, options = (%v, %v, %v); a poll WhatsApp may have delivered must keep its options so votes decode", sendErr, options, found, err)
		}
	}
}

func TestSendPollRejectsASendUnderAnotherID(t *testing.T) {
	bridge := newLoggedInTestBridge(t, context.Background())
	bridge.sendMessageFn = func(_ context.Context, _ types.JID, _ *waE2E.Message, _ ...whatsmeow.SendRequestExtra) (string, error) {
		return "other-id", nil
	}
	if pollID, err := bridge.SendPoll(context.Background(), "85261115556@c.us", "q", []string{"a", "b"}, false); err == nil {
		t.Fatalf("SendPoll = %q with nil error, want an error when the poll was sent without its saved options' ID", pollID)
	}
}

type blockingContactStore struct {
	store.ContactStore
	started chan struct{}
	release chan struct{}
	mu      sync.Mutex
	calls   int
}

func (s *blockingContactStore) PutContactName(ctx context.Context, user types.JID, fullName, firstName string) error {
	s.mu.Lock()
	s.calls++
	first := s.calls == 1
	s.mu.Unlock()
	if first {
		close(s.started)
		<-s.release
	}
	return s.ContactStore.PutContactName(ctx, user, fullName, firstName)
}

func TestWatchParentStdinSignalsOnEOF(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r, w := io.Pipe()
	fired := make(chan struct{}, 1)
	done := watchParentStdin(ctx, r, func() { fired <- struct{}{} })
	select {
	case <-fired:
		t.Fatal("stdin EOF callback fired while the pipe was still open")
	case <-time.After(50 * time.Millisecond):
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close pipe writer: %v", err)
	}
	select {
	case <-fired:
	case <-time.After(time.Second):
		t.Fatal("stdin EOF callback did not fire after the writer closed")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watchParentStdin did not finish after EOF")
	}
}

func TestWatchParentStdinIgnoresEOFAfterCancelAndNilReader(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	r, w := io.Pipe()
	fired := make(chan struct{}, 1)
	cancel()
	done := watchParentStdin(ctx, r, func() { fired <- struct{}{} })
	_ = w.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watchParentStdin did not finish after EOF with a cancelled context")
	}
	select {
	case <-fired:
		t.Fatal("stdin EOF callback fired after the context was cancelled")
	default:
	}
	nilFired := false
	nilDone := watchParentStdin(context.Background(), nil, func() { nilFired = true })
	select {
	case <-nilDone:
	case <-time.After(time.Second):
		t.Fatal("watchParentStdin(nil) did not return a closed channel")
	}
	if nilFired {
		t.Fatal("watchParentStdin(nil) must not call onEOF")
	}
}

func TestCloseInternalDrainsInFlightClientEvents(t *testing.T) {
	st := newLoggedInTestBridge(t, context.Background())
	cli := st.currentClient()
	blocking := &blockingContactStore{
		ContactStore: cli.Store.Contacts,
		started:      make(chan struct{}),
		release:      make(chan struct{}),
	}
	cli.Store.Contacts = blocking
	lidJID := types.NewJID("555000778", types.HiddenUserServer)
	evt := &events.AppState{
		Index: []string{appstate.IndexLIDContact, lidJID.String()},
		SyncActionValue: &waSyncAction.SyncActionValue{
			LidContactAction: &waSyncAction.LidContactAction{
				FullName:  proto.String("In Flight"),
				FirstName: proto.String("In Flight"),
			},
		},
	}
	go st.dispatchClientEvent(cli, evt)
	select {
	case <-blocking.started:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight client event did not start")
	}
	closeDone := make(chan error, 1)
	go func() { closeDone <- st.Close() }()
	deadline := time.Now().Add(2 * time.Second)
	for {
		st.mu.RLock()
		closing := st.closing
		st.mu.RUnlock()
		if closing {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("closing flag was not set")
		}
		time.Sleep(time.Millisecond)
	}
	st.dispatchClientEvent(cli, evt)
	select {
	case err := <-closeDone:
		t.Fatalf("Close returned %v while a client event was still in flight", err)
	case <-time.After(100 * time.Millisecond):
	}
	st.store.stmtsMu.Lock()
	storeClosed := st.store.closed
	st.store.stmtsMu.Unlock()
	if storeClosed {
		t.Fatal("store closed before the in-flight event finished")
	}
	close(blocking.release)
	select {
	case err := <-closeDone:
		if err != nil {
			t.Fatalf("Close: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not finish after the event drained")
	}
	blocking.mu.Lock()
	calls := blocking.calls
	blocking.mu.Unlock()
	if calls != 1 {
		t.Fatalf("contact store called %d times, want 1; events dispatched after closing must be ignored", calls)
	}
}
