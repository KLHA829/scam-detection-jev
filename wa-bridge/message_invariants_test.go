package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waAICommonDeprecated"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

type waMessageFieldKind string

const (
	kindWrapper         waMessageFieldKind = "wrapper"
	kindTextBearing     waMessageFieldKind = "text_bearing"
	kindMediaOnly       waMessageFieldKind = "media_only"
	kindIgnoredProtocol waMessageFieldKind = "ignored_protocol"
)

// waMessageFieldRegistry classifies every protobuf field of waE2E.Message.
// A whatsmeow upgrade that adds a new message type fails TestMessageInvariants
// until the field is explicitly classified and handled.
var waMessageFieldRegistry = map[string]waMessageFieldKind{
	// Wrappers (FutureProofMessage envelopes + nested *waE2E.Message containers)
	"ViewOnceMessage":                       kindWrapper,
	"EphemeralMessage":                      kindWrapper,
	"DocumentWithCaptionMessage":            kindWrapper,
	"ViewOnceMessageV2":                     kindWrapper,
	"EditedMessage":                         kindWrapper,
	"ViewOnceMessageV2Extension":            kindWrapper,
	"GroupMentionedMessage":                 kindWrapper,
	"BotInvokeMessage":                      kindWrapper,
	"LottieStickerMessage":                  kindWrapper,
	"EventCoverImage":                       kindWrapper,
	"StatusMentionMessage":                  kindWrapper,
	"PollCreationOptionImageMessage":        kindWrapper,
	"AssociatedChildMessage":                kindWrapper,
	"GroupStatusMentionMessage":             kindWrapper,
	"PollCreationMessageV4":                 kindWrapper,
	"StatusAddYours":                        kindWrapper,
	"GroupStatusMessage":                    kindWrapper,
	"LimitSharingMessage":                   kindWrapper,
	"BotTaskMessage":                        kindWrapper,
	"QuestionMessage":                       kindWrapper,
	"GroupStatusMessageV2":                  kindWrapper,
	"BotForwardedMessage":                   kindWrapper,
	"QuestionReplyMessage":                  kindWrapper,
	"NewsletterAdminProfileMessage":         kindWrapper,
	"SpoilerMessage":                        kindWrapper,
	"NewsletterAdminProfileStatusMessage":   kindWrapper,
	"BotPlatformRegistrationSuccessMessage": kindWrapper,
	"NewsletterScheduledMessage":            kindWrapper,
	"Acp2SettingMessage":                    kindWrapper,
	"AudioStickerMessage":                   kindWrapper,
	"BotGroupParticipantMessage":            kindWrapper,
	"DeviceSentMessage":                     kindWrapper,
	"ProtocolMessage":                       kindWrapper,
	"RequestPaymentMessage":                 kindWrapper,
	"SendPaymentMessage":                    kindWrapper,
	"CommentMessage":                        kindWrapper,

	// Text-bearing messages (carry visible text, captions, names, links, or options)
	"Conversation":                      kindTextBearing,
	"ExtendedTextMessage":               kindTextBearing,
	"ImageMessage":                      kindTextBearing,
	"VideoMessage":                      kindTextBearing,
	"DocumentMessage":                   kindTextBearing,
	"PtvMessage":                        kindTextBearing,
	"InstantImageMessage":               kindTextBearing,
	"InstantVideoMessage":               kindTextBearing,
	"ContactMessage":                    kindTextBearing,
	"ContactsArrayMessage":              kindTextBearing,
	"LocationMessage":                   kindTextBearing,
	"LiveLocationMessage":               kindTextBearing,
	"ButtonsMessage":                    kindTextBearing,
	"ListMessage":                       kindTextBearing,
	"TemplateMessage":                   kindTextBearing,
	"InteractiveMessage":                kindTextBearing,
	"PollCreationMessage":               kindTextBearing,
	"PollCreationMessageV2":             kindTextBearing,
	"PollCreationMessageV3":             kindTextBearing,
	"PollCreationMessageV5":             kindTextBearing,
	"PollCreationMessageV6":             kindTextBearing,
	"EventMessage":                      kindTextBearing,
	"GroupInviteMessage":                kindTextBearing,
	"ProductMessage":                    kindTextBearing,
	"ButtonsResponseMessage":            kindTextBearing,
	"ListResponseMessage":               kindTextBearing,
	"TemplateButtonReplyMessage":        kindTextBearing,
	"InteractiveResponseMessage":        kindTextBearing,
	"OrderMessage":                      kindTextBearing,
	"InvoiceMessage":                    kindTextBearing,
	"HighlyStructuredMessage":           kindTextBearing,
	"NewsletterAdminInviteMessage":      kindTextBearing,
	"NewsletterFollowerInviteMessageV2": kindTextBearing,
	"EventInviteMessage":                kindTextBearing,
	"ScheduledCallCreationMessage":      kindTextBearing,
	"BcallMessage":                      kindTextBearing,
	"StickerPackMessage":                kindTextBearing,
	"PollResultSnapshotMessage":         kindTextBearing,
	"PollResultSnapshotMessageV3":       kindTextBearing,
	"PollAddOptionMessage":              kindTextBearing,
	"StatusQuotedMessage":               kindTextBearing,
	"StatusQuestionAnswerMessage":       kindTextBearing,
	"QuestionResponseMessage":           kindTextBearing,
	"PaymentReminderMessage":            kindTextBearing,
	"SplitPaymentMessage":               kindTextBearing,
	"RichResponseMessage":               kindTextBearing,

	// Media-only (no user-authored text field)
	"AudioMessage":   kindMediaOnly,
	"StickerMessage": kindMediaOnly,
	"AlbumMessage":   kindMediaOnly,
	"MusicMessage":   kindMediaOnly,

	// Ignored / protocol / encryption / metadata fields
	"SenderKeyDistributionMessage":               kindIgnoredProtocol,
	"FastRatchetKeySenderKeyDistributionMessage": kindIgnoredProtocol,
	"Call":                            kindIgnoredProtocol,
	"Chat":                            kindIgnoredProtocol,
	"DeclinePaymentRequestMessage":    kindIgnoredProtocol,
	"CancelPaymentRequestMessage":     kindIgnoredProtocol,
	"MessageContextInfo":              kindIgnoredProtocol,
	"PaymentInviteMessage":            kindIgnoredProtocol,
	"ReactionMessage":                 kindIgnoredProtocol,
	"StickerSyncRmrMessage":           kindIgnoredProtocol,
	"PollUpdateMessage":               kindIgnoredProtocol,
	"KeepInChatMessage":               kindIgnoredProtocol,
	"RequestPhoneNumberMessage":       kindIgnoredProtocol,
	"EncReactionMessage":              kindIgnoredProtocol,
	"PinInChatMessage":                kindIgnoredProtocol,
	"ScheduledCallEditMessage":        kindIgnoredProtocol,
	"CallLogMesssage":                 kindIgnoredProtocol,
	"MessageHistoryBundle":            kindIgnoredProtocol,
	"EncCommentMessage":               kindIgnoredProtocol,
	"EncEventResponseMessage":         kindIgnoredProtocol,
	"PlaceholderMessage":              kindIgnoredProtocol,
	"SecretEncryptedMessage":          kindIgnoredProtocol,
	"StatusNotificationMessage":       kindIgnoredProtocol,
	"MessageHistoryNotice":            kindIgnoredProtocol,
	"StatusStickerInteractionMessage": kindIgnoredProtocol,
	"ConditionalRevealMessage":        kindIgnoredProtocol,
	"GroupRootKeyShare":               kindIgnoredProtocol,
	"RootSecretDistributeMessage":     kindIgnoredProtocol,
	"SplitPaymentUpdateMessage":       kindIgnoredProtocol,
	"StatusLinkPreviewMetadata":       kindIgnoredProtocol,
	"RequestLocationMessage":          kindIgnoredProtocol,
	"RequestLocationUpdateMessage":    kindIgnoredProtocol,
	"VpcRequestMessage":               kindIgnoredProtocol,
	"PaymentDetailsMessage":           kindIgnoredProtocol,
}

