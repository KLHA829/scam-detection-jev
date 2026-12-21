package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

const (
	maxStoredPolls       = 5000
	maxStoredMessages    = 10000
	maxJournalEvents     = 10000
	defaultPruneInterval = 200
)

type StoredMessage struct {
	ID        string
	ChatJID   string
	SenderJID string
	FromMe    bool
	MsgType   string
	Body      string
	Timestamp time.Time
	// Content is the marshalled waE2E.Message content, kept so the message can be forwarded as received.
	Content []byte
	// Edited marks a row written by an edit; a redelivered original must not overwrite it.
	Edited bool
}

type BridgeStore struct {
	db                  *sql.DB
	maxStoredMessages   int
	maxStoredPolls      int
	pruneInterval       int
	messageWrites       atomic.Int64
	pollWrites          atomic.Int64
	messagePrunePending atomic.Bool
	pollPrunePending    atomic.Bool
	maxJournalEvents    int
	journalWrites       atomic.Int64
	journalPrunePending atomic.Bool
}

const metaKeyStoreID = "store_id"

func NewBridgeStore(ctx context.Context, db *sql.DB) (*BridgeStore, error) {
	return newBridgeStoreWithLimits(ctx, db, maxStoredMessages, maxStoredPolls, defaultPruneInterval)
}

func newBridgeStoreWithLimits(ctx context.Context, db *sql.DB, maxMessages, maxPolls, pruneInterval int) (*BridgeStore, error) {
	if db == nil {
		return nil, errors.New("sqlite db is required")
	}
	schema := `
CREATE TABLE IF NOT EXISTS bridge_polls (
	poll_id TEXT PRIMARY KEY,
	chat_jid TEXT NOT NULL,
	options_json TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bridge_polls_created ON bridge_polls(created_at);

CREATE TABLE IF NOT EXISTS bridge_messages (
	msg_id TEXT PRIMARY KEY,
	chat_jid TEXT NOT NULL,
	sender_jid TEXT NOT NULL,
	from_me INTEGER NOT NULL,
	msg_type TEXT NOT NULL DEFAULT 'chat',
	body TEXT NOT NULL,
	ts_unix INTEGER NOT NULL,
	content BLOB,
	edited INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bridge_messages_chat_ts ON bridge_messages(chat_jid, ts_unix DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_messages_ts ON bridge_messages(ts_unix);

CREATE TABLE IF NOT EXISTS bridge_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bridge_archive_state (
	our_jid TEXT NOT NULL DEFAULT '',
	chat_jid TEXT NOT NULL,
	archived INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (our_jid, chat_jid)
);

CREATE TABLE IF NOT EXISTS bridge_bot_contact_labels (
	jid TEXT NOT NULL,
	key_id BLOB NOT NULL,
	index_mac BLOB NOT NULL,
	value_mac BLOB NOT NULL,
	label_name TEXT NOT NULL,
	PRIMARY KEY (jid, key_id)
);

CREATE TABLE IF NOT EXISTS bridge_unreconciled_contacts (
	jid TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS bridge_event_journal (
	log_id INTEGER PRIMARY KEY AUTOINCREMENT,
	epoch TEXT NOT NULL,
	seq INTEGER NOT NULL,
	type TEXT NOT NULL,
	data_json TEXT NOT NULL,
	at_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bridge_event_journal_cursor ON bridge_event_journal(epoch, seq);
`
	if _, err := db.ExecContext(ctx, schema); err != nil {
		return nil, fmt.Errorf("init bridge schema: %w", err)
	}
	if err := ensureBridgeMessagesColumns(ctx, db); err != nil {
		return nil, err
	}
	if err := ensureBridgeArchiveStateColumns(ctx, db); err != nil {
		return nil, err
	}
	if err := ensureBridgeEventJournalColumns(ctx, db); err != nil {
		return nil, err
	}
	s := &BridgeStore{
		db:                db,
		maxStoredMessages: maxMessages,
		maxStoredPolls:    maxPolls,
		pruneInterval:     pruneInterval,
		maxJournalEvents:  maxJournalEvents,
	}
	if err := s.pruneMessages(ctx); err != nil {
		s.messagePrunePending.Store(true)
	}
	if err := s.prunePolls(ctx); err != nil {
		s.pollPrunePending.Store(true)
	}
	if err := s.pruneJournal(ctx); err != nil {
		s.journalPrunePending.Store(true)
	}
	return s, nil
}

