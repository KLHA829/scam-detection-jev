package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func testImage(data []byte) *waE2E.ImageMessage {
	sum := sha256.Sum256(data)
	return &waE2E.ImageMessage{
		DirectPath: proto.String("/private"), Mimetype: proto.String("image/png"),
		FileLength: proto.Uint64(uint64(len(data))), MediaKey: bytes.Repeat([]byte{1}, 32),
		FileEncSHA256: bytes.Repeat([]byte{2}, 32), FileSHA256: sum[:],
		JPEGThumbnail: []byte("not-used"),
	}
}

func TestImageEligibility(t *testing.T) {
	now := time.Now()
	service := &imageService{shadow: true, collect: true, recent: make(map[imageRequest]imageTicket)}
	img := testImage([]byte("image"))
	msg := &waE2E.Message{ImageMessage: img}
	owner := types.NewJID("77", types.DefaultUserServer)
	other := types.NewJID("88", types.DefaultUserServer)
	event := &events.Message{Message: msg, Info: types.MessageInfo{ID: "m1", Timestamp: now, MessageSource: types.MessageSource{Chat: other, Sender: other}}}
	remember := func(e *events.Message) bool {
		return service.remember(e, []byte("cached"), canonicalJID(owner), "99@lid", 1, now)
	}
	for _, change := range []func(*events.Message){
		func(e *events.Message) { e.IsViewOnce = true },
		func(e *events.Message) { e.IsViewOnceV2Extension = true },
		func(e *events.Message) { e.IsEphemeral = true },
		func(e *events.Message) { e.IsLottieSticker = true },
		func(e *events.Message) { e.IsEdit = true },
		func(e *events.Message) { e.Info.Edit = types.EditAttributeMessageEdit },
		func(e *events.Message) { e.Info.Timestamp = now.Add(-imageWindow) },
		func(e *events.Message) { e.Info.Timestamp = now.Add(time.Minute) },
		func(e *events.Message) { e.Info.IsGroup = true },
		func(e *events.Message) { e.Info.IsFromMe = true },
		func(e *events.Message) { e.Info.Chat = owner },
		func(e *events.Message) { e.Info.Chat = types.NewJID("0", types.DefaultUserServer) },
		func(e *events.Message) { e.Info.Chat = types.NewJID("12", types.NewsletterServer) },
		func(e *events.Message) { e.UnavailableRequestID = "history" },
		func(e *events.Message) {
			e.Message = &waE2E.Message{ViewOnceMessage: &waE2E.FutureProofMessage{Message: msg}}
		},
		func(e *events.Message) {
			e.Message = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{ContextInfo: &waE2E.ContextInfo{QuotedMessage: msg}}}
		},
	} {
		e := *event
		change(&e)
		if remember(&e) || len(service.recent) != 0 {
			t.Fatal("excluded media became eligible")
		}
	}
	if !remember(event) || remember(event) {
		t.Fatal("missing eligibility or duplicate replay")
	}
	req := imageRequest{"m1", canonicalJID(other), "shadow"}
	if _, ok := service.take(imageRequest{"m1", canonicalJID(other), "collect"}, now); ok {
		t.Fatal("cross-purpose read")
	}
	if _, ok := service.take(req, now); !ok {
		t.Fatal("first read failed")
	}
	if _, ok := service.take(req, now); ok {
		t.Fatal("second read")
	}
	for _, delay := range []time.Duration{2 * time.Minute, 13 * time.Minute} {
		if service.remember(event, []byte("cached"), canonicalJID(owner), "99@lid", 2, now.Add(delay)) {
			t.Fatal("redelivery granted a fresh ticket")
		}
	}
	event.Info.IsFromMe = true
	event.Info.Chat = owner
	if remember(event) {
		t.Fatal("self image must not emit shadow hint")
	}
	self := imageRequest{"m1", canonicalJID(owner), "collect"}
	if _, ok := service.recent[self]; !ok {
		t.Fatal("self-chat target missing")
	}
	if _, ok := service.take(self, now.Add(imageWindow)); ok {
		t.Fatal("expired ticket")
	}
}