func buildCanaryTextBearing(fieldName, canary string) *waE2E.Message {
	switch fieldName {
	case "Conversation":
		return &waE2E.Message{Conversation: proto.String(canary)}
	case "ExtendedTextMessage":
		return &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(canary)}}
	case "ImageMessage":
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(canary)}}
	case "VideoMessage":
		return &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Caption: proto.String(canary)}}
	case "DocumentMessage":
		return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Caption: proto.String(canary)}}
	case "PtvMessage":
		return &waE2E.Message{PtvMessage: &waE2E.VideoMessage{Caption: proto.String(canary)}}
	case "InstantImageMessage":
		return &waE2E.Message{InstantImageMessage: &waE2E.ImageMessage{Caption: proto.String(canary)}}
	case "InstantVideoMessage":
		return &waE2E.Message{InstantVideoMessage: &waE2E.VideoMessage{Caption: proto.String(canary)}}
	case "ContactMessage":
		return &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
			DisplayName: proto.String("Support"),
			Vcard:       proto.String("BEGIN:VCARD\nFN:Support\nURL:" + canary + "\nEND:VCARD"),
		}}
	case "ContactsArrayMessage":
		return &waE2E.Message{ContactsArrayMessage: &waE2E.ContactsArrayMessage{
			DisplayName: proto.String("Contacts"),
			Contacts: []*waE2E.ContactMessage{{
				DisplayName: proto.String("Agent"),
				Vcard:       proto.String("BEGIN:VCARD\nURL:" + canary + "\nEND:VCARD"),
			}},
		}}
	case "LocationMessage":
		return &waE2E.Message{LocationMessage: &waE2E.LocationMessage{URL: proto.String(canary)}}
	case "LiveLocationMessage":
		return &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{Caption: proto.String(canary)}}
	case "ButtonsMessage":
		return &waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{ContentText: proto.String(canary)}}
	case "ListMessage":
		return &waE2E.Message{ListMessage: &waE2E.ListMessage{Description: proto.String(canary)}}
	case "TemplateMessage":
		return &waE2E.Message{TemplateMessage: &waE2E.TemplateMessage{
			HydratedTemplate: &waE2E.TemplateMessage_HydratedFourRowTemplate{
				HydratedContentText: proto.String(canary),
			},
		}}
	case "InteractiveMessage":
		return &waE2E.Message{InteractiveMessage: &waE2E.InteractiveMessage{
			Body: &waE2E.InteractiveMessage_Body{Text: proto.String(canary)},
		}}
	case "PollCreationMessage":
		return &waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{Name: proto.String(canary)}}
	case "PollCreationMessageV2":
		return &waE2E.Message{PollCreationMessageV2: &waE2E.PollCreationMessage{Name: proto.String(canary)}}
	case "PollCreationMessageV3":
		return &waE2E.Message{PollCreationMessageV3: &waE2E.PollCreationMessage{Name: proto.String(canary)}}
	case "PollCreationMessageV5":
		return &waE2E.Message{PollCreationMessageV5: &waE2E.PollCreationMessage{Name: proto.String(canary)}}
	case "PollCreationMessageV6":
		return &waE2E.Message{PollCreationMessageV6: &waE2E.PollCreationMessage{Name: proto.String(canary)}}
	case "EventMessage":
		return &waE2E.Message{EventMessage: &waE2E.EventMessage{Name: proto.String("Meeting"), JoinLink: proto.String(canary)}}
	case "GroupInviteMessage":
		return &waE2E.Message{GroupInviteMessage: &waE2E.GroupInviteMessage{GroupName: proto.String("VIP"), Caption: proto.String(canary)}}
	case "ProductMessage":
		return &waE2E.Message{ProductMessage: &waE2E.ProductMessage{Body: proto.String(canary)}}
	case "ButtonsResponseMessage":
		return &waE2E.Message{ButtonsResponseMessage: &waE2E.ButtonsResponseMessage{
			Response: &waE2E.ButtonsResponseMessage_SelectedDisplayText{SelectedDisplayText: canary},
		}}
	case "ListResponseMessage":
		return &waE2E.Message{ListResponseMessage: &waE2E.ListResponseMessage{Description: proto.String(canary)}}
	case "TemplateButtonReplyMessage":
		return &waE2E.Message{TemplateButtonReplyMessage: &waE2E.TemplateButtonReplyMessage{SelectedDisplayText: proto.String(canary)}}
	case "InteractiveResponseMessage":
		return &waE2E.Message{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage{
			Body: &waE2E.InteractiveResponseMessage_Body{Text: proto.String(canary)},
		}}
	case "OrderMessage":
		return &waE2E.Message{OrderMessage: &waE2E.OrderMessage{OrderTitle: proto.String("Order"), Message: proto.String(canary)}}
	case "InvoiceMessage":
		return &waE2E.Message{InvoiceMessage: &waE2E.InvoiceMessage{Note: proto.String(canary)}}
	case "HighlyStructuredMessage":
		return &waE2E.Message{HighlyStructuredMessage: &waE2E.HighlyStructuredMessage{Params: []string{canary}}}
	case "NewsletterAdminInviteMessage":
		return &waE2E.Message{NewsletterAdminInviteMessage: &waE2E.NewsletterAdminInviteMessage{NewsletterName: proto.String("Channel"), Caption: proto.String(canary)}}
	case "NewsletterFollowerInviteMessageV2":
		return &waE2E.Message{NewsletterFollowerInviteMessageV2: &waE2E.NewsletterFollowerInviteMessage{NewsletterName: proto.String("Channel"), Caption: proto.String(canary)}}
	case "EventInviteMessage":
		return &waE2E.Message{EventInviteMessage: &waE2E.EventInviteMessage{EventTitle: proto.String("Event"), CallLink: proto.String(canary)}}
	case "ScheduledCallCreationMessage":
		return &waE2E.Message{ScheduledCallCreationMessage: &waE2E.ScheduledCallCreationMessage{Title: proto.String(canary)}}
	case "BcallMessage":
		return &waE2E.Message{BcallMessage: &waE2E.BCallMessage{Caption: proto.String(canary)}}
	case "StickerPackMessage":
		return &waE2E.Message{StickerPackMessage: &waE2E.StickerPackMessage{Name: proto.String("Pack"), Caption: proto.String(canary)}}
	case "PollResultSnapshotMessage":
		return &waE2E.Message{PollResultSnapshotMessage: &waE2E.PollResultSnapshotMessage{
			Name:      proto.String("Results"),
			PollVotes: []*waE2E.PollResultSnapshotMessage_PollVote{{OptionName: proto.String(canary)}},
		}}
	case "PollResultSnapshotMessageV3":
		return &waE2E.Message{PollResultSnapshotMessageV3: &waE2E.PollResultSnapshotMessage{
			Name:      proto.String("Results"),
			PollVotes: []*waE2E.PollResultSnapshotMessage_PollVote{{OptionName: proto.String(canary)}},
		}}
	case "PollAddOptionMessage":
		return &waE2E.Message{PollAddOptionMessage: &waE2E.PollAddOptionMessage{
			AddOption: &waE2E.PollCreationMessage_Option{OptionName: proto.String(canary)},
		}}
	case "StatusQuotedMessage":
		return &waE2E.Message{StatusQuotedMessage: &waE2E.StatusQuotedMessage{Text: proto.String(canary)}}
	case "StatusQuestionAnswerMessage":
		return &waE2E.Message{StatusQuestionAnswerMessage: &waE2E.StatusQuestionAnswerMessage{Text: proto.String(canary)}}
	case "QuestionResponseMessage":
		return &waE2E.Message{QuestionResponseMessage: &waE2E.QuestionResponseMessage{Text: proto.String(canary)}}
	case "PaymentReminderMessage":
		return &waE2E.Message{PaymentReminderMessage: &waE2E.PaymentReminderMessage{Description: proto.String(canary)}}
	case "SplitPaymentMessage":
		return &waE2E.Message{SplitPaymentMessage: &waE2E.SplitPaymentMessage{Description: proto.String(canary)}}
	case "RichResponseMessage":
		return &waE2E.Message{RichResponseMessage: &waE2E.AIRichResponseMessage{
			Submessages: []*waAICommonDeprecated.AIRichResponseSubMessage{{MessageText: proto.String(canary)}},
		}}
	default:
		return nil
	}
}