func ensureBridgeMessagesColumns(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(bridge_messages)`)
	if err != nil {
		return fmt.Errorf("inspect bridge_messages schema: %w", err)
	}
	defer func() { _ = rows.Close() }()

	hasMsgType, hasContent, hasEdited := false, false, false
	for rows.Next() {
		var (
			cid        int
			name       string
			colType    string
			notNull    int
			defaultVal sql.NullString
			pk         int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &defaultVal, &pk); err != nil {
			return fmt.Errorf("scan bridge_messages column: %w", err)
		}
		switch name {
		case "msg_type":
			hasMsgType = true
		case "content":
			hasContent = true
		case "edited":
			hasEdited = true
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate bridge_messages columns: %w", err)
	}
	if !hasMsgType {
		if _, err := db.ExecContext(ctx, `ALTER TABLE bridge_messages ADD COLUMN msg_type TEXT NOT NULL DEFAULT 'unknown'`); err != nil {
			return fmt.Errorf("migrate bridge_messages.msg_type: %w", err)
		}
	}
	if !hasContent {
		if _, err := db.ExecContext(ctx, `ALTER TABLE bridge_messages ADD COLUMN content BLOB`); err != nil {
			return fmt.Errorf("migrate bridge_messages.content: %w", err)
		}
		if err := backfillTextContent(ctx, db); err != nil {
			return fmt.Errorf("migrate bridge_messages.content: %w", err)
		}
	}
	if !hasEdited {
		// The column and its backfill commit together, so an interrupted upgrade retries both.
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("migrate bridge_messages.edited: %w", err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(ctx, `ALTER TABLE bridge_messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("migrate bridge_messages.edited: %w", err)
		}
		if err := backfillEdited(ctx, tx); err != nil {
			return fmt.Errorf("migrate bridge_messages.edited: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("migrate bridge_messages.edited: %w", err)
		}
	}
	return nil
}

