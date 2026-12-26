package main

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestReviewTextIncludesFileNameAndLinkPreview(t *testing.T) {
	document := func(caption, title, name string) *waE2E.Message {
		return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
			Caption: proto.String(caption), Title: proto.String(title), FileName: proto.String(name),
		}}
	}
	preview := func(text, title, description, matched string) *waE2E.Message {
		return &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String(text), Title: proto.String(title),
			Description: proto.String(description), MatchedText: proto.String(matched),
		}}
	}
	for _, tc := range []struct {
		name   string
		msg    *waE2E.Message
		fromMe bool
		want   string
	}{
		{name: "file name alone", msg: document("", "", "pay at evil.example.pdf"), want: "pay at evil.example.pdf"},
		{name: "caption and one name", msg: document("see file", "bill.pdf", "bill.pdf"), want: "see file\nbill.pdf"},
		{name: "preview card", msg: preview("look", "HSBC alert", "log in now", "https://evil.example/x"), want: "look\nHSBC alert\nlog in now\nhttps://evil.example/x"},
		{name: "text already shows the link", msg: preview(" see https://a.example/x ", "", "", "https://a.example/x"), want: " see https://a.example/x "},
		{name: "only the missing preview parts", msg: preview("see https://a.example/x", "Shop", "Sale", "https://a.example/x"), want: "see https://a.example/x\nShop\nSale"},
		{name: "owner's captioned document", msg: document("help", "form", "form.pdf"), fromMe: true, want: "help"},
		{name: "owner's own text", msg: preview("help", "Card", "", "https://a.example/x"), fromMe: true, want: "help"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bridge, err := NewWhatsmeowBridge(context.Background(), filepath.Join(t.TempDir(), "bridge.db"), "ERROR")
			if err != nil {
				t.Fatalf("NewWhatsmeowBridge: %v", err)
			}
			defer func() { _ = bridge.Close() }()
			ch, cancel := bridge.hub.Subscribe(8)
			defer cancel()
			jid := types.NewJID("85261115555", types.DefaultUserServer)
			bridge.handleIncomingMessage(&events.Message{
				Info: types.MessageInfo{
					ID:            "m-1",
					Timestamp:     time.Now(),
					MessageSource: types.MessageSource{Chat: jid, Sender: jid, IsFromMe: tc.fromMe},
				},
				Message: tc.msg,
			})
			select {
			case evt := <-ch:
				if got := evt.Data.(map[string]any)["body"]; got != tc.want {
					t.Fatalf("body = %q, want %q", got, tc.want)
				}
			case <-time.After(time.Second):
				t.Fatal("no event published")
			}
		})
	}
}