func messageSupportsForwardContext(msg *waE2E.Message) bool {
	if msg == nil {
		return false
	}
	if msg.Conversation != nil {
		return true
	}
	supported := false
	msg.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Kind() != protoreflect.MessageKind || fd.IsList() || fd.IsMap() {
			return true
		}
		ci := fd.Message().Fields().ByName("contextInfo")
		if ci != nil && ci.Message() != nil && ci.Message().FullName() == contextInfoName {
			supported = true
			return false
		}
		return true
	})
	return supported
}

func TestMessageInvariantsAllProtobufFieldsClassified(t *testing.T) {
	msgType := reflect.TypeOf(waE2E.Message{})
	seen := make(map[string]bool)
	for i := 0; i < msgType.NumField(); i++ {
		f := msgType.Field(i)
		if !f.IsExported() {
			continue
		}
		seen[f.Name] = true
		kind, ok := waMessageFieldRegistry[f.Name]
		if !ok {
			t.Errorf("waE2E.Message.%s (%s) is not classified in waMessageFieldRegistry", f.Name, f.Type)
			continue
		}
		switch kind {
		case kindWrapper, kindTextBearing, kindMediaOnly, kindIgnoredProtocol:
		default:
			t.Errorf("waE2E.Message.%s has invalid class %q", f.Name, kind)
		}

		// Every FutureProofMessage field and every message holding a nested *waE2E.Message
		// must be classified as wrapper.
		if f.Type == reflect.TypeOf((*waE2E.FutureProofMessage)(nil)) && kind != kindWrapper {
			t.Errorf("FutureProofMessage field %s must be classified as wrapper, got %q", f.Name, kind)
		}
		if f.Type.Kind() == reflect.Ptr && f.Type.Elem().Kind() == reflect.Struct {
			elem := f.Type.Elem()
			for j := 0; j < elem.NumField(); j++ {
				sf := elem.Field(j)
				if sf.IsExported() && sf.Type == reflect.TypeOf((*waE2E.Message)(nil)) && kind != kindWrapper {
					t.Errorf("field %s contains nested *waE2E.Message (%s) and must be classified as wrapper, got %q", f.Name, sf.Name, kind)
				}
			}
		}
	}
	for name := range waMessageFieldRegistry {
		if !seen[name] {
			t.Errorf("stale entry %q in waMessageFieldRegistry not found on waE2E.Message", name)
		}
	}
}