// backfillEdited marks rows cached before the edited column existed. An older
// bridge stored edits like originals, so every row it could read counts as
// edited and a redelivered original never overwrites it. A row with an empty
// body stays unmarked only when it was unreadable: no stored content, or content
// that now yields text. Its redelivered original is then reviewed again. An empty
// body with nothing readable in its content is a cleared caption and stays edited.
func backfillEdited(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `UPDATE bridge_messages SET edited = 1 WHERE body != ''`); err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT msg_id, content FROM bridge_messages WHERE body = '' AND content IS NOT NULL`)
	if err != nil {
		return err
	}
	var cleared []string
	for rows.Next() {
		var id string
		var content []byte
		if err := rows.Scan(&id, &content); err != nil {
			_ = rows.Close()
			return err
		}
		msg := &waE2E.Message{}
		if proto.Unmarshal(content, msg) == nil && extractMessageContent(msg).body == "" {
			cleared = append(cleared, id)
		}
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range cleared {
		if _, err := tx.ExecContext(ctx, `UPDATE bridge_messages SET edited = 1 WHERE msg_id = ?`, id); err != nil {
			return err
		}
	}
	return nil
}

// backfillTextContent rebuilds the content of text rows cached before the
// content column existed; their body is the whole message, so they stay
// forwardable. Other kinds never kept their payload and stay without content.
func backfillTextContent(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `SELECT msg_id, body FROM bridge_messages WHERE msg_type = 'chat' AND content IS NULL`)
	if err != nil {
		return err
	}
	type textRow struct{ id, body string }
	var texts []textRow
	for rows.Next() {
		var r textRow
		if err := rows.Scan(&r.id, &r.body); err != nil {
			_ = rows.Close()
			return err
		}
		texts = append(texts, r)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, r := range texts {
		content := marshalContent(storableContent(&waE2E.Message{Conversation: proto.String(r.body)}))
		if _, err := tx.ExecContext(ctx, `UPDATE bridge_messages SET content = ? WHERE msg_id = ?`, content, r.id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func ensureBridgeEventJournalColumns(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(bridge_event_journal)`)
	if err != nil {
		return fmt.Errorf("inspect bridge_event_journal schema: %w", err)
	}
	defer func() { _ = rows.Close() }()

	hasAtMS := false
	for rows.Next() {
		var (
			cid        int
			name       string
			colType    string
			notNull    int
			defaultVal sql.NullString
			pk         int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &defaultVal, &pk); err != nil {
			return fmt.Errorf("scan bridge_event_journal column: %w", err)
		}
		if name == "at_ms" {
			hasAtMS = true
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate bridge_event_journal columns: %w", err)
	}
	if !hasAtMS {
		if _, err := db.ExecContext(ctx, `ALTER TABLE bridge_event_journal ADD COLUMN at_ms INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("add bridge_event_journal.at_ms: %w", err)
		}
	}
	return nil
}

func ensureBridgeArchiveStateColumns(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(bridge_archive_state)`)
	if err != nil {
		return fmt.Errorf("inspect bridge_archive_state schema: %w", err)
	}
	defer func() { _ = rows.Close() }()

	hasOurJID := false
	for rows.Next() {
		var (
			cid        int
			name       string
			colType    string
			notNull    int
			defaultVal sql.NullString
			pk         int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &defaultVal, &pk); err != nil {
			return fmt.Errorf("scan bridge_archive_state column: %w", err)
		}
		if name == "our_jid" {
			hasOurJID = true
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate bridge_archive_state columns: %w", err)
	}
	if !hasOurJID {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin bridge_archive_state migration: %w", err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(ctx, `
ALTER TABLE bridge_archive_state RENAME TO bridge_archive_state_old;
CREATE TABLE bridge_archive_state (
	our_jid TEXT NOT NULL DEFAULT '',
	chat_jid TEXT NOT NULL,
	archived INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (our_jid, chat_jid)
);
INSERT INTO bridge_archive_state (our_jid, chat_jid, archived, updated_at)
SELECT COALESCE((SELECT jid FROM whatsmeow_device LIMIT 1), ''), chat_jid, archived, updated_at
FROM bridge_archive_state_old;
DROP TABLE bridge_archive_state_old;`); err != nil {
			return fmt.Errorf("migrate bridge_archive_state.our_jid: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit bridge_archive_state migration: %w", err)
		}
	}
	var oldTable string
	err = db.QueryRowContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name='bridge_archive_state_old'`).Scan(&oldTable)
	if err == nil && oldTable == "bridge_archive_state_old" {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin bridge_archive_state_old recovery: %w", err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(ctx, `
INSERT OR IGNORE INTO bridge_archive_state (our_jid, chat_jid, archived, updated_at)
SELECT COALESCE((SELECT jid FROM whatsmeow_device LIMIT 1), ''), chat_jid, archived, updated_at
FROM bridge_archive_state_old;
DROP TABLE bridge_archive_state_old;`); err != nil {
			return fmt.Errorf("recover bridge_archive_state_old: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit bridge_archive_state_old recovery: %w", err)
		}
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("check bridge_archive_state_old: %w", err)
	}
	return nil
}

func writeHitsPruneInterval(counter *atomic.Int64, interval int) bool {
	if interval <= 0 {
		interval = 1
	}
	return counter.Add(1)%int64(interval) == 0
}

func shouldRunPrune(counter *atomic.Int64, pending *atomic.Bool, interval int) bool {
	hit := writeHitsPruneInterval(counter, interval)
	wasPending := pending.Swap(false)
	return hit || wasPending
}

func (s *BridgeStore) pruneMessages(ctx context.Context) error {
	_, err := s.db.ExecContext(
		ctx,
		`DELETE FROM bridge_messages WHERE rowid IN (
			SELECT rowid FROM bridge_messages ORDER BY ts_unix DESC, rowid DESC LIMIT -1 OFFSET ?
		)`,
		s.maxStoredMessages,
	)
	return err
}

func (s *BridgeStore) prunePolls(ctx context.Context) error {
	_, err := s.db.ExecContext(
		ctx,
		`DELETE FROM bridge_polls WHERE rowid IN (
			SELECT rowid FROM bridge_polls ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
		)`,
		s.maxStoredPolls,
	)
	return err
}

func (s *BridgeStore) GetArchiveState(ctx context.Context, ourJID, chatJID string) (bool, bool, error) {
	var archived bool
	err := s.db.QueryRowContext(ctx, `SELECT archived FROM bridge_archive_state WHERE our_jid=$1 AND chat_jid=$2`, ourJID, chatJID).Scan(&archived)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, fmt.Errorf("get archive state: %w", err)
	}
	return archived, true, nil
}

func (s *BridgeStore) PutArchiveState(ctx context.Context, ourJID, chatJID string, archived bool) error {
	_, err := s.db.ExecContext(ctx, `
INSERT INTO bridge_archive_state (our_jid, chat_jid, archived, updated_at) VALUES ($1, $2, $3, $4)
ON CONFLICT(our_jid, chat_jid) DO UPDATE SET archived=excluded.archived, updated_at=excluded.updated_at
`, ourJID, chatJID, archived, time.Now().Unix())
	if err != nil {
		return fmt.Errorf("put archive state: %w", err)
	}
	return nil
}

func (s *BridgeStore) SavePollOptions(ctx context.Context, pollID, chatJID string, options []string) error {
	if pollID == "" {
		return errors.New("poll_id is required")
	}
	encoded, err := json.Marshal(options)
	if err != nil {
		return fmt.Errorf("marshal poll options: %w", err)
	}
	now := time.Now().UnixMilli()
	_, err = s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_polls(poll_id, chat_jid, options_json, created_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(poll_id) DO UPDATE SET chat_jid = excluded.chat_jid, options_json = excluded.options_json, created_at = excluded.created_at`,
		pollID, chatJID, string(encoded), now,
	)
	if err != nil {
		return fmt.Errorf("save poll options: %w", err)
	}
	if shouldRunPrune(&s.pollWrites, &s.pollPrunePending, s.pruneInterval) {
		if err := s.prunePolls(ctx); err != nil {
			s.pollPrunePending.Store(true)
		}
	}
	return nil
}

// DeletePollOptions forgets options saved for a poll that was never sent.
func (s *BridgeStore) DeletePollOptions(ctx context.Context, pollID string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM bridge_polls WHERE poll_id = ?`, pollID); err != nil {
		return fmt.Errorf("delete poll options: %w", err)
	}
	return nil
}

func (s *BridgeStore) GetPollOptions(ctx context.Context, pollID string) ([]string, bool, error) {
	if pollID == "" {
		return nil, false, nil
	}
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT options_json FROM bridge_polls WHERE poll_id = ?`, pollID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("query poll options: %w", err)
	}
	var options []string
	if err := json.Unmarshal([]byte(raw), &options); err != nil {
		return nil, false, fmt.Errorf("unmarshal poll options: %w", err)
	}
	return options, true, nil
}

func ResolvePollVoteOptions(options []string, selectedHashes [][]byte) []string {
	if len(options) == 0 || len(selectedHashes) == 0 {
		return nil
	}
	byHash := make(map[string]string, len(options))
	for _, opt := range options {
		sum := sha256.Sum256([]byte(opt))
		byHash[hex.EncodeToString(sum[:])] = opt
	}
	resolved := make([]string, 0, len(selectedHashes))
	for _, h := range selectedHashes {
		if name, ok := byHash[hex.EncodeToString(h)]; ok {
			resolved = append(resolved, name)
		}
	}
	return resolved
}

func (s *BridgeStore) SaveMessage(ctx context.Context, msg StoredMessage) error {
	if msg.ID == "" {
		return nil
	}
	fromMe := 0
	if msg.FromMe {
		fromMe = 1
	}
	edited := 0
	if msg.Edited {
		edited = 1
	}
	msgType := msg.MsgType
	if msgType == "" {
		msgType = "chat"
	}
	ts := msg.Timestamp
	if ts.IsZero() {
		ts = time.Now()
	}
	// A message keeps the time it was sent: an edit (or a replay) of the same msg_id updates
	// its content but never moves it later in the chat, whichever copy arrives first.
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_messages(msg_id, chat_jid, sender_jid, from_me, msg_type, body, ts_unix, content, edited)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(msg_id) DO UPDATE SET chat_jid = excluded.chat_jid, sender_jid = excluded.sender_jid, from_me = excluded.from_me, msg_type = excluded.msg_type, body = excluded.body, ts_unix = MIN(ts_unix, excluded.ts_unix), content = excluded.content, edited = MAX(edited, excluded.edited)`,
		msg.ID, msg.ChatJID, msg.SenderJID, fromMe, msgType, msg.Body, ts.Unix(), msg.Content, edited,
	)
	if err != nil {
		return fmt.Errorf("save message: %w", err)
	}
	if shouldRunPrune(&s.messageWrites, &s.messagePrunePending, s.pruneInterval) {
		if err := s.pruneMessages(ctx); err != nil {
			s.messagePrunePending.Store(true)
		}
	}
	return nil
}

func (s *BridgeStore) GetMessage(ctx context.Context, msgID string) (StoredMessage, bool, error) {
	if msgID == "" {
		return StoredMessage{}, false, nil
	}
	var out StoredMessage
	var fromMe, edited int
	var tsUnix int64
	err := s.db.QueryRowContext(
		ctx,
		`SELECT msg_id, chat_jid, sender_jid, from_me, msg_type, body, ts_unix, content, edited FROM bridge_messages WHERE msg_id = ?`,
		msgID,
	).Scan(&out.ID, &out.ChatJID, &out.SenderJID, &fromMe, &out.MsgType, &out.Body, &tsUnix, &out.Content, &edited)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredMessage{}, false, nil
	}
	if err != nil {
		return StoredMessage{}, false, fmt.Errorf("query message: %w", err)
	}
	out.FromMe = fromMe != 0
	out.Edited = edited != 0
	out.Timestamp = time.Unix(tsUnix, 0)
	return out, true, nil
}

func (s *BridgeStore) GetLastChatMessage(ctx context.Context, chatJID string) (StoredMessage, bool, error) {
	if chatJID == "" {
		return StoredMessage{}, false, nil
	}
	var out StoredMessage
	var fromMe int
	var tsUnix int64
	err := s.db.QueryRowContext(
		ctx,
		`SELECT msg_id, chat_jid, sender_jid, from_me, msg_type, body, ts_unix
		 FROM bridge_messages WHERE chat_jid = ? ORDER BY ts_unix DESC, rowid DESC LIMIT 1`,
		chatJID,
	).Scan(&out.ID, &out.ChatJID, &out.SenderJID, &fromMe, &out.MsgType, &out.Body, &tsUnix)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredMessage{}, false, nil
	}
	if err != nil {
		return StoredMessage{}, false, fmt.Errorf("query last chat message: %w", err)
	}
	out.FromMe = fromMe != 0
	out.Timestamp = time.Unix(tsUnix, 0)
	return out, true, nil
}

type BotContactLabelRecord struct {
	JID       string
	KeyID     []byte
	IndexMAC  []byte
	ValueMAC  []byte
	LabelName string
}

func (s *BridgeStore) SaveBotContactLabel(ctx context.Context, jid string, keyID, indexMAC, valueMAC []byte, labelName string) error {
	if s == nil || s.db == nil || jid == "" || len(keyID) == 0 || len(indexMAC) == 0 || len(valueMAC) == 0 {
		return nil
	}
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_bot_contact_labels (jid, key_id, index_mac, value_mac, label_name)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(jid, key_id) DO UPDATE SET
			index_mac = excluded.index_mac,
			value_mac = excluded.value_mac,
			label_name = excluded.label_name`,
		jid,
		keyID,
		indexMAC,
		valueMAC,
		labelName,
	)
	if err != nil {
		return fmt.Errorf("save bot contact label: %w", err)
	}
	return nil
}

