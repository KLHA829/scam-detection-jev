package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	_ "modernc.org/sqlite"
)

const (
	defaultSyncRetryDelay         = 2 * time.Second
	maxSyncAttempts               = 5
	defaultPairingRetryDelay      = 2 * time.Second
	maxPairingRetryDelay          = 30 * time.Second
	maxArchiveTransitionsPerChat  = 64
	metaKeyContactImportRevision  = "lid_contact_import_revision"
	lidContactImportRevision      = "1"
	incrementalContactSyncTimeout = 30 * time.Second
	fullContactSyncTimeout        = 2 * time.Minute
)

type putArchiveTransition struct {
	prevFound    bool
	prevArchived bool
	archived     bool
}

type archiveTrackingChatSettings struct {
	store.ChatSettingsStore
	onPutArchived   func(chatID string, prevFound, prevArchived, newArchived bool)
	getArchiveState func(ctx context.Context, chatID string) (bool, bool, error)
	putArchiveState func(ctx context.Context, chatID string, archived bool) error
}

func (w *archiveTrackingChatSettings) PutArchived(ctx context.Context, chat types.JID, archived bool) error {
	chatID := canonicalJID(chat)
	var prevFound bool
	var prevArchived bool
	if w.getArchiveState != nil && chatID != "" {
		prev, found, err := w.getArchiveState(ctx, chatID)
		if err != nil {
			return err
		}
		prevFound = found
		prevArchived = prev
	}
	if !prevFound {
		if settings, err := w.ChatSettingsStore.GetChatSettings(ctx, chat); err == nil && settings.Found && settings.Archived {
			prevFound = true
			prevArchived = true
		}
	}
	if err := w.ChatSettingsStore.PutArchived(ctx, chat, archived); err != nil {
		return err
	}
	if w.onPutArchived != nil && chatID != "" {
		w.onPutArchived(chatID, prevFound, prevArchived, archived)
	}
	if w.putArchiveState != nil && chatID != "" {
		if err := w.putArchiveState(ctx, chatID, archived); err != nil {
			return err
		}
	}
	return nil
}

type contactWriteObserver struct {
	store.ContactStore
	onError           func(error)
	onBulkContactSync func(context.Context, []store.ContactEntry)
	mu                sync.Mutex
	attemptID         uint64
	err               error
	errID             uint64
}

func (w *contactWriteObserver) beginAttempt() (uint64, bool) {
	w.mu.Lock()
	hasPriorErr := w.err != nil
	w.attemptID++
	id := w.attemptID
	w.mu.Unlock()
	return id, hasPriorErr
}

func (w *contactWriteObserver) clearPriorErr(attemptID uint64) {
	w.mu.Lock()
	if w.err != nil && w.errID < attemptID {
		w.err = nil
		w.errID = 0
	}
	w.mu.Unlock()
}

func (w *contactWriteObserver) record(err error) {
	if err == nil {
		return
	}
	w.mu.Lock()
	notify := w.err == nil || w.errID != w.attemptID
	if notify {
		w.err = err
		w.errID = w.attemptID
	}
	w.mu.Unlock()
	if notify && w.onError != nil {
		w.onError(err)
	}
}

func (w *contactWriteObserver) PutContactName(ctx context.Context, user types.JID, fullName, firstName string) error {
	err := w.ContactStore.PutContactName(ctx, user, fullName, firstName)
	w.record(err)
	return err
}

func (w *contactWriteObserver) PutAllContactNames(ctx context.Context, contacts []store.ContactEntry) error {
	err := w.ContactStore.PutAllContactNames(ctx, contacts)
	w.record(err)
	if err == nil && w.onBulkContactSync != nil {
		w.onBulkContactSync(ctx, contacts)
	}
	return err
}

func (w *contactWriteObserver) takeErrForAttempt(attemptID uint64) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.err == nil || w.errID != attemptID {
		return nil
	}
	err := w.err
	w.err = nil
	w.errID = 0
	return err
}

type WhatsmeowBridge struct {
	db                    *sql.DB
	container             *sqlstore.Container
	store                 *BridgeStore
	storeID               string
	rawChatSettings       store.ChatSettingsStore
	client                *whatsmeow.Client
	hub                   *EventHub
	log                   waLog.Logger
	ctx                   context.Context
	cancel                context.CancelFunc
	fetchContactsFn       func(ctx context.Context, fullSync bool) error
	sendMessageFn         func(ctx context.Context, to types.JID, msg *waE2E.Message, extra ...whatsmeow.SendRequestExtra) (string, error)
	startPairingAttemptFn func(ctx context.Context) (<-chan whatsmeow.QRChannelItem, error)
	resetClientFn         func(ctx context.Context, resetAccountState bool) error
	contactFetchMu        sync.Mutex
	contactWritesMu       sync.RWMutex
	contactWrites         *contactWriteObserver
	syncRetryDelay        time.Duration
	pairingRetryDelay     time.Duration
	onSyncAttemptDone     func(gen uint64, fullSync bool, err error)
	syncRetryWake         chan struct{}
	pairingOpMu           sync.RWMutex
	pairingWG             sync.WaitGroup
	syncWG                sync.WaitGroup
	eventWG               sync.WaitGroup
	reconnectWG           sync.WaitGroup
	closeOnce             sync.Once
	closeErr              error

	mu                  sync.RWMutex
	lifecycleStop       func() bool
	closing             bool
	restartingClient    *whatsmeow.Client
	connected           bool
	loggedIn            bool
	readyEmitted        bool
	sessionID           string
	contactsSynced      bool
	connGen             uint64
	syncEpoch           uint64
	syncAttemptActive   bool
	bridgeFetchInFlight bool
	syncNeedsRetry      bool
	syncNeedsFull       bool
	pairingGen          uint64
	pairingCancel       context.CancelFunc

	archiveMu          sync.Mutex
	putArchiveQueue    map[string][]putArchiveTransition
	archiveSyncPending map[string]bool
}

func ensurePrivateSQLiteFile(dbPath string) error {
	if dbPath == "" || dbPath == ":memory:" || strings.HasPrefix(dbPath, "file:") {
		return nil
	}
	dir := filepath.Dir(dbPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create sqlite dir %q: %w", dir, err)
		}
	}
	f, err := os.OpenFile(dbPath, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return fmt.Errorf("create private sqlite file %q: %w", dbPath, err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close sqlite file %q: %w", dbPath, err)
	}
	_ = os.Chmod(dbPath, 0o600)
	return nil
}

func chmodSQLiteSidecars(dbPath string) {
	if dbPath == "" || dbPath == ":memory:" || strings.HasPrefix(dbPath, "file:") {
		return
	}
	_ = os.Chmod(dbPath, 0o600)
	_ = os.Chmod(dbPath+"-wal", 0o600)
	_ = os.Chmod(dbPath+"-shm", 0o600)
}

const bridgeSQLiteDefaultSynchronous = "FULL"

// bridgeSQLiteSynchronous is always "FULL" in production binaries; unit tests
// override it once in TestMain before m.Run() to avoid fsync stalls in t.TempDir.
var bridgeSQLiteSynchronous = bridgeSQLiteDefaultSynchronous

func sqliteBridgeDSN(dbPath string) string {
	return sqliteBridgeDSNWithSync(dbPath, bridgeSQLiteDefaultSynchronous)
}

func sqliteBridgeDSNWithSync(dbPath, syncMode string) string {
	pragmas := []string{
		"foreign_keys(1)",
		"journal_mode(WAL)",
		"busy_timeout(5000)",
		"cache_size(-1024)",
		"mmap_size(0)",
		"journal_size_limit(4194304)",
		"temp_store(FILE)",
		"synchronous(" + syncMode + ")",
	}
	base := dbPath
	fragment := ""
	if i := strings.IndexByte(dbPath, '#'); i >= 0 {
		base = dbPath[:i]
		fragment = dbPath[i:]
	}
	sep := "?"
	if strings.Contains(base, "?") {
		sep = "&"
		if strings.HasSuffix(base, "?") || strings.HasSuffix(base, "&") {
			sep = ""
		}
	}
	var b strings.Builder
	b.WriteString(base)
	b.WriteString(sep)
	for i, pragma := range pragmas {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString("_pragma=")
		b.WriteString(pragma)
	}
	b.WriteString(fragment)
	return b.String()
}

func openBridgeSQLite(ctx context.Context, dbPath string) (*sql.DB, error) {
	return openBridgeSQLiteWithSync(ctx, dbPath, bridgeSQLiteSynchronous)
}

