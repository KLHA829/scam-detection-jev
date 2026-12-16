package main

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

type sentMessage struct {
	to  types.JID
	msg *waE2E.Message
}

func newForwardTestBridge(t *testing.T) (*WhatsmeowBridge, *[]sentMessage) {
	t.Helper()
	bridge, err := NewWhatsmeowBridge(context.Background(), filepath.Join(t.TempDir(), "forward.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })
	sent := &[]sentMessage{}
	bridge.sendMessageFn = func(_ context.Context, to types.JID, msg *waE2E.Message, _ ...whatsmeow.SendRequestExtra) (string, error) {
		*sent = append(*sent, sentMessage{to: to, msg: msg})
		return "sent-1", nil
	}
	bridge.mu.Lock()
	bridge.connected = true
	bridge.loggedIn = true
	bridge.mu.Unlock()
	return bridge, sent
}

func receive(bridge *WhatsmeowBridge, id string, msg *waE2E.Message) {
	sender := types.NewJID("85261114444", types.DefaultUserServer)
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: sender, Sender: sender},
			ID:            types.MessageID(id),
			Timestamp:     time.Now(),
		},
		Message: msg,
	})
}

func forwardedContext(score uint32) *waE2E.ContextInfo {
	return &waE2E.ContextInfo{IsForwarded: proto.Bool(true), ForwardingScore: proto.Uint32(score)}
}

func TestForwardMessageResendsOriginalContentOfEveryKind(t *testing.T) {
	lure := "Pay now https://evil.example/x"
	quoted := &waE2E.ContextInfo{StanzaID: proto.String("quoted-1"), ForwardingScore: proto.Uint32(2), IsForwarded: proto.Bool(true)}
	image := func(ci *waE2E.ContextInfo) *waE2E.ImageMessage {
		return &waE2E.ImageMessage{
			Caption:       proto.String(lure),
			URL:           proto.String("https://mmg.whatsapp.net/v/t62/img"),
			DirectPath:    proto.String("/v/t62/img"),
			MediaKey:      []byte("media-key-32-bytes-media-key-32b"),
			FileSHA256:    []byte("file-sha"),
			FileEncSHA256: []byte("file-enc-sha"),
			Mimetype:      proto.String("image/jpeg"),
			ContextInfo:   ci,
		}
	}
	document := &waE2E.DocumentMessage{
		Caption:    proto.String(lure),
		FileName:   proto.String("invoice.pdf"),
		DirectPath: proto.String("/v/t62/doc"),
		MediaKey:   []byte("doc-key"),
	}
	cases := []struct {
		name     string
		received *waE2E.Message
		want     *waE2E.Message
	}{
		{
			"plain text",
			&waE2E.Message{Conversation: proto.String(lure)},
			&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(lure), ContextInfo: forwardedContext(1)}},
		},
		{
			"quoted text already forwarded twice",
			&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(lure), ContextInfo: quoted}},
			&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(lure), ContextInfo: forwardedContext(3)}},
		},
		{
			"image with caption keeps media keys",
			&waE2E.Message{ImageMessage: image(nil), MessageContextInfo: &waE2E.MessageContextInfo{MessageSecret: []byte("secret")}},
			&waE2E.Message{ImageMessage: image(forwardedContext(1))},
		},
		{
			"ephemeral document caption",
			&waE2E.Message{EphemeralMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{DocumentMessage: document}}},
			&waE2E.Message{DocumentMessage: func() *waE2E.DocumentMessage {
				d := proto.Clone(document).(*waE2E.DocumentMessage)
				d.ContextInfo = forwardedContext(1)
				return d
			}()},
		},
		{
			"vcard",
			&waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("HSBC"), Vcard: proto.String("BEGIN:VCARD\nTEL:+85261234567\nEND:VCARD")}},
			&waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("HSBC"), Vcard: proto.String("BEGIN:VCARD\nTEL:+85261234567\nEND:VCARD"), ContextInfo: forwardedContext(1)}},
		},
		{
			"location",
			&waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(22.3), DegreesLongitude: proto.Float64(114.2), Name: proto.String("取件點"), URL: proto.String("https://evil.example/map")}},
			&waE2E.Message{LocationMessage: &waE2E.LocationMessage{DegreesLatitude: proto.Float64(22.3), DegreesLongitude: proto.Float64(114.2), Name: proto.String("取件點"), URL: proto.String("https://evil.example/map"), ContextInfo: forwardedContext(1)}},
		},
		{
			"buttons",
			&waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{ContentText: proto.String(lure), Buttons: []*waE2E.ButtonsMessage_Button{{ButtonText: &waE2E.ButtonsMessage_Button_ButtonText{DisplayText: proto.String("立即領取")}}}}},
			&waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{ContentText: proto.String(lure), Buttons: []*waE2E.ButtonsMessage_Button{{ButtonText: &waE2E.ButtonsMessage_Button_ButtonText{DisplayText: proto.String("立即領取")}}}, ContextInfo: forwardedContext(1)}},
		},
		{
			"poll v4",
			&waE2E.Message{PollCreationMessageV4: &waE2E.FutureProofMessage{Message: &waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{Name: proto.String(lure), Options: []*waE2E.PollCreationMessage_Option{{OptionName: proto.String("立即領取")}}}}}},
			&waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{Name: proto.String(lure), Options: []*waE2E.PollCreationMessage_Option{{OptionName: proto.String("立即領取")}}, ContextInfo: forwardedContext(1)}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bridge, sent := newForwardTestBridge(t)
			receive(bridge, "msg-1", tc.received)
			id, err := bridge.ForwardMessage(context.Background(), "msg-1", "85299990000@c.us")
			if err != nil {
				t.Fatalf("ForwardMessage: %v", err)
			}
			if id != "sent-1" || len(*sent) != 1 {
				t.Fatalf("expected one send returning its id, got id=%q sends=%d", id, len(*sent))
			}
			got := (*sent)[0]
			if got.to.String() != "85299990000@s.whatsapp.net" {
				t.Fatalf("forward target = %s", got.to)
			}
			if !proto.Equal(got.msg, tc.want) {
				t.Fatalf("forwarded message\n got: %v\nwant: %v", got.msg, tc.want)
			}
		})
	}
}