func (s *BridgeStore) ListBotContactLabels(ctx context.Context, jid string) ([]BotContactLabelRecord, error) {
	if s == nil || s.db == nil || jid == "" {
		return nil, nil
	}
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT key_id, index_mac, value_mac, label_name FROM bridge_bot_contact_labels WHERE jid = ?`,
		jid,
	)
	if err != nil {
		return nil, fmt.Errorf("list bot contact labels: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []BotContactLabelRecord
	for rows.Next() {
		rec := BotContactLabelRecord{JID: jid}
		if err := rows.Scan(&rec.KeyID, &rec.IndexMAC, &rec.ValueMAC, &rec.LabelName); err != nil {
			return nil, fmt.Errorf("scan bot contact label: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate bot contact labels: %w", err)
	}
	return out, nil
}

func (s *BridgeStore) DeleteBotContactLabel(ctx context.Context, jid string, keyID []byte) error {
	if s == nil || s.db == nil || jid == "" || len(keyID) == 0 {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM bridge_bot_contact_labels WHERE jid = ? AND key_id = ?`, jid, keyID)
	if err != nil {
		return fmt.Errorf("delete bot contact label: %w", err)
	}
	return nil
}

func (s *BridgeStore) MarkUnreconciledContact(ctx context.Context, jid string) error {
	if s == nil || s.db == nil || jid == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO bridge_unreconciled_contacts (jid) VALUES (?) ON CONFLICT(jid) DO NOTHING`, jid)
	if err != nil {
		return fmt.Errorf("mark unreconciled contact: %w", err)
	}
	return nil
}

func (s *BridgeStore) ClearUnreconciledContact(ctx context.Context, jid string) error {
	if s == nil || s.db == nil || jid == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM bridge_unreconciled_contacts WHERE jid = ?`, jid)
	if err != nil {
		return fmt.Errorf("clear unreconciled contact: %w", err)
	}
	return nil
}