func TestImageCollectionRequiresDirectLiveSelfText(t *testing.T) {
	b, _ := newForwardTestBridge(t)
	me := types.NewJID("77", types.DefaultUserServer)
	b.client.Store.ID = &me
	b.images = &imageService{collect: true, recent: make(map[imageRequest]imageTicket)}
	b.hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": canonicalJID(me)}})
	ch, cancel := b.hub.SubscribeWithCursor(10, b.hub.ready.ID)
	defer cancel()
	text := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text: proto.String("收錄詐騙圖"), ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("image")},
	}}
	for i, evt := range []*events.Message{
		{Message: &waE2E.Message{BotForwardedMessage: &waE2E.FutureProofMessage{Message: text}}},
		{Message: &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{NoteMessage: text}}},
		{Message: text, UnavailableRequestID: "backfill"},
		{Message: text, IsEphemeral: true},
		{Message: text, IsEdit: true},
		{Message: text},
	} {
		evt.Info = types.MessageInfo{ID: fmt.Sprint(i), Timestamp: time.Now(),
			MessageSource: types.MessageSource{Chat: me, Sender: me, IsFromMe: true}}
		b.handleIncomingMessage(evt)
		data, _ := json.Marshal(<-ch)
		if i == 0 && !bytes.Contains(data, []byte(`"isForwarded":true`)) {
			t.Fatal("forwarding marker lost on the way to self-chat")
		}
		if bytes.Contains(data, []byte(`"canCollectImage":true`)) != (i == 5) {
			t.Fatalf("incorrect consent metadata for event %d", i)
		}
	}
}

func TestImageTicketsIsolatePurposesAndResolveOnlyVerifiedSelfAliases(t *testing.T) {
	b, _ := newForwardTestBridge(t)
	me, hidden := types.NewJID("77", types.DefaultUserServer), types.NewJID("99", types.HiddenUserServer)
	b.client.Store.ID, b.client.Store.LID = &me, hidden
	wid, lid := b.selfJIDs()
	s := &imageService{collect: true, shadow: true, recent: make(map[imageRequest]imageTicket)}
	now := time.Now()
	evt := &events.Message{Message: &waE2E.Message{ImageMessage: testImage([]byte("data"))}}
	evt.Info.Chat, evt.Info.Timestamp = types.NewJID("88", types.DefaultUserServer), now
	for i := range 256 {
		evt.Info.ID = fmt.Sprint(i)
		if !s.remember(evt, []byte("image"), wid, lid, 1, now) {
			t.Fatal("missing shadow ticket")
		}
	}
	evt.Info.IsFromMe = true
	for _, pair := range []struct{ sent, replied types.JID }{{me, hidden}, {hidden, me}} {
		evt.Info.Chat, evt.Info.ID = pair.sent, pair.sent.User
		s.remember(evt, []byte("image"), wid, lid, 1, now)
		req := imageRequest{evt.Info.ID, "88@c.us", "collect"}
		if _, ok := b.resolveImageRequest(req); ok {
			t.Fatal("other account eligible")
		}
		req.ChatID = canonicalJID(pair.replied)
		key, ok := b.resolveImageRequest(req)
		ticket, taken := s.take(key, now)
		if !ok || !taken || ticket.chat != canonicalJID(pair.sent) || !s.current(key, ticket, now) {
			t.Fatal("valid self alias rejected or original chat binding lost")
		}
	}
}