func openBridgeSQLiteWithSync(ctx context.Context, dbPath, syncMode string) (*sql.DB, error) {
	if err := ensurePrivateSQLiteFile(dbPath); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", sqliteBridgeDSNWithSync(dbPath, syncMode))
	if err != nil {
		return nil, fmt.Errorf("open sqlite %q: %w", dbPath, err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, fmt.Sprintf(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -1024; PRAGMA mmap_size = 0; PRAGMA journal_size_limit = 4194304; PRAGMA temp_store = FILE; PRAGMA synchronous = %s;`, syncMode)); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("configure sqlite pragmas: %w", err)
	}
	chmodSQLiteSidecars(dbPath)
	return db, nil
}

func NewWhatsmeowBridge(ctx context.Context, dbPath, logLevel string) (*WhatsmeowBridge, error) {
	logger := waLog.Stdout("wa-bridge", logLevel, false)
	db, err := openBridgeSQLite(ctx, dbPath)
	if err != nil {
		return nil, err
	}
	container := sqlstore.NewWithDB(db, "sqlite3", logger.Sub("db"))
	if err := container.Upgrade(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("upgrade whatsmeow sqlite schema: %w", err)
	}
	bridgeStore, err := NewBridgeStore(ctx, db)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	deviceStore, err := container.GetFirstDevice(ctx)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("load whatsmeow device: %w", err)
	}
	storeID, err := bridgeStore.StoreID(ctx)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	chmodSQLiteSidecars(dbPath)
	hub := NewEventHub()
	if err := hub.SetJournal(ctx, bridgeStore); err != nil {
		_ = db.Close()
		return nil, err
	}

	bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
	bridge := &WhatsmeowBridge{
		db:                 db,
		container:          container,
		store:              bridgeStore,
		storeID:            storeID,
		hub:                hub,
		log:                logger,
		ctx:                bridgeCtx,
		cancel:             bridgeCancel,
		syncRetryDelay:     defaultSyncRetryDelay,
		pairingRetryDelay:  defaultPairingRetryDelay,
		syncRetryWake:      make(chan struct{}, 1),
		putArchiveQueue:    make(map[string][]putArchiveTransition),
		archiveSyncPending: make(map[string]bool),
	}
	bridge.client = bridge.newWhatsmeowClient(deviceStore)
	bridge.ensureContactWritesWrapped()
	bridge.ensureChatSettingsWrapped()
	bridge.fetchContactsFn = bridge.fetchContactAppState
	bridge.sendMessageFn = func(ctx context.Context, to types.JID, msg *waE2E.Message, extra ...whatsmeow.SendRequestExtra) (string, error) {
		if err := bridge.ensureLoggedIn(ctx); err != nil {
			return "", err
		}
		cli := bridge.currentClient()
		if cli == nil {
			return "", errNotReady
		}
		resp, err := cli.SendMessage(ctx, to, msg, extra...)
		return string(resp.ID), err
	}
	bridge.startPairingAttemptFn = bridge.startPairingAttempt
	bridge.resetClientFn = bridge.resetClientForPairing
	return bridge, nil
}

func (b *WhatsmeowBridge) currentClient() *whatsmeow.Client {
	b.mu.RLock()
	cli := b.client
	b.mu.RUnlock()
	return cli
}

func (b *WhatsmeowBridge) newWhatsmeowClient(deviceStore *store.Device) *whatsmeow.Client {
	cli := whatsmeow.NewClient(deviceStore, b.log.Sub("client"))
	cli.EmitAppStateEventsOnFullSync = true
	cli.ManualHistorySyncDownload = true
	// whatsmeow answers stream error 515 with one connect attempt and stays silent when it
	// fails, so startStreamRestart handles ManualLoginReconnect with retries instead.
	cli.DisableLoginAutoReconnect = true
	b.attachClientEventHandler(cli)
	return cli
}

func (b *WhatsmeowBridge) attachClientEventHandler(cli *whatsmeow.Client) {
	cli.AddEventHandler(func(rawEvt any) {
		b.dispatchClientEvent(cli, rawEvt)
	})
}

func (b *WhatsmeowBridge) dispatchClientEvent(cli *whatsmeow.Client, rawEvt any) {
	b.mu.RLock()
	if b.closing || b.client != cli {
		b.mu.RUnlock()
		return
	}
	b.eventWG.Add(1)
	b.mu.RUnlock()
	defer b.eventWG.Done()
	b.handleEventForClient(cli, rawEvt)
}

func (b *WhatsmeowBridge) shouldForceFullContactImport(ctx context.Context, requestedFullSync bool) (bool, error) {
	if requestedFullSync {
		return true, nil
	}
	if b.store == nil {
		return false, nil
	}
	rev, found, err := b.store.GetMeta(ctx, metaKeyContactImportRevision)
	if err != nil {
		return false, err
	}
	return !found || rev != lidContactImportRevision, nil
}

// fetchContactAppState uses whatsmeow's locked fetch-and-apply path. Full-sync
// app-state events stay enabled so lid_contact rows reach handleEvent instead
// of being dropped by whatsmeow's legacy contact dispatcher; contactWriteObserver
// surfaces both legacy and lid_contact write failures so failed imports stay
// fail-closed, bounded by syncContacts retries, and do not mark revision complete.
func (b *WhatsmeowBridge) fetchContactAppState(ctx context.Context, fullSync bool) error {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil {
		return errNotReady
	}
	b.ensureContactWritesWrapped()
	b.contactFetchMu.Lock()
	defer b.contactFetchMu.Unlock()

	var err error
	fullSync, err = b.shouldForceFullContactImport(ctx, fullSync)
	if err != nil {
		return err
	}
	contactWrites := b.contactWritesSnapshot()
	var attemptID uint64
	var hasPriorErr bool
	if contactWrites != nil {
		attemptID, hasPriorErr = contactWrites.beginAttempt()
		if hasPriorErr {
			fullSync = true
		}
	}
	fetchErr := cli.FetchAppState(ctx, appstate.WAPatchCriticalUnblockLow, fullSync, false)
	var writeErr error
	if contactWrites != nil {
		writeErr = contactWrites.takeErrForAttempt(attemptID)
	}
	if fetchErr != nil {
		return fmt.Errorf("fetch contact app state: %w", fetchErr)
	}
	if writeErr != nil {
		return fmt.Errorf("write contact app state: %w", writeErr)
	}
	if contactWrites != nil && fullSync {
		contactWrites.clearPriorErr(attemptID)
	}
	if b.store != nil {
		if err := b.store.SetMeta(ctx, metaKeyContactImportRevision, lidContactImportRevision); err != nil {
			return fmt.Errorf("persist contact import revision: %w", err)
		}
	}
	if b.db != nil {
		_, _ = b.db.ExecContext(ctx, "PRAGMA shrink_memory;")
	}
	return nil
}

func (b *WhatsmeowBridge) pairingBaseDelay() time.Duration {
	if b.pairingRetryDelay > 0 {
		return b.pairingRetryDelay
	}
	return defaultPairingRetryDelay
}

func (b *WhatsmeowBridge) hasStoredSession(ctx context.Context) bool {
	b.mu.RLock()
	cli := b.client
	loggedIn := b.loggedIn
	b.mu.RUnlock()
	if loggedIn {
		return true
	}
	if cli == nil || cli.Store == nil || cli.Store.Deleted || cli.Store.ID == nil {
		return false
	}
	if b.container != nil {
		dev, err := b.container.GetDevice(ctx, *cli.Store.ID)
		return err == nil && dev != nil
	}
	return true
}

func (b *WhatsmeowBridge) isClientDeleted() bool {
	cli := b.currentClient()
	return cli != nil && cli.Store != nil && cli.Store.Deleted
}

func (b *WhatsmeowBridge) beginPairingLoop(parentCtx context.Context) (context.Context, context.CancelFunc, func() bool, uint64, bool) {
	baseCtx := b.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if baseCtx.Err() != nil {
		return nil, nil, nil, 0, false
	}
	if b.pairingCancel != nil {
		b.pairingCancel()
	}
	b.pairingGen++
	gen := b.pairingGen
	loopCtx, loopCancel := context.WithCancel(baseCtx)
	var stopAfter func() bool
	if parentCtx != nil {
		stopAfter = context.AfterFunc(parentCtx, loopCancel)
	}
	b.pairingCancel = loopCancel
	return loopCtx, loopCancel, stopAfter, gen, true
}

func (b *WhatsmeowBridge) finishPairingLoop(gen uint64, loopCancel context.CancelFunc, stopAfter func() bool) {
	if stopAfter != nil {
		stopAfter()
	}
	if loopCancel != nil {
		loopCancel()
	}
	b.mu.Lock()
	if b.pairingGen == gen {
		b.pairingCancel = nil
	}
	b.mu.Unlock()
}

func (b *WhatsmeowBridge) startPairingAttempt(ctx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil {
		return nil, errNotReady
	}
	if cli.Store.Deleted {
		return nil, store.ErrDeviceDeleted
	}
	cli.Disconnect()
	qrChan, err := cli.GetQRChannel(ctx)
	if err != nil {
		return nil, fmt.Errorf("get qr channel: %w", err)
	}
	connectCtx := b.ctx
	if connectCtx == nil {
		connectCtx = context.Background()
	}
	if err := cli.ConnectContext(connectCtx); err != nil {
		cli.RemoveEventHandlers()
		b.attachClientEventHandler(cli)
		return nil, fmt.Errorf("connect whatsmeow: %w", err)
	}
	return qrChan, nil
}

func (b *WhatsmeowBridge) resetClientForPairing(ctx context.Context, resetAccountState bool) error {
	oldCli := b.currentClient()
	if oldCli != nil {
		oldCli.RemoveEventHandlers()
		oldCli.Disconnect()
	}
	if resetAccountState {
		var newStoreID string
		if b.store != nil {
			var err error
			newStoreID, err = b.store.ResetAccountState(ctx)
			if err != nil {
				return fmt.Errorf("reset bridge account state: %w", err)
			}
		}
		if b.hub != nil {
			if err := b.hub.ResetForNewSession(ctx); err != nil {
				return fmt.Errorf("reset event hub for new session: %w", err)
			}
		}
		if newStoreID != "" {
			b.mu.Lock()
			b.storeID = newStoreID
			b.mu.Unlock()
		}
	}
	if b.container == nil {
		return nil
	}
	devices, err := b.container.GetAllDevices(ctx)
	if err != nil {
		return fmt.Errorf("list whatsmeow devices for re-pairing: %w", err)
	}
	for _, dev := range devices {
		if dev != nil && dev.ID != nil {
			if err := b.container.DeleteDevice(ctx, dev); err != nil {
				return fmt.Errorf("delete logged-out whatsmeow device: %w", err)
			}
		}
	}
	deviceStore := b.container.NewDevice()
	newCli := b.newWhatsmeowClient(deviceStore)
	b.mu.Lock()
	b.client = newCli
	b.connected = false
	b.loggedIn = false
	b.readyEmitted = false
	b.contactsSynced = false
	b.syncAttemptActive = false
	b.syncNeedsRetry = false
	b.syncNeedsFull = false
	b.mu.Unlock()
	b.contactWritesMu.Lock()
	b.contactWrites = nil
	b.contactWritesMu.Unlock()
	b.archiveMu.Lock()
	b.rawChatSettings = nil
	if resetAccountState {
		b.putArchiveQueue = make(map[string][]putArchiveTransition)
		b.archiveSyncPending = make(map[string]bool)
	}
	b.archiveMu.Unlock()
	b.ensureContactWritesWrapped()
	b.ensureChatSettingsWrapped()
	return nil
}

func (b *WhatsmeowBridge) restartPairingAfterLogout() {
	if b.startPairingAttemptFn == nil {
		return
	}
	loopCtx, loopCancel, stopAfter, gen, ok := b.beginPairingLoop(nil)
	if !ok {
		return
	}
	b.pairingWG.Add(1)
	go b.runPairingLoop(loopCtx, loopCancel, stopAfter, gen, nil, true, true)
}

func (b *WhatsmeowBridge) sleepPairingBackoff(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (b *WhatsmeowBridge) runPairingLoop(
	loopCtx context.Context,
	loopCancel context.CancelFunc,
	stopAfter func() bool,
	gen uint64,
	qrChan <-chan whatsmeow.QRChannelItem,
	resetFirst bool,
	resetAccountState bool,
) {
	defer b.pairingWG.Done()
	defer b.finishPairingLoop(gen, loopCancel, stopAfter)

	baseDelay := b.pairingBaseDelay()
	backoff := baseDelay
	maxDelay := maxPairingRetryDelay
	if baseDelay > maxDelay {
		maxDelay = baseDelay
	}

	for loopCtx.Err() == nil {
		if qrChan == nil {
			b.pairingOpMu.Lock()
			if loopCtx.Err() != nil {
				b.pairingOpMu.Unlock()
				return
			}
			var err error
			if resetFirst && b.resetClientFn != nil {
				err = b.resetClientFn(loopCtx, resetAccountState)
				if err == nil {
					resetFirst = false
					resetAccountState = false
				}
			}
			if err == nil {
				if b.hasStoredSession(loopCtx) {
					b.pairingOpMu.Unlock()
					return
				}
				qrChan, err = b.startPairingAttemptFn(loopCtx)
			}
			b.pairingOpMu.Unlock()

			if err != nil {
				if errors.Is(err, whatsmeow.ErrQRStoreContainsID) {
					if b.hasStoredSession(loopCtx) {
						return
					}
					resetFirst = true
				}
				if errors.Is(err, store.ErrDeviceDeleted) {
					resetFirst = true
				}
				if loopCtx.Err() != nil {
					return
				}
				if b.log != nil {
					b.log.Warnf("pairing restart attempt failed, retrying in %v: %v", backoff, err)
				}
				if !b.sleepPairingBackoff(loopCtx, backoff) {
					return
				}
				backoff *= 2
				if backoff > maxDelay {
					backoff = maxDelay
				}
				continue
			}
		}

		sawCode := false
		shouldStop := false
	drain:
		for {
			select {
			case <-loopCtx.Done():
				return
			case item, ok := <-qrChan:
				if !ok {
					break drain
				}
				switch item.Event {
				case whatsmeow.QRChannelEventCode:
					sawCode = true
					b.hub.Publish(BridgeEvent{
						Type: "qr",
						Data: map[string]any{"qr": item.Code},
					})
				case whatsmeow.QRChannelSuccess.Event:
					shouldStop = true
					b.hub.Publish(BridgeEvent{Type: "authenticated"})
				case whatsmeow.QRChannelClientOutdated.Event:
					shouldStop = true
					b.hub.Publish(BridgeEvent{
						Type: "auth_failure",
						Data: map[string]any{"reason": item.Event},
					})
				case whatsmeow.QRChannelTimeout.Event, whatsmeow.QRChannelScannedWithoutMultidevice.Event:
					b.hub.Publish(BridgeEvent{
						Type: "auth_failure",
						Data: map[string]any{"reason": item.Event},
					})
				case whatsmeow.QRChannelEventError:
					// Pairing errors (e.g. failed Store.Save) can leave cli.Store.ID set
					// in memory without a persisted device; reset to a clean device before retrying.
					resetFirst = true
					reason := item.Event
					if item.Error != nil {
						reason = item.Error.Error()
					}
					b.hub.Publish(BridgeEvent{
						Type: "auth_failure",
						Data: map[string]any{"reason": reason},
					})
				case whatsmeow.QRChannelErrUnexpectedEvent.Event:
					if b.hasStoredSession(loopCtx) {
						shouldStop = true
					} else if b.isClientDeleted() {
						resetFirst = true
					} else {
						b.hub.Publish(BridgeEvent{
							Type: "auth_failure",
							Data: map[string]any{"reason": item.Event},
						})
					}
				}
			}
		}

		qrChan = nil
		if loopCtx.Err() != nil || shouldStop || (!resetFirst && b.hasStoredSession(loopCtx)) {
			return
		}
		if sawCode {
			backoff = baseDelay
		}
		if !b.sleepPairingBackoff(loopCtx, backoff) {
			return
		}
		if !sawCode {
			backoff *= 2
			if backoff > maxDelay {
				backoff = maxDelay
			}
		}
	}
}

func (b *WhatsmeowBridge) connectionContext(parent context.Context) (context.Context, context.CancelFunc) {
	if parent == nil {
		base := b.ctx
		if base == nil {
			base = context.Background()
		}
		return base, func() {}
	}
	ctx, cancel := context.WithCancel(parent)
	if base := b.ctx; base != nil && base != parent {
		context.AfterFunc(base, cancel)
	}
	return ctx, cancel
}

func (b *WhatsmeowBridge) bindLifecycleContext(ctx context.Context) {
	if ctx == nil || b.cancel == nil {
		return
	}
	if ctx.Err() != nil {
		b.cancel()
		return
	}
	stop := context.AfterFunc(ctx, b.cancel)
	b.mu.Lock()
	prior := b.lifecycleStop
	b.lifecycleStop = stop
	b.mu.Unlock()
	if prior != nil {
		prior()
	}
}

func (b *WhatsmeowBridge) Start(ctx context.Context) error {
	b.bindLifecycleContext(ctx)
	cli := b.currentClient()
	if cli == nil || cli.Store == nil {
		return errNotReady
	}
	if cli.Store.ID == nil {
		loopCtx, loopCancel, stopAfter, gen, ok := b.beginPairingLoop(ctx)
		if !ok {
			if b.ctx != nil {
				return b.ctx.Err()
			}
			return context.Canceled
		}
		b.pairingOpMu.Lock()
		qrChan, err := b.startPairingAttemptFn(loopCtx)
		b.pairingOpMu.Unlock()
		if err != nil {
			b.finishPairingLoop(gen, loopCancel, stopAfter)
			return err
		}
		b.pairingWG.Add(1)
		go b.runPairingLoop(loopCtx, loopCancel, stopAfter, gen, qrChan, false, false)
		return nil
	}
	connectCtx, cancelConnect := b.connectionContext(ctx)
	if err := cli.ConnectContext(connectCtx); err != nil {
		cancelConnect()
		return fmt.Errorf("connect whatsmeow: %w", err)
	}
	return nil
}

func (b *WhatsmeowBridge) Close() error {
	b.closeOnce.Do(func() {
		b.closeErr = b.closeInternal()
	})
	return b.closeErr
}

func (b *WhatsmeowBridge) closeInternal() error {
	b.mu.Lock()
	b.closing = true
	stopLifecycle := b.lifecycleStop
	b.lifecycleStop = nil
	b.mu.Unlock()
	if stopLifecycle != nil {
		stopLifecycle()
	}
	if b.cancel != nil {
		b.cancel()
	}
	if cli := b.currentClient(); cli != nil {
		// Drain callbacks before certifying the final journal sequence.
		cli.RemoveEventHandlers()
		cli.Disconnect()
	}
	b.pairingWG.Wait()
	b.syncWG.Wait()
	b.eventWG.Wait()
	b.reconnectWG.Wait()
	var journalErr error
	if b.hub != nil {
		ctx, cancel := context.WithTimeout(context.Background(), journalTimeout)
		journalErr = b.hub.CloseJournal(ctx)
		cancel()
		b.hub.Close()
	}
	var storeErr error
	if b.store != nil {
		storeErr = b.store.Close()
	}
	if b.db != nil {
		return errors.Join(journalErr, storeErr, b.db.Close())
	}
	return errors.Join(journalErr, storeErr)
}

func (b *WhatsmeowBridge) startSyncContacts(ctx context.Context, gen uint64) {
	b.mu.Lock()
	if b.closing {
		b.mu.Unlock()
		return
	}
	b.syncWG.Add(1)
	b.mu.Unlock()
	go func() {
		defer b.syncWG.Done()
		b.syncContacts(ctx, gen)
	}()
}

func (b *WhatsmeowBridge) markContactsSyncedForGen(gen uint64) {
	b.mu.Lock()
	if b.connected && b.loggedIn && b.connGen == gen {
		b.contactsSynced = true
		b.syncAttemptActive = false
		b.syncNeedsRetry = false
		b.syncNeedsFull = false
	}
	b.mu.Unlock()
}

func (b *WhatsmeowBridge) completeContactSyncAttempt(gen, startEpoch uint64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.connected || !b.loggedIn || b.connGen != gen {
		return true
	}
	if b.syncEpoch != startEpoch {
		return false
	}
	select {
	case <-b.syncRetryWake:
	default:
	}
	b.contactsSynced = true
	b.syncAttemptActive = false
	b.syncNeedsRetry = false
	b.syncNeedsFull = false
	return true
}

func (b *WhatsmeowBridge) isGenActive(gen uint64) bool {
	b.mu.RLock()
	active := b.connected && b.loggedIn && b.connGen == gen
	b.mu.RUnlock()
	return active
}

func (b *WhatsmeowBridge) contactSyncAttemptTimeout(fullSync bool) time.Duration {
	if fullSync {
		return fullContactSyncTimeout
	}
	return incrementalContactSyncTimeout
}

func (b *WhatsmeowBridge) syncContacts(ctx context.Context, gen uint64) {
	delay := b.syncRetryDelay
	if delay <= 0 {
		delay = defaultSyncRetryDelay
	}
	for attempt := 0; ; attempt++ {
		if !b.isGenActive(gen) {
			return
		}
		b.mu.Lock()
		fullSync := b.syncNeedsFull
		startEpoch := b.syncEpoch
		b.bridgeFetchInFlight = true
		b.mu.Unlock()

		forcedFullSync, forceErr := b.shouldForceFullContactImport(ctx, fullSync)
		if forceErr != nil {
			b.log.Warnf("contact app state sync attempt %d/%d: determine full-sync timeout failed, using full timeout: %v", attempt+1, maxSyncAttempts, forceErr)
			forcedFullSync = true
		}

		syncCtx, cancel := context.WithTimeout(ctx, b.contactSyncAttemptTimeout(fullSync || forcedFullSync))
		err := b.fetchContactsFn(syncCtx, fullSync)
		cancel()

		b.mu.Lock()
		b.bridgeFetchInFlight = false
		b.mu.Unlock()
		if err == nil {
			if !b.completeContactSyncAttempt(gen, startEpoch) {
				continue
			}
			if b.onSyncAttemptDone != nil {
				b.onSyncAttemptDone(gen, fullSync, nil)
			}
			return
		}
		b.log.Warnf("contact app state sync attempt %d/%d (fullSync=%v) failed (staying fail-closed): %v", attempt+1, maxSyncAttempts, fullSync, err)
		lastAttempt := attempt+1 >= maxSyncAttempts
		wokeDuringFinal := false
		b.mu.Lock()
		if lastAttempt {
			select {
			case <-b.syncRetryWake:
				wokeDuringFinal = true
			default:
			}
		}
		if b.connGen == gen {
			b.syncNeedsFull = true
			b.syncNeedsRetry = true
			if lastAttempt && !wokeDuringFinal {
				b.syncAttemptActive = false
			}
		}
		b.mu.Unlock()
		if b.onSyncAttemptDone != nil {
			b.onSyncAttemptDone(gen, fullSync, err)
		}
		if lastAttempt {
			if wokeDuringFinal {
				continue
			}
			return
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-b.syncRetryWake:
			timer.Stop()
		case <-timer.C:
		}
		delay *= 2
	}
}

func (b *WhatsmeowBridge) Events() *EventHub {
	return b.hub
}

func (b *WhatsmeowBridge) selfJIDs() (string, string) {
	return clientJIDs(b.currentClient())
}

func clientJIDs(cli *whatsmeow.Client) (string, string) {
	if cli == nil || cli.Store == nil {
		return "", ""
	}
	return canonicalJID(cli.Store.GetJID()), canonicalJID(cli.Store.GetLID())
}

func (b *WhatsmeowBridge) StoreID() string {
	b.mu.RLock()
	storeID := b.storeID
	b.mu.RUnlock()
	return storeID
}

func (b *WhatsmeowBridge) Health() HealthStatus {
	b.mu.RLock()
	connected := b.connected
	loggedIn := b.loggedIn
	contactsSynced := b.contactsSynced
	storeID := b.storeID
	cli, sessionID := b.client, b.sessionID
	b.mu.RUnlock()

	selfWid, selfLid := clientJIDs(cli)
	state := "connecting"
	if connected && loggedIn {
		state = "ready"
	} else if connected {
		state = "awaiting_qr"
	}
	return HealthStatus{
		OK:             true,
		State:          state,
		Connected:      connected,
		LoggedIn:       loggedIn,
		ContactsSynced: contactsSynced,
		SelfWid:        selfWid,
		SelfLid:        selfLid,
		SessionID:      sessionID,
		StoreID:        storeID,
	}
}

func (b *WhatsmeowBridge) markDisconnectedLocked(clearLogin bool) {
	b.connGen++
	b.connected = false
	if clearLogin {
		b.loggedIn = false
		b.syncNeedsFull = false
	}
	b.readyEmitted = false
	b.contactsSynced = false
	b.syncAttemptActive = false
	b.syncNeedsRetry = false
}

func (b *WhatsmeowBridge) publishPermanentDisconnect(reason string, extra map[string]any) {
	b.mu.Lock()
	b.markDisconnectedLocked(true)
	b.mu.Unlock()
	data := map[string]any{"reason": reason}
	for k, v := range extra {
		data[k] = v
	}
	b.hub.Publish(BridgeEvent{
		Type: "disconnected",
		Data: data,
	})
}

func (b *WhatsmeowBridge) startStreamRestart(cli *whatsmeow.Client) {
	b.mu.Lock()
	if b.closing || cli == nil || b.client != cli || b.restartingClient == cli {
		b.mu.Unlock()
		return
	}
	b.restartingClient = cli
	b.reconnectWG.Add(1)
	b.mu.Unlock()
	go b.restartStream(cli)
}

// restartStream opens the new connection WhatsApp asks for with stream error 515.
// InitialAutoReconnect ensures a failed dial emits Disconnected and keeps retrying.
func (b *WhatsmeowBridge) restartStream(cli *whatsmeow.Client) {
	defer func() {
		b.mu.Lock()
		if b.restartingClient == cli {
			b.restartingClient = nil
		}
		b.mu.Unlock()
		b.reconnectWG.Done()
	}()
	// Disconnect waits for the event handler queue that delivered ManualLoginReconnect.
	cli.Disconnect()
	ctx := b.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	b.mu.RLock()
	stale := b.closing || b.client != cli
	b.mu.RUnlock()
	if stale || ctx.Err() != nil {
		return
	}
	cli.InitialAutoReconnect = true
	err := cli.ConnectContext(ctx)
	if err == nil || errors.Is(err, whatsmeow.ErrAlreadyConnected) || ctx.Err() != nil {
		return
	}
	if b.log != nil {
		b.log.Errorf("reconnect after stream error 515 failed: %v", err)
	}
	b.dispatchClientEvent(cli, &events.Disconnected{})
}

func (b *WhatsmeowBridge) handleEvent(rawEvt any) {
	b.handleEventForClient(b.currentClient(), rawEvt)
}

func (b *WhatsmeowBridge) handleEventForClient(cli *whatsmeow.Client, rawEvt any) {
	defer func() {
		if r := recover(); r != nil {
			if b.log != nil {
				b.log.Errorf("recovered panic handling event %T: %v\n%s", rawEvt, r, debug.Stack())
			}
		}
	}()
	switch evt := rawEvt.(type) {
	case *events.Connected:
		b.ensureContactWritesWrapped()
		b.ensureChatSettingsWrapped()
		b.mu.Lock()
		b.connGen++
		b.syncEpoch++
		gen := b.connGen
		b.connected = true
		b.loggedIn = b.client.Store != nil && b.client.Store.ID != nil
		b.contactsSynced = false
		b.syncAttemptActive = b.loggedIn
		b.syncNeedsRetry = false
		shouldEmitReady := b.loggedIn && !b.readyEmitted
		if shouldEmitReady {
			b.readyEmitted = true
			b.sessionID = newHubEpoch()
		}
		cli, sessionID := b.client, b.sessionID
		isLoggedIn := b.loggedIn
		storeID := b.storeID
		b.mu.Unlock()

		if isLoggedIn {
			b.startSyncContacts(b.ctx, gen)
		}

		if shouldEmitReady {
			selfWid, selfLid := clientJIDs(cli)
			b.hub.Publish(BridgeEvent{
				Type: "ready",
				Data: map[string]any{
					"selfWid":   selfWid,
					"selfLid":   selfLid,
					"sessionId": sessionID,
					"storeId":   storeID,
				},
			})
		}

	case *events.PairSuccess:
		b.ensureContactWritesWrapped()
		b.ensureChatSettingsWrapped()
		if b.store != nil {
			ctx := b.ctx
			if ctx == nil {
				ctx = context.Background()
			}
			if err := b.store.DeleteMeta(ctx, metaKeyContactImportRevision); err != nil {
				b.log.Warnf("failed to invalidate contact import revision after pairing: %v", err)
			}
		}
		b.hub.Publish(BridgeEvent{Type: "authenticated"})

	case *events.AppState:
		b.ensureContactWritesWrapped()
		if len(evt.Index) > 1 && evt.Index[0] == appstate.IndexLIDContact && evt.SyncActionValue != nil {
			if act := evt.SyncActionValue.GetLidContactAction(); act != nil {
				cli := b.currentClient()
				if jid, err := types.ParseJID(evt.Index[1]); err == nil && !jid.IsEmpty() && cli != nil && cli.Store != nil && cli.Store.Contacts != nil {
					ctx := b.ctx
					if ctx == nil {
						ctx = context.Background()
					}
					_ = cli.Store.Contacts.PutContactName(ctx, jid, act.GetFirstName(), act.GetFullName())
				}
			}
		}

	case *events.AppStateSyncComplete:
		if evt.Name == appstate.WAPatchRegularLow {
			b.publishSyncArchiveRestores()
		}
		if evt.Name == appstate.WAPatchCriticalUnblockLow {
			var retryGen uint64
			b.mu.Lock()
			if evt.Recovery {
				b.syncEpoch++
				b.contactsSynced = false
				b.syncNeedsRetry = true
				b.syncNeedsFull = true
			}
			if b.connected && b.loggedIn && !b.contactsSynced && b.syncNeedsRetry {
				if b.syncAttemptActive {
					if evt.Recovery || !b.bridgeFetchInFlight {
						select {
						case b.syncRetryWake <- struct{}{}:
						default:
						}
					}
				} else {
					b.syncAttemptActive = true
					b.syncNeedsRetry = false
					retryGen = b.connGen
				}
			}
			b.mu.Unlock()
			if retryGen != 0 {
				b.startSyncContacts(b.ctx, retryGen)
			}
		}

	case *events.Disconnected:
		b.mu.Lock()
		b.markDisconnectedLocked(false)
		b.mu.Unlock()
		b.hub.Publish(BridgeEvent{
			Type: "disconnected",
			Data: map[string]any{"reason": "disconnected"},
		})

	case *events.ManualLoginReconnect:
		b.startStreamRestart(cli)

	case *events.LoggedOut:
		b.mu.Lock()
		b.markDisconnectedLocked(true)
		b.mu.Unlock()
		b.hub.Publish(BridgeEvent{
			Type: "disconnected",
			Data: map[string]any{"reason": evt.Reason.String()},
		})
		b.restartPairingAfterLogout()

	case *events.StreamReplaced:
		b.publishPermanentDisconnect("stream_replaced", nil)

	case *events.ClientOutdated:
		b.publishPermanentDisconnect("client_outdated", nil)

	case *events.TemporaryBan:
		extra := map[string]any{}
		if evt != nil {
			extra["code"] = int(evt.Code)
			extra["expireSeconds"] = int64(evt.Expire / time.Second)
		}
		b.publishPermanentDisconnect("temporary_ban", extra)

	case *events.CATRefreshError:
		b.publishPermanentDisconnect("cat_refresh_error", nil)

	case *events.ConnectFailure:
		extra := map[string]any{}
		if evt != nil {
			extra["code"] = int(evt.Reason)
		}
		b.publishPermanentDisconnect("connect_failure", extra)

	case *events.StreamError:
		extra := map[string]any{}
		if evt != nil {
			if b.log != nil {
				b.log.Warnf("whatsmeow stream error code=%s", evt.Code)
			}
			if evt.Code != "" {
				extra["code"] = evt.Code
			}
		}
		b.mu.Lock()
		b.markDisconnectedLocked(false)
		b.mu.Unlock()
		data := map[string]any{"reason": "stream_error"}
		for k, v := range extra {
			data[k] = v
		}
		b.hub.Publish(BridgeEvent{
			Type: "disconnected",
			Data: data,
		})

	case *events.KeepAliveTimeout:
		if b.log != nil {
			errorCount := 0
			var lastSuccess time.Time
			if evt != nil {
				errorCount = evt.ErrorCount
				lastSuccess = evt.LastSuccess
			}
			b.log.Warnf("whatsmeow keepalive timeout errorCount=%d lastSuccess=%s", errorCount, lastSuccess.UTC().Format(time.RFC3339))
		}

	case *events.Message:
		b.handleIncomingMessage(evt)

	case *events.Archive:
		b.handleArchiveEvent(evt)

	case *events.Contact:
		b.handleContactEvent(evt)
	}
}

func (b *WhatsmeowBridge) handleContactEvent(evt *events.Contact) {
	if evt == nil || evt.Action == nil || b.store == nil {
		return
	}
	jid := evt.JID.ToNonAD()
	targetID := jid.String()
	cli := b.currentClient()
	if targetID == "" || cli == nil || cli.Store == nil || cli.Store.Contacts == nil {
		return
	}
	ctx := b.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	// A contact event covers a single mutation, not the final per-key state: a
	// REMOVE under another key later in the same replay can blank the stored
	// name. Clear the unreconciled marker only when the sync gate stays verified
	// across the whole evidence window — an invalidation interleaving the reads
	// bumps syncEpoch, and a destructive rebuild can empty the mutation MAC
	// cache, so neither a present name nor MAC absence is final otherwise.
	syncedBefore, genBefore, epochBefore := b.sampleSyncState()
	info, err := cli.Store.Contacts.GetContact(ctx, jid)
	if err != nil {
		return
	}
	finalSaved := savedNameFromContactInfo(info)
	var unreconciled, surviving, checkFailed bool
	if finalSaved == "" {
		var markerErr error
		unreconciled, markerErr = b.store.HasUnreconciledContact(ctx, targetID)
		if markerErr != nil || !unreconciled {
			return
		}
		var checkErr error
		surviving, checkErr = b.hasAnyActiveMutationForPatch(ctx, buildContactRemovalPatch(jid))
		checkFailed = checkErr != nil
	}
	syncedAfter, genAfter, epochAfter := b.sampleSyncState()
	verified := syncedBefore && syncedAfter && genBefore == genAfter && epochBefore == epochAfter
	if !verified {
		return
	}
	if finalSaved != "" {
		_ = b.store.ClearUnreconciledContact(ctx, targetID)
		return
	}
	if checkFailed || surviving {
		return
	}
	_ = b.store.ClearUnreconciledContact(ctx, targetID)
}

func (b *WhatsmeowBridge) invalidateContactSyncForWriteError(writeErr error) {
	b.log.Warnf("failed to store contact app state: %v", writeErr)
	b.invalidateContactSync()
}

// invalidateContactSync drops the synced gate and forces a full refetch through
// the bounded syncContacts retry loop. It runs before any destructive app-state
// rebuild so a failed snapshot download cannot leave an emptied mutation MAC
// cache looking authoritative.
func (b *WhatsmeowBridge) invalidateContactSync() {
	var retryGen uint64
	b.mu.Lock()
	b.syncEpoch++
	b.contactsSynced = false
	b.syncNeedsRetry = true
	b.syncNeedsFull = true
	if b.connected && b.loggedIn {
		if !b.syncAttemptActive {
			b.syncAttemptActive = true
			b.syncNeedsRetry = false
			retryGen = b.connGen
		}
	}
	b.mu.Unlock()
	if retryGen != 0 {
		b.startSyncContacts(b.ctx, retryGen)
	}
}

func (b *WhatsmeowBridge) selfDeviceJID() string {
	cli := b.currentClient()
	if cli != nil && cli.Store != nil && cli.Store.ID != nil {
		return cli.Store.ID.String()
	}
	return ""
}

func (b *WhatsmeowBridge) contactWritesSnapshot() *contactWriteObserver {
	b.contactWritesMu.RLock()
	observer := b.contactWrites
	b.contactWritesMu.RUnlock()
	return observer
}

func (b *WhatsmeowBridge) reconcileBulkContactSync(ctx context.Context, contacts []store.ContactEntry) {
	if b.store == nil || len(contacts) == 0 {
		return
	}
	jids := make([]string, 0, len(contacts))
	for _, entry := range contacts {
		if targetID := entry.JID.ToNonAD().String(); targetID != "" {
			jids = append(jids, targetID)
		}
	}
	if len(jids) == 0 {
		return
	}
	_ = b.store.ClearUnreconciledContacts(ctx, jids)
}

func (b *WhatsmeowBridge) ensureContactWritesWrapped() {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil || cli.Store.Contacts == nil {
		return
	}
	b.contactWritesMu.Lock()
	defer b.contactWritesMu.Unlock()
	if observer, ok := cli.Store.Contacts.(*contactWriteObserver); ok {
		observer.onBulkContactSync = b.reconcileBulkContactSync
		b.contactWrites = observer
		return
	}
	observer := &contactWriteObserver{
		ContactStore:      cli.Store.Contacts,
		onError:           b.invalidateContactSyncForWriteError,
		onBulkContactSync: b.reconcileBulkContactSync,
	}
	cli.Store.Contacts = observer
	b.contactWrites = observer
}

func (b *WhatsmeowBridge) ensureChatSettingsWrapped() {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil {
		return
	}
	b.archiveMu.Lock()
	defer b.archiveMu.Unlock()
	cs := cli.Store.ChatSettings
	if cs == nil {
		return
	}
	if _, ok := cs.(*archiveTrackingChatSettings); ok {
		return
	}
	b.rawChatSettings = cs
	cli.Store.ChatSettings = &archiveTrackingChatSettings{
		ChatSettingsStore: cs,
		onPutArchived:     b.recordPutArchived,
		getArchiveState: func(ctx context.Context, chatID string) (bool, bool, error) {
			return b.store.GetArchiveState(ctx, b.selfDeviceJID(), chatID)
		},
		putArchiveState: func(ctx context.Context, chatID string, archived bool) error {
			return b.store.PutArchiveState(ctx, b.selfDeviceJID(), chatID, archived)
		},
	}
}

func (b *WhatsmeowBridge) rawChatSettingsStore() store.ChatSettingsStore {
	b.archiveMu.Lock()
	defer b.archiveMu.Unlock()
	return b.rawChatSettings
}

func (b *WhatsmeowBridge) recordPutArchived(chatID string, prevFound, prevArchived, newArchived bool) {
	if chatID == "" {
		return
	}
	b.archiveMu.Lock()
	defer b.archiveMu.Unlock()
	if b.putArchiveQueue == nil {
		b.putArchiveQueue = make(map[string][]putArchiveTransition)
	}
	if b.archiveSyncPending == nil {
		b.archiveSyncPending = make(map[string]bool)
	}
	if newArchived {
		if _, exists := b.archiveSyncPending[chatID]; exists {
			b.archiveSyncPending[chatID] = true
		}
	} else if !prevFound || prevArchived {
		b.archiveSyncPending[chatID] = false
	}
	if _, exists := b.putArchiveQueue[chatID]; !exists && len(b.putArchiveQueue) >= maxStoredMessages {
		clear(b.putArchiveQueue)
	}
	q := append(b.putArchiveQueue[chatID], putArchiveTransition{
		prevFound:    prevFound,
		prevArchived: prevArchived,
		archived:     newArchived,
	})
	if len(q) > maxArchiveTransitionsPerChat {
		drop := len(q) - maxArchiveTransitionsPerChat
		copy(q, q[drop:])
		clear(q[maxArchiveTransitionsPerChat:])
		q = q[:maxArchiveTransitionsPerChat]
	}
	b.putArchiveQueue[chatID] = q
}

func (b *WhatsmeowBridge) consumePutArchived(chatID string, expectedArchived bool) (putArchiveTransition, bool) {
	b.archiveMu.Lock()
	defer b.archiveMu.Unlock()
	if b.putArchiveQueue == nil {
		return putArchiveTransition{}, false
	}
	q := b.putArchiveQueue[chatID]
	for i := len(q) - 1; i >= 0; i-- {
		if q[i].archived == expectedArchived {
			tr := q[i]
			q = append(q[:i], q[i+1:]...)
			if len(q) == 0 {
				delete(b.putArchiveQueue, chatID)
				delete(b.archiveSyncPending, chatID)
			} else {
				b.putArchiveQueue[chatID] = q
			}
			return tr, true
		}
	}
	return putArchiveTransition{}, false
}

// Full-sync archive events stay suppressed so contact sync keeps whatsmeow's
// error-propagating bulk path; the ChatSettings writes are the sync's source of truth.
func (b *WhatsmeowBridge) publishSyncArchiveRestores() {
	b.archiveMu.Lock()
	b.putArchiveQueue = make(map[string][]putArchiveTransition)
	pending := b.archiveSyncPending
	b.archiveSyncPending = make(map[string]bool)
	b.archiveMu.Unlock()

	chatIDs := make([]string, 0, len(pending))
	for chatID, archived := range pending {
		if !archived {
			chatIDs = append(chatIDs, chatID)
		}
	}
	sort.Strings(chatIDs)
	for _, chatID := range chatIDs {
		b.hub.Publish(BridgeEvent{
			Type: "chat_archived",
			Data: map[string]any{
				"chatId":      chatID,
				"isGroup":     strings.HasSuffix(chatID, "@g.us"),
				"isChannel":   strings.HasSuffix(chatID, "@newsletter"),
				"archived":    false,
				"wasArchived": true,
			},
		})
	}
}

func (b *WhatsmeowBridge) handleArchiveEvent(evt *events.Archive) {
	if evt == nil || evt.Action == nil {
		return
	}
	chatID := canonicalJID(evt.JID)
	if chatID == "" {
		return
	}
	archived := evt.Action.GetArchived()
	if evt.FromFullSync {
		return
	}

	ctx := b.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	trans, matchedPut := b.consumePutArchived(chatID, archived)

	rawCS := b.rawChatSettingsStore()
	var wasArchived bool
	switch {
	case matchedPut:
		if trans.prevFound {
			wasArchived = trans.prevArchived
		} else {
			wasArchived = !archived
		}
	case rawCS != nil:
		if settings, err := rawCS.GetChatSettings(ctx, evt.JID); err == nil && settings.Found {
			wasArchived = settings.Archived
		} else {
			wasArchived = !archived
		}
	default:
		wasArchived = !archived
	}

	b.hub.Publish(BridgeEvent{
		Type: "chat_archived",
		Data: map[string]any{
			"chatId":      chatID,
			"isGroup":     evt.JID.Server == types.GroupServer,
			"isChannel":   evt.JID.Server == types.NewsletterServer,
			"archived":    archived,
			"wasArchived": wasArchived,
		},
	})
}

type extractedMessage struct {
	msgType        string
	body           string
	quotedID       string
	isForwarded    bool
	isEdit         bool
	editedTargetID string
	isPollVote     bool
	// attachedText is shown beside the typed text: a link-preview card or a document's
	// name. The sender's app supplies it, so it can name a different site than the text.
	attachedText []string
	// content is the unwrapped message as received (for an edit, the edited
	// content; view-once content stays wrapped), kept so the message can be forwarded.
	content *waE2E.Message
}

// unwrapE2EEnvelopes preserves view-once and forwarded markers across layers.
// UnwrapRaw makes one pass in a fixed order over the
// envelopes it knows, so it repeats until no envelope is left. Only once UnwrapRaw
// finds nothing is any other FutureProofMessage envelope (album children,
// spoilers, polls V4, …) stripped by type, so every envelope UnwrapRaw exposes,
// view-once included, still goes through UnwrapRaw.
func unwrapE2EEnvelopes(msg *waE2E.Message) (content *waE2E.Message, viewOnce, forwarded bool) {
	for msg != nil {
		forwarded = forwarded || msg.GetBotForwardedMessage() != nil
		evt := (&events.Message{RawMessage: msg}).UnwrapRaw()
		viewOnce = viewOnce || evt.IsViewOnce
		inner := evt.Message
		if inner == msg {
			inner = futureProofContent(msg)
			if inner == nil {
				return msg, viewOnce, forwarded
			}
		}
		msg = inner
	}
	return nil, viewOnce, forwarded
}

var futureProofMessageName = (&waE2E.FutureProofMessage{}).ProtoReflect().Descriptor().FullName()

// futureProofContent returns the message inside a FutureProofMessage envelope set on msg, if any.
func futureProofContent(msg *waE2E.Message) *waE2E.Message {
	var inner *waE2E.Message
	msg.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Message() == nil || fd.Message().FullName() != futureProofMessageName {
			return true
		}
		inner = v.Message().Interface().(*waE2E.FutureProofMessage).GetMessage()
		return inner == nil
	})
	return inner
}

var (
	e2eMessageName = (&waE2E.Message{}).ProtoReflect().Descriptor().FullName()
	mediaTypes     = map[protoreflect.FullName]string{
		(&waE2E.ImageMessage{}).ProtoReflect().Descriptor().FullName():    "image",
		(&waE2E.VideoMessage{}).ProtoReflect().Descriptor().FullName():    "video",
		(&waE2E.DocumentMessage{}).ProtoReflect().Descriptor().FullName(): "document",
	}
)

type captionedMedia interface {
	GetCaption() string
	GetContextInfo() *waE2E.ContextInfo
}

// mediaContent finds captioned media by its message type, so every field that
// holds an image, video or document (instant media, video notes, …) is read.
func mediaContent(msg *waE2E.Message) (extractedMessage, bool) {
	var out extractedMessage
	found := false
	msg.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Message() == nil {
			return true
		}
		msgType, ok := mediaTypes[fd.Message().FullName()]
		if !ok {
			return true
		}
		media := v.Message().Interface().(captionedMedia)
		quotedID, isForwarded := extractContextMeta(media.GetContextInfo())
		out = extractedMessage{msgType: msgType, body: media.GetCaption(), quotedID: quotedID, isForwarded: isForwarded}
		if doc, isDocument := media.(*waE2E.DocumentMessage); isDocument {
			out.attachedText = []string{doc.GetTitle(), doc.GetFileName()}
		}
		found = true
		return false
	})
	return out, found
}

// nestedMessage returns a whole message carried inside msg's content, such as
// the note of a payment request or the body of a comment.
func nestedMessage(msg *waE2E.Message) *waE2E.Message {
	var nested *waE2E.Message
	msg.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Message() == nil || fd.IsList() || fd.IsMap() {
			return true
		}
		v.Message().Range(func(inner protoreflect.FieldDescriptor, iv protoreflect.Value) bool {
			if inner.Message() == nil || inner.Message().FullName() != e2eMessageName || inner.IsList() {
				return true
			}
			nested = iv.Message().Interface().(*waE2E.Message)
			return false
		})
		return nested == nil
	})
	return nested
}

func extractContextMeta(ci *waE2E.ContextInfo) (quotedID string, isForwarded bool) {
	if ci == nil {
		return "", false
	}
	return ci.GetStanzaID(), ci.GetIsForwarded() || ci.GetForwardingScore() > 0
}

func extractMessageContent(raw *waE2E.Message) extractedMessage {
	msg, viewOnce, forwarded := unwrapE2EEnvelopes(raw)
	if msg == nil {
		return extractedMessage{msgType: "unknown"}
	}
	out := extractContent(msg)
	out.isForwarded = out.isForwarded || forwarded
	switch {
	case out.isEdit:
	case viewOnce:
		inner := out.content
		if inner == nil {
			inner = msg
		}
		if inner.GetViewOnceMessageV2() == nil {
			out.content = &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: inner}}
		} else {
			out.content = inner
		}
	case out.content == nil:
		out.content = msg
	}
	return out
}

func extractContent(msg *waE2E.Message) extractedMessage {
	if msg.GetPollUpdateMessage() != nil {
		return extractedMessage{msgType: "poll_vote", isPollVote: true}
	}
	if pm := msg.GetProtocolMessage(); pm != nil {
		if pm.GetType() == waE2E.ProtocolMessage_MESSAGE_EDIT && pm.GetEditedMessage() != nil {
			inner := extractMessageContent(pm.GetEditedMessage())
			return extractedMessage{
				msgType:        inner.msgType,
				body:           inner.body,
				quotedID:       inner.quotedID,
				isForwarded:    inner.isForwarded,
				attachedText:   inner.attachedText,
				isEdit:         true,
				editedTargetID: pm.GetKey().GetID(),
				content:        inner.content,
			}
		}
		return extractedMessage{msgType: "protocol"}
	}
	if text := msg.GetConversation(); text != "" {
		return extractedMessage{msgType: "chat", body: text}
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil {
		quotedID, isForwarded := extractContextMeta(ext.GetContextInfo())
		return extractedMessage{
			msgType:      "chat",
			body:         ext.GetText(),
			quotedID:     quotedID,
			isForwarded:  isForwarded,
			attachedText: []string{ext.GetTitle(), ext.GetDescription(), ext.GetMatchedText()},
		}
	}
	if media, ok := mediaContent(msg); ok {
		return media
	}
	if audio := msg.GetAudioMessage(); audio != nil {
		quotedID, isForwarded := extractContextMeta(audio.GetContextInfo())
		return extractedMessage{msgType: "audio", quotedID: quotedID, isForwarded: isForwarded}
	}
	if sticker := msg.GetStickerMessage(); sticker != nil {
		quotedID, isForwarded := extractContextMeta(sticker.GetContextInfo())
		return extractedMessage{msgType: "sticker", quotedID: quotedID, isForwarded: isForwarded}
	}
	if structured, ok := extractStructuredMessage(msg); ok {
		return structured
	}
	if nested := nestedMessage(msg); nested != nil {
		return extractMessageContent(nested)
	}
	return extractedMessage{msgType: "unknown"}
}

func isIgnoredChat(info types.MessageInfo) bool {
	return info.IsGroup || info.Chat.Server == types.NewsletterServer || info.Chat.Server == types.BroadcastServer
}

func (b *WhatsmeowBridge) handleIncomingMessage(evt *events.Message) {
	if evt == nil || evt.Message == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	extracted := extractMessageContent(evt.Message)
	// The owner's own text is matched as a command, so only received messages get the extra text.
	if !evt.Info.IsFromMe {
		extracted.body = appendReviewText(extracted.body, extracted.attachedText...)
	}
	if extracted.isPollVote {
		b.handlePollVote(ctx, evt)
		return
	}
	if extracted.msgType == "protocol" {
		if pm := evt.Message.GetProtocolMessage(); pm != nil && pm.GetType() == waE2E.ProtocolMessage_REVOKE {
			targetID := pm.GetKey().GetID()
			if targetID != "" {
				chatID := canonicalJID(evt.Info.Chat)
				senderID := canonicalJID(evt.Info.Sender)
				isGroup := evt.Info.IsGroup
				isChannel := evt.Info.Chat.Server == types.NewsletterServer
				if !isIgnoredChat(evt.Info) && chatID != "" {
					b.hub.Publish(BridgeEvent{
						Type: "message_revoke",
						Data: map[string]any{
							"id":         targetID,
							"chatId":     chatID,
							"from":       chatID,
							"author":     senderID,
							"fromMe":     evt.Info.IsFromMe,
							"isGroup":    isGroup,
							"isChannel":  isChannel,
							"notifyName": evt.Info.PushName,
						},
					})
				}
			}
		}
		return
	}

	chatID := canonicalJID(evt.Info.Chat)
	senderID := canonicalJID(evt.Info.Sender)
	isGroup := evt.Info.IsGroup
	isChannel := evt.Info.Chat.Server == types.NewsletterServer
	// The bot only acts on DMs. Storing or publishing group, channel and broadcast/status
	// traffic would only crowd DMs out of the message cache (archive ranges, forwards, edit
	// lookups), the SSE replay ring and the journal.
	if isIgnoredChat(evt.Info) {
		return
	}

	if extracted.isEdit {
		targetID := extracted.editedTargetID
		if targetID == "" {
			targetID = string(evt.Info.ID)
		}
		var prevBody any
		var prevContent []byte
		if prev, found, err := b.store.GetMessage(ctx, targetID); err == nil && found {
			prevBody = prev.Body
			prevContent = prev.Content
		}
		_ = b.store.SaveMessage(ctx, StoredMessage{
			ID:        targetID,
			ChatJID:   chatID,
			SenderJID: senderID,
			FromMe:    evt.Info.IsFromMe,
			MsgType:   extracted.msgType,
			Body:      extracted.body,
			Timestamp: evt.Info.Timestamp,
			Content:   marshalContent(editedContent(prevContent, extracted.content)),
			Edited:    true,
		})
		b.hub.Publish(BridgeEvent{
			Type: "message_edit",
			Data: map[string]any{
				"id":           targetID,
				"editId":       string(evt.Info.ID),
				"chatId":       chatID,
				"from":         chatID,
				"author":       senderID,
				"fromMe":       evt.Info.IsFromMe,
				"type":         extracted.msgType,
				"body":         extracted.body,
				"newBody":      extracted.body,
				"prevBody":     prevBody,
				"isGroup":      isGroup,
				"isChannel":    isChannel,
				"isForwarded":  extracted.isForwarded,
				"notifyName":   evt.Info.PushName,
				"hasQuotedMsg": extracted.quotedID != "",
				"quotedId":     extracted.quotedID,
			},
		})
		return
	}

	msgID := string(evt.Info.ID)
	// Once an edit has arrived (in either order), a redelivered original never overwrites or republishes it,
	// even when the edit restored the original text. Only an unedited cached copy (e.g. a body an older
	// bridge could not read) is replaced.
	prev, found, lookupErr := b.store.GetMessage(ctx, msgID)
	if lookupErr == nil && found && prev.Edited {
		content := prev.Content
		if len(prev.Content) == 0 {
			// A legacy row cached only its text. Keep this original's payload so it stays forwardable,
			// but only when its text matches: an edited caption must never be replaced by the old one.
			if prev.Body == extracted.body {
				content = marshalContent(storableContent(extracted.content))
			}
		} else if edit := (&waE2E.Message{}); proto.Unmarshal(prev.Content, edit) == nil {
			// A caption edit that arrived first carries no media key; merge it over this original.
			content = marshalContent(editedContent(marshalContent(storableContent(extracted.content)), edit))
		}
		_ = b.store.SaveMessage(ctx, StoredMessage{
			ID:        msgID,
			ChatJID:   prev.ChatJID,
			SenderJID: prev.SenderJID,
			FromMe:    prev.FromMe,
			MsgType:   prev.MsgType,
			Body:      prev.Body,
			Timestamp: evt.Info.Timestamp,
			Content:   content,
			Edited:    true,
		})
		return
	}
	content := marshalContent(storableContent(extracted.content))
	_ = b.store.SaveMessage(ctx, StoredMessage{
		ID:        msgID,
		ChatJID:   chatID,
		SenderJID: senderID,
		FromMe:    evt.Info.IsFromMe,
		MsgType:   extracted.msgType,
		Body:      extracted.body,
		Timestamp: evt.Info.Timestamp,
		Content:   content,
	})

	payload := map[string]any{
		"id":           msgID,
		"chatId":       chatID,
		"from":         chatID,
		"author":       senderID,
		"fromMe":       evt.Info.IsFromMe,
		"type":         extracted.msgType,
		"body":         extracted.body,
		"isGroup":      isGroup,
		"isChannel":    isChannel,
		"isForwarded":  extracted.isForwarded,
		"notifyName":   evt.Info.PushName,
		"hasQuotedMsg": extracted.quotedID != "",
		"quotedId":     extracted.quotedID,
	}
	if evt.Info.IsFromMe {
		b.hub.Publish(BridgeEvent{Type: "message_create", Data: payload})
		return
	}
	b.hub.Publish(BridgeEvent{Type: "message", Data: payload})
}

func (b *WhatsmeowBridge) handlePollVote(ctx context.Context, evt *events.Message) {
	if evt == nil || evt.Message == nil || isIgnoredChat(evt.Info) {
		return
	}
	content, _, envForwarded := unwrapE2EEnvelopes(evt.Message)
	pollUpdate := content.GetPollUpdateMessage()
	if pollUpdate == nil {
		return
	}
	parentID := pollUpdate.GetPollCreationMessageKey().GetID()
	if parentID == "" {
		return
	}
	cli := b.currentClient()
	if cli == nil {
		return
	}
	voteEvt := *evt
	voteEvt.Message = content
	voteMsg, err := cli.DecryptPollVote(ctx, &voteEvt)
	if err != nil {
		b.log.Warnf("failed to decrypt poll vote for %s: %v", parentID, err)
		return
	}
	options, found, err := b.store.GetPollOptions(ctx, parentID)
	if err != nil || !found {
		return
	}
	selected := ResolvePollVoteOptions(options, voteMsg.GetSelectedOptions())
	payload := map[string]any{
		"parentMessageId": parentID,
		"selectedOptions": selected,
		"isForwarded":     envForwarded || extractMessageContent(evt.Message).isForwarded,
	}
	if chatID := canonicalJID(evt.Info.Chat); chatID != "" {
		payload["chatId"] = chatID
	}
	if voterID := canonicalJID(evt.Info.Sender); voterID != "" {
		payload["voter"] = voterID
	}
	b.hub.Publish(BridgeEvent{
		Type: "vote_update",
		Data: payload,
	})
}

func buildContactResponse(
	jid types.JID,
	info types.ContactInfo,
	contactsSynced bool,
	selfWid string,
	selfLid string,
) *ContactResponse {
	id := canonicalJID(jid)
	savedName := strings.TrimSpace(info.FullName)
	if savedName == "" {
		savedName = strings.TrimSpace(info.FirstName)
	}
	var isMyContact *bool
	if savedName != "" {
		t := true
		isMyContact = &t
	} else if contactsSynced {
		f := false
		isMyContact = &f
	}
	isMe := id != "" && (id == selfWid || id == selfLid)
	return &ContactResponse{
		ID:             id,
		Number:         phoneDigitsFromJID(jid),
		Name:           savedName,
		Pushname:       strings.TrimSpace(info.PushName),
		IsMyContact:    isMyContact,
		IsMe:           isMe,
		ContactsSynced: contactsSynced,
	}
}

func (b *WhatsmeowBridge) sampleSyncState() (synced bool, gen, epoch uint64) {
	b.mu.RLock()
	synced = b.contactsSynced
	gen = b.connGen
	epoch = b.syncEpoch
	b.mu.RUnlock()
	return synced, gen, epoch
}

func (b *WhatsmeowBridge) GetContact(ctx context.Context, rawID string) (*ContactResponse, error) {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil || cli.Store.Contacts == nil {
		return nil, errNotReady
	}
	jid, err := parseInputJID(rawID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errBadRequest, err)
	}

	syncedBefore, genBefore, epochBefore := b.sampleSyncState()
	info, err := cli.Store.Contacts.GetContact(ctx, jid)
	if err != nil {
		return nil, fmt.Errorf("read contact %s: %w", rawID, err)
	}

	resolvedNumber := phoneDigitsFromJID(jid)
	lookupJID := jid.ToNonAD().String()
	lidPhoneVerified := jid.Server != types.HiddenUserServer
	savedName := strings.TrimSpace(info.FullName)
	if savedName == "" {
		savedName = strings.TrimSpace(info.FirstName)
	}
	if jid.Server == types.HiddenUserServer && savedName == "" && cli.Store.LIDs != nil {
		if pn, err := cli.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
			if pnInfo, err := cli.Store.Contacts.GetContact(ctx, pn); err == nil {
				lidPhoneVerified = true
				resolvedNumber = phoneDigitsFromJID(pn)
				lookupJID = pn.ToNonAD().String()
				pnSaved := strings.TrimSpace(pnInfo.FullName)
				if pnSaved == "" {
					pnSaved = strings.TrimSpace(pnInfo.FirstName)
				}
				if pnSaved != "" {
					info.FullName = pnInfo.FullName
					info.FirstName = pnInfo.FirstName
				}
				if strings.TrimSpace(info.PushName) == "" {
					info.PushName = pnInfo.PushName
				}
			}
		}
	}

	finalSaved := savedNameFromContactInfo(info)

	// Gather the marker state and the surviving-mutation evidence inside the
	// same sampling window as the contact read. An invalidation interleaving
	// anywhere in the window bumps syncEpoch, so MAC absence observed here can
	// only be trusted as proof when the epoch is unchanged across the window:
	// otherwise a destructive rebuild may have reset the cache mid-lookup and
	// the emptied cache is not evidence that no record survives.
	var (
		markerPresent bool
		markerErr     error
		surviving     bool
		survivingErr  error
	)
	if b.store != nil && lookupJID != "" && finalSaved == "" {
		markerPresent, markerErr = b.store.HasUnreconciledContact(ctx, lookupJID)
		if markerErr == nil && markerPresent {
			targetJID, parseErr := types.ParseJID(lookupJID)
			if parseErr != nil {
				survivingErr = parseErr
			} else {
				surviving, survivingErr = b.hasAnyActiveMutationForPatch(ctx, buildContactRemovalPatch(targetJID))
			}
		}
	}

	syncedAfter, genAfter, epochAfter := b.sampleSyncState()
	verified := syncedBefore && syncedAfter && genBefore == genAfter && epochBefore == epochAfter

	if b.store != nil && lookupJID != "" {
		switch {
		case finalSaved != "":
			if verified {
				_ = b.store.ClearUnreconciledContact(ctx, lookupJID)
			}
		case markerErr != nil:
			lidPhoneVerified = false
		case markerPresent:
			if !verified || survivingErr != nil || surviving {
				lidPhoneVerified = false
			} else {
				_ = b.store.ClearUnreconciledContact(ctx, lookupJID)
			}
		}
	}

	authoritative := verified && lidPhoneVerified
	selfWid, selfLid := b.selfJIDs()
	resp := buildContactResponse(jid, info, authoritative, selfWid, selfLid)
	if resolvedNumber != "" {
		resp.Number = resolvedNumber
	}
	return resp, nil
}

func (b *WhatsmeowBridge) ResolveLidMappings(ctx context.Context, ids []string) ([]LidMapping, error) {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil || cli.Store.LIDs == nil {
		return nil, errNotReady
	}
	out := make([]LidMapping, 0, len(ids))
	for _, raw := range ids {
		jid, err := parseInputJID(raw)
		if err != nil {
			continue
		}
		if jid.Server == types.HiddenUserServer {
			pn, err := cli.Store.LIDs.GetPNForLID(ctx, jid)
			if err != nil || pn.IsEmpty() {
				continue
			}
			out = append(out, LidMapping{
				Lid: canonicalJID(jid),
				Pn:  canonicalJID(pn),
			})
		} else if jid.Server == types.DefaultUserServer {
			lid, err := cli.Store.LIDs.GetLIDForPN(ctx, jid)
			if err != nil || lid.IsEmpty() {
				continue
			}
			out = append(out, LidMapping{
				Lid: canonicalJID(lid),
				Pn:  canonicalJID(jid),
			})
		}
	}
	return out, nil
}

func (b *WhatsmeowBridge) ensureLoggedIn(ctx context.Context) error {
	b.mu.RLock()
	ready := b.connected && b.loggedIn
	sessionID := b.sessionID
	b.mu.RUnlock()
	if !ready {
		return errNotReady
	}
	if expected, fromHTTP := ctx.Value(writeSessionKey{}).(string); fromHTTP && (expected == "" || expected != sessionID) {
		return errSessionChanged
	}
	return nil
}

// A re-pair replaces both the client and its local state. Keep them together
// until the write finishes, including any poll-option or contact bookkeeping.
func (b *WhatsmeowBridge) beginWrite(ctx context.Context) error {
	b.pairingOpMu.RLock()
	if err := b.ensureLoggedIn(ctx); err != nil {
		b.pairingOpMu.RUnlock()
		return err
	}
	return nil
}

func (b *WhatsmeowBridge) SendText(ctx context.Context, chatID, text string) (string, error) {
	if err := b.beginWrite(ctx); err != nil {
		return "", err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(chatID)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errBadRequest, err)
	}
	id, err := b.sendMessageFn(ctx, target, &waE2E.Message{
		Conversation: proto.String(text),
	})
	if err != nil {
		return "", fmt.Errorf("send text: %w", err)
	}
	return id, nil
}

// sendMayHaveBeenDelivered reports a send error after which WhatsApp may still have the message.
func sendMayHaveBeenDelivered(err error) bool {
	return errors.Is(err, whatsmeow.ErrMessageTimedOut) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, context.Canceled)
}

func (b *WhatsmeowBridge) SendPoll(ctx context.Context, chatID, name string, options []string, allowMultiple bool) (string, error) {
	if err := b.beginWrite(ctx); err != nil {
		return "", err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(chatID)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errBadRequest, err)
	}
	selectable := 1
	if allowMultiple {
		selectable = 0
	}
	cli := b.currentClient()
	if cli == nil {
		return "", errNotReady
	}
	msg := cli.BuildPollCreation(name, options, selectable)
	// Save the options under the poll's ID before sending, so no delivered poll lacks the options its votes need.
	pollID := cli.GenerateMessageID()
	if err := b.store.SavePollOptions(ctx, string(pollID), canonicalJID(target), options); err != nil {
		return "", fmt.Errorf("save poll options: %w", err)
	}
	sentID, err := b.sendMessageFn(ctx, target, msg, whatsmeow.SendRequestExtra{ID: pollID})
	if err == nil && sentID != string(pollID) {
		err = fmt.Errorf("sent as %s, options saved for %s", sentID, pollID)
	}
	if err != nil {
		// A poll that may have been delivered keeps its options so its votes still decode.
		// One that surely was not is forgotten, so it never pushes a delivered poll out of retention.
		if !sendMayHaveBeenDelivered(err) {
			if delErr := b.store.DeletePollOptions(context.WithoutCancel(ctx), string(pollID)); delErr != nil {
				b.log.Warnf("failed to forget options of unsent poll %s: %v", pollID, delErr)
			}
		}
		return "", fmt.Errorf("send poll: %w", err)
	}
	return sentID, nil
}

func (b *WhatsmeowBridge) ForwardMessage(ctx context.Context, messageID, targetChatID string) (string, error) {
	if err := b.beginWrite(ctx); err != nil {
		return "", err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(targetChatID)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errBadRequest, err)
	}
	stored, found, err := b.store.GetMessage(ctx, messageID)
	if err != nil {
		return "", err
	}
	if !found || len(stored.Content) == 0 {
		return "", fmt.Errorf("%w: message %s not cached", errNotFound, messageID)
	}
	msg, err := forwardedCopy(stored.Content)
	if err != nil {
		return "", err
	}
	id, err := b.sendMessageFn(ctx, target, msg)
	if err != nil {
		return "", fmt.Errorf("forward message: %w", err)
	}
	return id, nil
}

func (b *WhatsmeowBridge) ArchiveChat(ctx context.Context, chatID string, archived bool) error {
	if err := b.beginWrite(ctx); err != nil {
		return err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(chatID)
	if err != nil {
		return fmt.Errorf("%w: %v", errBadRequest, err)
	}
	var lastTS time.Time
	var lastKey *waCommon.MessageKey
	if last, found, err := b.store.GetLastChatMessage(ctx, canonicalJID(target)); err == nil && found {
		lastTS = last.Timestamp
		lastKey = &waCommon.MessageKey{
			RemoteJID: proto.String(target.String()),
			FromMe:    proto.Bool(last.FromMe),
			ID:        proto.String(last.ID),
		}
	}
	cli := b.currentClient()
	if cli == nil {
		return errNotReady
	}
	if err := b.ensureLoggedIn(ctx); err != nil {
		return err
	}
	return cli.SendAppState(ctx, appstate.BuildArchive(target, archived, lastTS, lastKey))
}

func (b *WhatsmeowBridge) MuteChat(ctx context.Context, chatID string, muted bool) error {
	if err := b.beginWrite(ctx); err != nil {
		return err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(chatID)
	if err != nil {
		return fmt.Errorf("%w: %v", errBadRequest, err)
	}
	cli := b.currentClient()
	if cli == nil {
		return errNotReady
	}
	if err := b.ensureLoggedIn(ctx); err != nil {
		return err
	}
	return cli.SendAppState(ctx, appstate.BuildMute(target, muted, 0))
}

func (b *WhatsmeowBridge) BlockContact(ctx context.Context, id string, blocked bool) error {
	if err := b.beginWrite(ctx); err != nil {
		return err
	}
	defer b.pairingOpMu.RUnlock()
	target, err := parseInputJID(id)
	if err != nil {
		return fmt.Errorf("%w: %v", errBadRequest, err)
	}
	action := events.BlocklistChangeActionUnblock
	if blocked {
		action = events.BlocklistChangeActionBlock
	}
	cli := b.currentClient()
	if cli == nil {
		return errNotReady
	}
	if err := b.ensureLoggedIn(ctx); err != nil {
		return err
	}
	_, err = cli.UpdateBlocklist(ctx, target, action, "")
	return err
}

func buildContactLabelPatch(target types.JID, name string) appstate.PatchInfo {
	clean := strings.TrimSpace(name)
	return appstate.PatchInfo{
		Type: appstate.WAPatchCriticalUnblockLow,
		Mutations: []appstate.MutationInfo{{
			Index:   []string{appstate.IndexContact, target.String()},
			Version: 2,
			Value: &waSyncAction.SyncActionValue{
				ContactAction: &waSyncAction.ContactAction{
					FullName:                 proto.String(clean),
					FirstName:                proto.String(clean),
					SaveOnPrimaryAddressbook: proto.Bool(false),
				},
			},
		}},
	}
}

func (b *WhatsmeowBridge) SetContactLabel(ctx context.Context, phone, name string) error {
	if err := b.beginWrite(ctx); err != nil {
		return err
	}
	defer b.pairingOpMu.RUnlock()
	cli := b.currentClient()
	if cli == nil {
		return errNotReady
	}
	return b.setContactLabelWithInternals(ctx, phone, name, cli.DangerousInternals())
}

func (b *WhatsmeowBridge) setContactLabelWithInternals(ctx context.Context, phone, name string, internals appStateInternals) error {
	if err := b.ensureLoggedIn(ctx); err != nil {
		return err
	}
	digits := digitsOnly(phone)
	if digits == "" {
		return fmt.Errorf("%w: invalid phone %q", errBadRequest, phone)
	}
	target := types.NewJID(digits, types.DefaultUserServer)
	patch := buildContactLabelPatch(target, name)
	committed, err := b.sendAppStatePatchWithKeyLoop(ctx, patch, waServerSync.SyncdMutation_SET, nil, true, nil, internals)
	if err != nil {
		return fmt.Errorf("send contact label app state: %w", err)
	}
	clean := strings.TrimSpace(name)
	if !b.recordBotContactLabelIfUnchanged(ctx, target, patch, committed, clean) {
		// Post-write sync already applied a newer mutation (e.g. a user rename) at this index.
		return nil
	}
	if b.store != nil {
		_ = b.store.ClearUnreconciledContact(ctx, target.String())
	}
	if cli := b.currentClient(); cli != nil && cli.Store != nil && cli.Store.Contacts != nil {
		_ = cli.Store.Contacts.PutContactName(ctx, target, clean, clean)
	}
	return nil
}

func (b *WhatsmeowBridge) recordBotContactLabelIfUnchanged(
	ctx context.Context,
	target types.JID,
	patch appstate.PatchInfo,
	committed appStateCommittedMutation,
	labelName string,
) bool {
	cli := b.currentClient()
	if cli == nil || cli.Store == nil || cli.Store.AppState == nil || len(committed.keyID) == 0 || len(committed.indexMAC) == 0 || len(committed.valueMAC) == 0 {
		return true
	}
	liveMAC, err := cli.Store.AppState.GetAppStateMutationMAC(ctx, string(patch.Type), committed.indexMAC)
	if err != nil {
		return false
	}
	if !bytes.Equal(liveMAC, committed.valueMAC) {
		return false
	}
	if b.store != nil {
		_ = b.store.SaveBotContactLabel(ctx, target.String(), committed.keyID, committed.indexMAC, committed.valueMAC, labelName)
	}
	return true
}

func buildContactRemovalPatch(target types.JID) appstate.PatchInfo {
	return appstate.PatchInfo{
		Type: appstate.WAPatchCriticalUnblockLow,
		Mutations: []appstate.MutationInfo{{
			Index:   []string{appstate.IndexContact, target.String()},
			Version: 2,
			Value: &waSyncAction.SyncActionValue{
				ContactAction: &waSyncAction.ContactAction{
					FullName:                 proto.String(""),
					SaveOnPrimaryAddressbook: proto.Bool(false),
				},
			},
		}},
	}
}

var (
	errContactLabelChanged        = errors.New("contact label changed before removal retry")
	errContactLabelAlreadyCleared = errors.New("contact label already cleared")
)

func savedNameFromContactInfo(info types.ContactInfo) string {
	savedName := strings.TrimSpace(info.FullName)
	if savedName == "" {
		savedName = strings.TrimSpace(info.FirstName)
	}
	return savedName
}

func (b *WhatsmeowBridge) DeleteContactLabel(ctx context.Context, phone, expectedName string) error {
	if err := b.beginWrite(ctx); err != nil {
		return err
	}
	defer b.pairingOpMu.RUnlock()
	return b.deleteContactLabelWithSender(ctx, phone, expectedName, b.sendAppStateWithOperation)
}

func (b *WhatsmeowBridge) deleteContactLabelWithSender(ctx context.Context, phone, expectedName string, send appStateOperationSender) error {
	if err := b.ensureLoggedIn(ctx); err != nil {
		return err
	}
	digits := digitsOnly(phone)
	if digits == "" {
		return fmt.Errorf("%w: invalid phone %q", errBadRequest, phone)
	}
	cli := b.currentClient()
	if cli == nil || cli.Store == nil || cli.Store.Contacts == nil {
		return errNotReady
	}
	expectedName = strings.TrimSpace(expectedName)
	if expectedName == "" {
		return fmt.Errorf("%w: expectedName is required", errBadRequest)
	}
	target := types.NewJID(digits, types.DefaultUserServer)
	contactInfo, err := cli.Store.Contacts.GetContact(ctx, target)
	if err != nil {
		return fmt.Errorf("read contact before removal: %w", err)
	}
	if savedNameFromContactInfo(contactInfo) != expectedName {
		return nil
	}
	validateAttempt := func(validateCtx context.Context) error {
		latestInfo, err := cli.Store.Contacts.GetContact(validateCtx, target)
		if err != nil {
			return fmt.Errorf("read contact before removal retry: %w", err)
		}
		got := savedNameFromContactInfo(latestInfo)
		if got == "" {
			return errContactLabelAlreadyCleared
		}
		if got != expectedName {
			return errContactLabelChanged
		}
		return nil
	}
	if err := send(ctx, buildContactRemovalPatch(target), waServerSync.SyncdMutation_REMOVE, true, validateAttempt); err != nil {
		if errors.Is(err, errContactLabelChanged) || errors.Is(err, errContactLabelAlreadyCleared) {
			b.log.Infof("contact label removal skipped for %s because the contact name changed", target)
			return nil
		}
		return fmt.Errorf("send contact removal app state: %w", err)
	}
	if latestInfo, readErr := cli.Store.Contacts.GetContact(ctx, target); readErr == nil && savedNameFromContactInfo(latestInfo) == expectedName {
		if surviving, checkErr := b.hasAnyActiveMutationForPatch(ctx, buildContactRemovalPatch(target)); checkErr == nil && !surviving {
			_ = cli.Store.Contacts.PutContactName(ctx, target, "", "")
		}
	}
	return nil
}