func (s *BridgeStore) HasUnreconciledContact(ctx context.Context, jid string) (bool, error) {
	if s == nil || s.db == nil || jid == "" {
		return false, nil
	}
	var found int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM bridge_unreconciled_contacts WHERE jid = ? LIMIT 1`, jid).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("query unreconciled contact: %w", err)
	}
	return true, nil
}

func (s *BridgeStore) GetMeta(ctx context.Context, key string) (string, bool, error) {
	if key == "" {
		return "", false, nil
	}
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM bridge_meta WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("get meta %q: %w", key, err)
	}
	return val, true, nil
}

// StoreID returns this database's durable identity, created on first use. SSE
// cursors are only meaningful against the journal of the same database.
func (s *BridgeStore) StoreID(ctx context.Context) (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate store id: %w", err)
	}
	if _, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
		metaKeyStoreID, hex.EncodeToString(buf[:]),
	); err != nil {
		return "", fmt.Errorf("init store id: %w", err)
	}
	id, _, err := s.GetMeta(ctx, metaKeyStoreID)
	return id, err
}

func (s *BridgeStore) SetMeta(ctx context.Context, key, value string) error {
	if key == "" {
		return errors.New("meta key is required")
	}
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bridge_meta(key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, value,
	)
	if err != nil {
		return fmt.Errorf("set meta %q: %w", key, err)
	}
	return nil
}

func (s *BridgeStore) DeleteMeta(ctx context.Context, key string) error {
	if key == "" {
		return errors.New("meta key is required")
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM bridge_meta WHERE key = ?`, key); err != nil {
		return fmt.Errorf("delete meta %q: %w", key, err)
	}
	return nil
}