func TestMessageInvariantsTextBearingUnwrapExtractAndForward(t *testing.T) {
	type wrapperCase struct {
		name     string
		viewOnce bool
		wrap     func(inner *waE2E.Message) *waE2E.Message
	}
	wrappers := []wrapperCase{
		{"direct", false, func(in *waE2E.Message) *waE2E.Message { return in }},
		{"ephemeral", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{EphemeralMessage: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"documentWithCaption", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{DocumentWithCaptionMessage: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"edited", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{EditedMessage: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"deviceSent", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{DeviceSentMessage: &waE2E.DeviceSentMessage{Message: in}}
		}},
		{"requestPayment", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{NoteMessage: in}}
		}},
		{"sendPayment", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{SendPaymentMessage: &waE2E.SendPaymentMessage{NoteMessage: in}}
		}},
		{"comment", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{CommentMessage: &waE2E.CommentMessage{Message: in}}
		}},
		{"ephemeral+documentWithCaption", false, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{EphemeralMessage: &waE2E.FutureProofMessage{
				Message: &waE2E.Message{DocumentWithCaptionMessage: &waE2E.FutureProofMessage{Message: in}},
			}}
		}},
		{"viewOnce", true, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{ViewOnceMessage: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"viewOnceV2", true, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"viewOnceV2Extension", true, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{ViewOnceMessageV2Extension: &waE2E.FutureProofMessage{Message: in}}
		}},
		{"requestPayment+viewOnceV2", true, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{
				NoteMessage: &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: in}},
			}}
		}},
		{"viewOnceV2+requestPayment", true, func(in *waE2E.Message) *waE2E.Message {
			return &waE2E.Message{ViewOnceMessageV2: &waE2E.FutureProofMessage{
				Message: &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{NoteMessage: in}},
			}}
		}},
	}

	for fieldName, kind := range waMessageFieldRegistry {
		if kind != kindTextBearing {
			continue
		}
		fieldName := fieldName
		t.Run(fieldName, func(t *testing.T) {
			canary := fmt.Sprintf("https://canary.evil.example/%s", strings.ToLower(fieldName))
			base := buildCanaryTextBearing(fieldName, canary)
			if base == nil {
				t.Fatalf("missing canary builder for text_bearing field %s", fieldName)
			}
			canForward := messageSupportsForwardContext(base)

			for _, w := range wrappers {
				t.Run(w.name, func(t *testing.T) {
					wrapped := w.wrap(proto.Clone(base).(*waE2E.Message))
					got := extractMessageContent(wrapped)
					if got.msgType == "" || got.msgType == "unknown" || got.msgType == "protocol" {
						t.Fatalf("extractMessageContent(%s/%s) msgType=%q, want reviewable type", fieldName, w.name, got.msgType)
					}
					if !strings.Contains(got.body, canary) {
						t.Fatalf("extractMessageContent(%s/%s) body=%q missing canary %q", fieldName, w.name, got.body, canary)
					}

					raw := marshalContent(storableContent(got.content))
					fwd, err := forwardedCopy(raw)
					if w.viewOnce {
						if got.content.GetViewOnceMessageV2() == nil {
							t.Fatalf("extractMessageContent(%s/%s) dropped ViewOnceMessageV2 envelope: %v", fieldName, w.name, got.content)
						}
						if !errors.Is(err, errNotForwardable) || fwd != nil {
							t.Fatalf("forwardedCopy(%s/%s) = (%v, %v), want (nil, errNotForwardable)", fieldName, w.name, fwd, err)
						}
						return
					}
					if canForward {
						if err != nil || fwd == nil {
							t.Fatalf("forwardedCopy(%s/%s) = (%v, %v), want non-nil forwardable copy", fieldName, w.name, fwd, err)
						}
						if fwd.MessageContextInfo != nil {
							t.Fatalf("forwardedCopy(%s/%s) leaked MessageContextInfo", fieldName, w.name)
						}
					} else if !errors.Is(err, errNotForwardable) {
						t.Fatalf("forwardedCopy(%s/%s) = (%v, %v), want errNotForwardable for non-ContextInfo type", fieldName, w.name, fwd, err)
					}
				})
			}

			t.Run("protocol_edit", func(t *testing.T) {
				edit := &waE2E.Message{
					ProtocolMessage: &waE2E.ProtocolMessage{
						Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
						Key:           &waCommon.MessageKey{ID: proto.String("orig-1")},
						EditedMessage: proto.Clone(base).(*waE2E.Message),
					},
				}
				got := extractMessageContent(edit)
				if !got.isEdit || got.editedTargetID != "orig-1" {
					t.Fatalf("edit metadata = (isEdit=%v, target=%q), want (true, orig-1)", got.isEdit, got.editedTargetID)
				}
				if !strings.Contains(got.body, canary) {
					t.Fatalf("edit body=%q missing canary %q", got.body, canary)
				}
			})
		})
	}
}