func TestForwardMessageAfterCaptionEditSendsEditedCaptionWithOriginalMedia(t *testing.T) {
	bridge, sent := newForwardTestBridge(t)
	receive(bridge, "img-1", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Caption:    proto.String("hello"),
		DirectPath: proto.String("/v/t62/img"),
		MediaKey:   []byte("media-key"),
	}})
	receive(bridge, "edit-1", &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		Key:           &waCommon.MessageKey{ID: proto.String("img-1")},
		EditedMessage: &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("Pay now https://evil.example/x")}},
	}})
	if _, err := bridge.ForwardMessage(context.Background(), "img-1", "85299990000@c.us"); err != nil {
		t.Fatalf("ForwardMessage: %v", err)
	}
	want := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Caption:     proto.String("Pay now https://evil.example/x"),
		DirectPath:  proto.String("/v/t62/img"),
		MediaKey:    []byte("media-key"),
		ContextInfo: forwardedContext(1),
	}}
	if len(*sent) != 1 || !proto.Equal((*sent)[0].msg, want) {
		t.Fatalf("forwarded after edit = %v, want %v", *sent, want)
	}
}

func TestForwardMessageAfterTextEditDropsOldLinkPreview(t *testing.T) {
	bridge, sent := newForwardTestBridge(t)
	receive(bridge, "txt-1", &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:          proto.String("Pay now https://evil.example/x"),
		MatchedText:   proto.String("https://evil.example/x"),
		Title:         proto.String("Evil Bank"),
		JPEGThumbnail: []byte("thumb"),
	}})
	receive(bridge, "edit-1", &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		Key:           &waCommon.MessageKey{ID: proto.String("txt-1")},
		EditedMessage: &waE2E.Message{Conversation: proto.String("sorry, wrong chat")},
	}})
	if _, err := bridge.ForwardMessage(context.Background(), "txt-1", "85299990000@c.us"); err != nil {
		t.Fatalf("ForwardMessage: %v", err)
	}
	want := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text:        proto.String("sorry, wrong chat"),
		ContextInfo: forwardedContext(1),
	}}
	if len(*sent) != 1 || !proto.Equal((*sent)[0].msg, want) {
		t.Fatalf("forwarded after edit = %v, want %v", *sent, want)
	}
}