// ResetAccountState clears all account-scoped state (cached messages, polls,
// archive state, bot contact labels, unreconciled markers, event journal, and
// non-store_id metadata) and rotates store_id so SSE clients discard any
// cursor from the logged-out account.
func (s *BridgeStore) ResetAccountState(ctx context.Context) (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate store id: %w", err)
	}
	newID := hex.EncodeToString(buf[:])

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", fmt.Errorf("begin account reset tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	statements := []string{
		`DELETE FROM bridge_event_journal`,
		`DELETE FROM bridge_messages`,
		`DELETE FROM bridge_polls`,
		`DELETE FROM bridge_archive_state`,
		`DELETE FROM bridge_bot_contact_labels`,
		`DELETE FROM bridge_unreconciled_contacts`,
		`DELETE FROM bridge_meta WHERE key != ?`,
	}
	for i, stmt := range statements {
		var execErr error
		if i == len(statements)-1 {
			_, execErr = tx.ExecContext(ctx, stmt, metaKeyStoreID)
		} else {
			_, execErr = tx.ExecContext(ctx, stmt)
		}
		if execErr != nil {
			return "", fmt.Errorf("reset account state (%d): %w", i, execErr)
		}
	}
	if _, err := tx.ExecContext(
		ctx,
		`INSERT INTO bridge_meta(key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		metaKeyStoreID, newID,
	); err != nil {
		return "", fmt.Errorf("rotate store id: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return "", fmt.Errorf("commit account reset tx: %w", err)
	}
	return newID, nil
}