func TestMessageInvariantsEveryWrapperUnwrapsCanary(t *testing.T) {
	canary := "https://canary.evil.example/wrapper"
	inner := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(canary)}}
	msgDesc := (&waE2E.Message{}).ProtoReflect().Descriptor()

	for fieldName, kind := range waMessageFieldRegistry {
		if kind != kindWrapper {
			continue
		}
		fieldName := fieldName
		t.Run(fieldName, func(t *testing.T) {
			var wrapped *waE2E.Message
			viewOnce := fieldName == "ViewOnceMessage" || fieldName == "ViewOnceMessageV2" || fieldName == "ViewOnceMessageV2Extension"
			switch fieldName {
			case "DeviceSentMessage":
				wrapped = &waE2E.Message{DeviceSentMessage: &waE2E.DeviceSentMessage{Message: inner}}
			case "ProtocolMessage":
				wrapped = &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
					Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
					Key:           &waCommon.MessageKey{ID: proto.String("orig-w")},
					EditedMessage: inner,
				}}
			case "RequestPaymentMessage":
				wrapped = &waE2E.Message{RequestPaymentMessage: &waE2E.RequestPaymentMessage{NoteMessage: inner}}
			case "SendPaymentMessage":
				wrapped = &waE2E.Message{SendPaymentMessage: &waE2E.SendPaymentMessage{NoteMessage: inner}}
			case "CommentMessage":
				wrapped = &waE2E.Message{CommentMessage: &waE2E.CommentMessage{Message: inner}}
			default:
				// FutureProofMessage envelope field looked up by Go field name.
				wrapped = &waE2E.Message{}
				rv := reflect.ValueOf(wrapped).Elem()
				fv := rv.FieldByName(fieldName)
				if !fv.IsValid() || fv.Type() != reflect.TypeOf((*waE2E.FutureProofMessage)(nil)) {
					t.Fatalf("wrapper %s is neither explicitly constructed nor a FutureProofMessage (descriptor fields=%d)", fieldName, msgDesc.Fields().Len())
				}
				fv.Set(reflect.ValueOf(&waE2E.FutureProofMessage{Message: inner}))
			}

			got := extractMessageContent(wrapped)
			if got.msgType != "chat" || !strings.Contains(got.body, canary) {
				t.Fatalf("extractMessageContent(%s) = (%q, %q), want (chat, containing %q)", fieldName, got.msgType, got.body, canary)
			}
			raw := marshalContent(storableContent(got.content))
			fwd, err := forwardedCopy(raw)
			if viewOnce {
				if !errors.Is(err, errNotForwardable) || fwd != nil {
					t.Fatalf("view-once wrapper %s must refuse forward, got (%v, %v)", fieldName, fwd, err)
				}
			} else if err != nil || fwd == nil {
				t.Fatalf("non-view-once wrapper %s must forward, got (%v, %v)", fieldName, fwd, err)
			}
		})
	}
}