func TestImageTicketInvalidatedEvenIfEditStorageFails(t *testing.T) {
	b, _ := newForwardTestBridge(t)
	me := types.NewJID("77", types.DefaultUserServer)
	b.client.Store.ID = &me
	b.images = &imageService{shadow: true, recent: make(map[imageRequest]imageTicket)}
	msg := &waE2E.Message{ImageMessage: testImage([]byte("data"))}
	receive(b, "original", msg)
	req := imageRequest{"original", "85261114444@c.us", "shadow"}
	ticket, ok := b.images.take(req, time.Now())
	if !ok {
		t.Fatal("missing first image ticket")
	}
	if _, err := b.db.Exec(`CREATE TRIGGER fail_edit BEFORE UPDATE ON bridge_messages
		WHEN NEW.edited = 1 BEGIN SELECT RAISE(FAIL, 'test write failure'); END`); err != nil {
		t.Fatal(err)
	}
	receive(b, "edit", editOf("original", &waE2E.Message{Conversation: proto.String("new")}))
	stored, found, err := b.store.GetMessage(t.Context(), "original")
	if err != nil || !found || stored.Edited || b.images.current(req, ticket, time.Now()) {
		t.Fatal("edit did not invalidate the in-flight ticket independently of SQLite")
	}
	receive(b, "original", msg)
	if _, ok := b.images.take(req, time.Now()); ok {
		t.Fatal("stored duplicate reissued a ticket")
	}
}

func TestDirectHeadersAndImageDocuments(t *testing.T) {
	img := testImage([]byte("data"))
	for _, m := range []*waE2E.Message{
		{InstantImageMessage: img},
		{ButtonsMessage: &waE2E.ButtonsMessage{Header: &waE2E.ButtonsMessage_ImageMessage{ImageMessage: img}}},
		{TemplateMessage: &waE2E.TemplateMessage{HydratedTemplate: &waE2E.TemplateMessage_HydratedFourRowTemplate{
			Title: &waE2E.TemplateMessage_HydratedFourRowTemplate_ImageMessage{ImageMessage: img},
		}}},
	} {
		if directImage(m) != img {
			t.Fatal("lost image header")
		}
	}
	doc := &waE2E.DocumentMessage{FileLength: img.FileLength, FileSHA256: img.FileSHA256, FileEncSHA256: img.FileEncSHA256,
		Mimetype: img.Mimetype, DirectPath: img.DirectPath, MediaKey: img.MediaKey}
	if !supportedMedia(directImage(&waE2E.Message{DocumentMessage: doc})) {
		t.Fatal("image document rejected")
	}
	doc.Mimetype = proto.String("application/pdf")
	if supportedMedia(doc) {
		t.Fatal("non-image document admitted")
	}
	img.ViewOnce = proto.Bool(true)
	if directImage(&waE2E.Message{ImageMessage: img}) != nil {
		t.Fatal("inline view-once admitted")
	}
	img.ViewOnce = nil
	img.ContextInfo = &waE2E.ContextInfo{Expiration: proto.Uint32(600)}
	if supportedMedia(img) {
		t.Fatal("disappearing image admitted")
	}
	img.ContextInfo = nil
	img.FileLength = proto.Uint64(imageByteLimit + 1)
	if supportedMedia(img) {
		t.Fatal("oversize")
	}
}

func TestMediaBufferBoundedInPlaceIO(t *testing.T) {
	m := &mediaBuffer{data: make([]byte, 0, 8)}
	if n, err := m.Write([]byte("12345678")); err != nil || n != 8 {
		t.Fatal(err)
	}
	if _, err := m.Write([]byte("9")); err == nil {
		t.Fatal("over capacity")
	}
	if _, err := m.WriteAt([]byte("ab"), 1); err != nil {
		t.Fatal(err)
	}
	if err := m.Truncate(7); err != nil {
		t.Fatal(err)
	}
	info, _ := m.Stat()
	if info.Size() != 7 {
		t.Fatal(info.Size())
	}
	if _, err := m.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(m)
	if err != nil || string(got) != "1ab4567" {
		t.Fatal(string(got), err)
	}
	if err := m.Truncate(9); err == nil {
		t.Fatal("grew beyond capacity")
	}
	if _, err := m.Seek(-9, io.SeekEnd); err == nil {
		t.Fatal("negative seek")
	}
}