func TestForwardMessageNeverForwardsViewOnceMedia(t *testing.T) {
	bridge, sent := newForwardTestBridge(t)
	receive(bridge, "once-1", &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: &waE2E.Message{
		ImageMessage: &waE2E.ImageMessage{Caption: proto.String("Pay now"), MediaKey: []byte("media-key"), ViewOnce: proto.Bool(true)},
	}}})
	if _, err := bridge.ForwardMessage(context.Background(), "once-1", "85299990000@c.us"); !errors.Is(err, errNotForwardable) {
		t.Fatalf("ForwardMessage view-once err = %v, want errNotForwardable", err)
	}
	if len(*sent) != 0 {
		t.Fatalf("view-once media was sent: %v", *sent)
	}
}

func TestForwardMessageSurvivesBridgeRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "restart.db")
	first, err := NewWhatsmeowBridge(context.Background(), dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	receive(first, "vcard-1", &waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("HSBC")}})
	_ = first.Close()

	second, err := NewWhatsmeowBridge(context.Background(), dbPath, "ERROR")
	if err != nil {
		t.Fatalf("reopen bridge: %v", err)
	}
	defer func() { _ = second.Close() }()
	var got *waE2E.Message
	second.sendMessageFn = func(_ context.Context, _ types.JID, msg *waE2E.Message, _ ...whatsmeow.SendRequestExtra) (string, error) {
		got = msg
		return "sent-2", nil
	}
	second.mu.Lock()
	second.connected, second.loggedIn = true, true
	second.mu.Unlock()
	if _, err := second.ForwardMessage(context.Background(), "vcard-1", "85299990000@c.us"); err != nil {
		t.Fatalf("ForwardMessage after restart: %v", err)
	}
	want := &waE2E.Message{ContactMessage: &waE2E.ContactMessage{DisplayName: proto.String("HSBC"), ContextInfo: forwardedContext(1)}}
	if !proto.Equal(got, want) {
		t.Fatalf("forwarded after restart = %v, want %v", got, want)
	}
}

func TestBridgeStoreAddsContentColumnToExistingCache(t *testing.T) {
	ctx := context.Background()
	db, err := openBridgeSQLite(ctx, filepath.Join(t.TempDir(), "old.db"))
	if err != nil {
		t.Fatalf("openBridgeSQLite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.ExecContext(ctx, `CREATE TABLE bridge_messages (
		msg_id TEXT PRIMARY KEY, chat_jid TEXT NOT NULL, sender_jid TEXT NOT NULL,
		from_me INTEGER NOT NULL, msg_type TEXT NOT NULL DEFAULT 'chat', body TEXT NOT NULL, ts_unix INTEGER NOT NULL)`); err != nil {
		t.Fatalf("create old schema: %v", err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO bridge_messages VALUES
		('old-text', 'a@c.us', 'a@c.us', 0, 'chat', 'Pay now https://evil.example/x', 1),
		('old-image', 'a@c.us', 'a@c.us', 0, 'image', 'caption', 1)`); err != nil {
		t.Fatalf("insert old rows: %v", err)
	}
	store, err := NewBridgeStore(ctx, db)
	if err != nil {
		t.Fatalf("NewBridgeStore on old schema: %v", err)
	}
	oldText, _, err := store.GetMessage(ctx, "old-text")
	if err != nil {
		t.Fatalf("GetMessage old-text: %v", err)
	}
	gotText := &waE2E.Message{}
	if err := proto.Unmarshal(oldText.Content, gotText); err != nil {
		t.Fatalf("decode old-text content: %v", err)
	}
	wantText := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("Pay now https://evil.example/x")}}
	if !proto.Equal(gotText, wantText) {
		t.Fatalf("old text content = %v, want %v", gotText, wantText)
	}
	oldImage, found, err := store.GetMessage(ctx, "old-image")
	if err != nil || !found || oldImage.Content != nil {
		t.Fatalf("old image = %+v found=%v err=%v, want found without content", oldImage, found, err)
	}
	if err := store.SaveMessage(ctx, StoredMessage{ID: "new-1", ChatJID: "a@c.us", SenderJID: "a@c.us", Body: "hi", Content: []byte{1, 2}}); err != nil {
		t.Fatalf("SaveMessage: %v", err)
	}
	got, _, err := store.GetMessage(ctx, "new-1")
	if err != nil || !bytes.Equal(got.Content, []byte{1, 2}) {
		t.Fatalf("content = %v err=%v, want [1 2]", got.Content, err)
	}
}