func TestMessageInvariantsStoreEditTimestampAndDMIsolation(t *testing.T) {
	ctx := context.Background()
	bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "inv.db"), "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	dm := types.NewJID("85261112222", types.DefaultUserServer)
	t1 := time.Unix(1700000100, 0)
	t2 := time.Unix(1700000500, 0)

	// 1. Original arrives at t1, edit arrives at t2 -> earliest timestamp t1 is preserved.
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: dm, Sender: dm},
			ID:            "dm-edit-1",
			Timestamp:     t1,
		},
		Message: &waE2E.Message{Conversation: proto.String("first")},
	})
	bridge.handleIncomingMessage(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: dm, Sender: dm},
			ID:            "dm-edit-evt",
			Timestamp:     t2,
		},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
			Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			Key:           &waCommon.MessageKey{ID: proto.String("dm-edit-1")},
			EditedMessage: &waE2E.Message{Conversation: proto.String("https://canary.evil.example/edited")},
		}},
	})
	stored, found, err := bridge.store.GetMessage(ctx, "dm-edit-1")
	if err != nil || !found {
		t.Fatalf("GetMessage(dm-edit-1): found=%v err=%v", found, err)
	}
	if !stored.Timestamp.Equal(t1) {
		t.Fatalf("edited message timestamp = %v, want earliest %v", stored.Timestamp, t1)
	}
	if stored.Body != "https://canary.evil.example/edited" {
		t.Fatalf("edited message body = %q", stored.Body)
	}

	// 2. Group and channel floods never store rows and never evict DM rows.
	bridge.store.maxStoredMessages = 2
	bridge.store.pruneInterval = 1
	group := types.NewJID("120363000000000001", types.GroupServer)
	channel := types.NewJID("120363000000000002", types.NewsletterServer)
	for i := 0; i < 20; i++ {
		bridge.handleIncomingMessage(&events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: group, Sender: dm, IsGroup: true},
				ID:            types.MessageID(fmt.Sprintf("grp-%d", i)),
				Timestamp:     t2.Add(time.Duration(i) * time.Second),
			},
			Message: &waE2E.Message{Conversation: proto.String("group flood")},
		})
		bridge.handleIncomingMessage(&events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: channel, Sender: channel},
				ID:            types.MessageID(fmt.Sprintf("chn-%d", i)),
				Timestamp:     t2.Add(time.Duration(i) * time.Second),
			},
			Message: &waE2E.Message{Conversation: proto.String("channel flood")},
		})
	}
	if _, found, err := bridge.store.GetMessage(ctx, "dm-edit-1"); err != nil || !found {
		t.Fatalf("DM row was evicted by group/channel flood: found=%v err=%v", found, err)
	}
	if _, found, _ := bridge.store.GetMessage(ctx, "grp-0"); found {
		t.Fatalf("group message should not be stored in bridge_messages")
	}
	if _, found, _ := bridge.store.GetMessage(ctx, "chn-0"); found {
		t.Fatalf("channel message should not be stored in bridge_messages")
	}
}