func TestBoundedHashSubprocess(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 180, 180))); err != nil {
		t.Fatal(err)
	}
	img := testImage(buf.Bytes())
	download := func(ctx context.Context, _ whatsmeow.DownloadableMessage, f whatsmeow.File) error {
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded download")
		}
		_, err := f.Write(buf.Bytes())
		return err
	}
	s := &imageService{}
	if _, err := s.downloadHash(t.Context(), img, func(_ context.Context, _ whatsmeow.DownloadableMessage, f whatsmeow.File) error {
		_, err := f.Write(make([]byte, buf.Len()+27))
		if err == nil {
			t.Fatal("unbounded write")
		}
		return err
	}); err == nil {
		t.Fatal("oversized download")
	}
	want := hex.EncodeToString(img.FileSHA256)
	s.bin = os.Getenv("TEST_IMAGE_HASH_BIN")
	if s.bin == "" {
		if runtime.GOOS == "windows" {
			t.Skip("shell stub requires POSIX; use TEST_IMAGE_HASH_BIN to run on Windows")
		}
		s.bin = filepath.Join(t.TempDir(), "hashdb-cli")
		script := `#!/bin/sh
test "$1" = hash && test "$2" = - && test -z "$WA_BRIDGE_TOKEN" || exit 2
cat >/dev/null
echo '{"version":"` + imageVersion + `","sha256":"` + want + `","pdq":"` + strings.Repeat("a", 64) + `","quality":0,"width":180,"height":180}'
`
		if err := os.WriteFile(s.bin, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("WA_BRIDGE_TOKEN", "must-not-inherit")
	result, err := s.downloadHash(t.Context(), img, download)
	if err != nil || result.SHA256 != want || result.Width != 180 {
		t.Fatal(result, err)
	}
	img.FileSHA256[0] ^= 1
	if _, err := s.downloadHash(t.Context(), img, download); err == nil {
		t.Fatal("accepted mismatching file")
	}
}

func TestImageHashRouteAndReplayPrivacy(t *testing.T) {
	bridge, _ := newForwardTestBridge(t)
	self := types.NewJID("77", types.DefaultUserServer)
	bridge.client.Store.ID = &self
	bridge.images = &imageService{shadow: true, recent: make(map[imageRequest]imageTicket)}
	bridge.hub.Publish(BridgeEvent{Type: "ready", Data: map[string]any{"selfWid": canonicalJID(self)}})
	ch, cancel := bridge.hub.SubscribeWithCursor(4, bridge.hub.ready.ID)
	defer cancel()
	img := testImage([]byte("image"))
	receive(bridge, "msg", &waE2E.Message{ImageMessage: img})
	ev := <-ch
	data, _ := json.Marshal(ev)
	if !bytes.Contains(data, []byte(`"hasImage":true`)) || bytes.Contains(data, []byte("private")) ||
		bytes.Contains(data, []byte(hex.EncodeToString(img.FileSHA256))) || bytes.Contains(data, []byte("not-used")) {
		t.Fatal("unexpected image event payload")
	}
	h := NewBridgeHandler(bridge, "test-token")
	for _, authorized := range []bool{false, true} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/media/hash", strings.NewReader(`{"messageId":"msg","chatId":"wrong","purpose":"collect"}`))
		expected := http.StatusUnauthorized
		if authorized {
			req.Header.Set("Authorization", "Bearer test-token")
			expected = http.StatusNotFound
		}
		h.ServeHTTP(rec, req)
		if rec.Code != expected {
			t.Fatalf("HTTP %d", rec.Code)
		}
	}
	bridge.mu.Lock()
	bridge.connGen++
	bridge.mu.Unlock()
	if _, err := bridge.hashImage(t.Context(), imageRequest{"msg", "85261114444@c.us", "shadow"}); err == nil {
		t.Fatal("old session")
	}
	bridge.images = &imageService{shadow: true, recent: make(map[imageRequest]imageTicket)}
	receive(bridge, "msg", &waE2E.Message{ImageMessage: img})
	if len(bridge.images.recent) != 0 {
		t.Fatal("a redelivery after reconnect must not renew an old ticket")
	}
}