// redeliveryOriginal builds the original message for a text-bearing or media-only field.
func redeliveryOriginal(fieldName string, kind waMessageFieldKind, text string) *waE2E.Message {
	if kind == kindTextBearing {
		return buildCanaryTextBearing(fieldName, text)
	}
	msg := &waE2E.Message{}
	field := reflect.ValueOf(msg).Elem().FieldByName(fieldName)
	value := reflect.New(field.Type().Elem())
	if key := value.Elem().FieldByName("MediaKey"); key.IsValid() {
		key.SetBytes([]byte{1})
	}
	field.Set(value)
	return msg
}

func drainEventTypes(ch <-chan BridgeEvent) string {
	var published []string
	for {
		select {
		case evt := <-ch:
			published = append(published, evt.Type)
		case <-time.After(20 * time.Millisecond):
			return strings.Join(published, ",")
		}
	}
}

func editOf(target types.MessageID, edited *waE2E.Message) *waE2E.Message {
	return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		Key:           &waCommon.MessageKey{ID: proto.String(string(target))},
		EditedMessage: edited,
	}}
}

// Once a message is edited, a redelivered original never overwrites the edit or republishes
// the message, for every text and media type, in both arrival orders, including edits that
// clear the text or restore the original text.
func TestMessageInvariantsRedeliveredOriginalNeverUndoesEdit(t *testing.T) {
	ctx := context.Background()
	chat := types.NewJID("85261113333", types.DefaultUserServer)
	sent := time.Unix(1700000000, 0)
	info := func(id types.MessageID, ts time.Time) types.MessageInfo {
		return types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: chat}, ID: id, Timestamp: ts}
	}
	for fieldName, kind := range waMessageFieldRegistry {
		if kind != kindTextBearing && kind != kindMediaOnly {
			continue
		}
		fieldName, kind := fieldName, kind
		t.Run(fieldName, func(t *testing.T) {
			t.Parallel()
			bridge, err := NewWhatsmeowBridge(ctx, filepath.Join(t.TempDir(), "redeliver.db"), "ERROR")
			if err != nil {
				t.Fatalf("NewWhatsmeowBridge: %v", err)
			}
			t.Cleanup(func() { _ = bridge.Close() })
			original := redeliveryOriginal(fieldName, kind, "https://canary.evil.example/original")
			if original == nil {
				t.Fatalf("missing builder for %s", fieldName)
			}
			edits := map[string]*waE2E.Message{"same_body": proto.Clone(original).(*waE2E.Message)}
			if kind == kindTextBearing {
				edits["changed"] = buildCanaryTextBearing(fieldName, "https://canary.evil.example/edited")
				edits["cleared"] = buildCanaryTextBearing(fieldName, "")
			}
			// One subscriber per bridge: a new subscriber is replayed the events it missed.
			ch, cancel := bridge.Events().Subscribe(64)
			t.Cleanup(cancel)
			n := 0
			for editName, edited := range edits {
				for _, editFirst := range []bool{false, true} {
					n++
					id := types.MessageID(fmt.Sprintf("redeliver-%d", n))
					editMsg := editOf(id, proto.Clone(edited).(*waE2E.Message))
					originalEvt := func() *events.Message {
						return &events.Message{Info: info(id, sent), Message: proto.Clone(original).(*waE2E.Message)}
					}
					editEvt := &events.Message{Info: info(id+"-edit", sent.Add(time.Minute)), Message: editMsg}
					if !editFirst {
						bridge.handleIncomingMessage(originalEvt())
					}
					bridge.handleIncomingMessage(editEvt)
					bridge.handleIncomingMessage(originalEvt())
					bridge.handleIncomingMessage(originalEvt())
					published := drainEventTypes(ch)

					stored, found, err := bridge.store.GetMessage(ctx, string(id))
					want := extractMessageContent(editMsg).body
					if err != nil || !found || !stored.Edited || stored.Body != want || !stored.Timestamp.Equal(sent) {
						t.Fatalf("%s editFirst=%v: stored = (%q edited=%v at %d, %v, %v), want edited %q at %d",
							editName, editFirst, stored.Body, stored.Edited, stored.Timestamp.Unix(), found, err, want, sent.Unix())
					}
					wantPublished := "message,message_edit"
					if editFirst {
						wantPublished = "message_edit"
					}
					if published != wantPublished {
						t.Fatalf("%s editFirst=%v: published %q, want %q", editName, editFirst, published, wantPublished)
					}
				}
			}
		})
	}
}

// Rows cached before the edited marker existed: readable rows and cleared captions count as
// edited, so their redelivered originals change nothing; unreadable rows are replaced and
// reviewed again.
func TestMessageInvariantsUpgradeMigrationMarksEditedRows(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "upgrade.db")
	db, err := openBridgeSQLite(ctx, dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	marshal := func(m *waE2E.Message) []byte {
		raw, err := proto.Marshal(m)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return raw
	}
	if _, err := db.ExecContext(ctx, `
CREATE TABLE bridge_messages (
	msg_id TEXT PRIMARY KEY,
	chat_jid TEXT NOT NULL,
	sender_jid TEXT NOT NULL,
	from_me INTEGER NOT NULL,
	msg_type TEXT NOT NULL DEFAULT 'unknown',
	body TEXT NOT NULL,
	ts_unix INTEGER NOT NULL,
	content BLOB
)`); err != nil {
		t.Fatalf("create pre-upgrade table: %v", err)
	}
	chat := types.NewJID("85261114444", types.DefaultUserServer)
	rows := []struct {
		id, msgType, body string
		content           []byte
	}{
		{"edited-text", "chat", "B edited", marshal(&waE2E.Message{Conversation: proto.String("B edited")})},
		{"restored-text", "chat", "A", marshal(&waE2E.Message{Conversation: proto.String("A")})},
		{"cleared-caption", "image", "", marshal(&waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String(""), MediaKey: []byte{1}}})},
		{"unreadable", "unknown", "", nil},
		{"readable-now", "unknown", "", marshal(&waE2E.Message{Conversation: proto.String("now readable")})},
		{"legacy-image", "image", "caption", nil},
		{"legacy-image-edited", "image", "new caption", nil},
	}
	for _, r := range rows {
		if _, err := db.ExecContext(ctx,
			`INSERT INTO bridge_messages(msg_id, chat_jid, sender_jid, from_me, msg_type, body, ts_unix, content) VALUES (?, ?, ?, 0, ?, ?, 1700000000, ?)`,
			r.id, chat.String(), chat.String(), r.msgType, r.body, r.content); err != nil {
			t.Fatalf("seed %s: %v", r.id, err)
		}
	}
	_ = db.Close()

	bridge, err := NewWhatsmeowBridge(ctx, dbPath, "ERROR")
	if err != nil {
		t.Fatalf("NewWhatsmeowBridge after upgrade: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })
	originals := map[string]*waE2E.Message{
		"edited-text":         {Conversation: proto.String("B")},
		"restored-text":       {Conversation: proto.String("A")},
		"cleared-caption":     {ImageMessage: &waE2E.ImageMessage{Caption: proto.String("old caption"), MediaKey: []byte{1}}},
		"unreadable":          {Conversation: proto.String("now readable")},
		"readable-now":        {Conversation: proto.String("now readable")},
		"legacy-image":        {ImageMessage: &waE2E.ImageMessage{Caption: proto.String("caption"), MediaKey: []byte{1}}},
		"legacy-image-edited": {ImageMessage: &waE2E.ImageMessage{Caption: proto.String("old caption"), MediaKey: []byte{1}}},
	}
	want := map[string]struct {
		body      string
		published string
	}{
		"edited-text":         {"B edited", ""},
		"restored-text":       {"A", ""},
		"cleared-caption":     {"", ""},
		"unreadable":          {"now readable", "message"},
		"readable-now":        {"now readable", "message"},
		"legacy-image":        {"caption", ""},
		"legacy-image-edited": {"new caption", ""},
	}
	ch, cancel := bridge.Events().Subscribe(64)
	t.Cleanup(cancel)
	for id, msg := range originals {
		bridge.handleIncomingMessage(&events.Message{
			Info:    types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: chat}, ID: types.MessageID(id), Timestamp: time.Unix(1700000000, 0)},
			Message: msg,
		})
		published := drainEventTypes(ch)
		stored, found, err := bridge.store.GetMessage(ctx, id)
		if err != nil || !found || stored.Body != want[id].body || published != want[id].published {
			t.Fatalf("%s after upgrade and redelivery = (%q, %v, %v) published %q, want %q published %q",
				id, stored.Body, found, err, published, want[id].body, want[id].published)
		}
	}
	// A legacy row that cached only its caption gains the redelivered payload when the text matches,
	// so it can be forwarded; an edited caption never takes the old caption's payload.
	if stored, _, _ := bridge.store.GetMessage(ctx, "legacy-image"); len(stored.Content) == 0 {
		t.Fatalf("legacy-image still has no forwardable payload after redelivery")
	}
	if stored, _, _ := bridge.store.GetMessage(ctx, "legacy-image-edited"); len(stored.Content) != 0 {
		t.Fatalf("legacy-image-edited took the old caption's payload")
	}
}
