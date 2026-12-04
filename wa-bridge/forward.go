package main

import (
	"fmt"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

var contextInfoName = (&waE2E.ContextInfo{}).ProtoReflect().Descriptor().FullName()

// storableContent returns the unwrapped content in the form it is cached for
// forwarding. Plain text becomes an ExtendedTextMessage, the one text kind that
// can carry forward metadata, and per-message secrets are dropped.
func storableContent(content *waE2E.Message) *waE2E.Message {
	if content == nil {
		return nil
	}
	out := proto.Clone(content).(*waE2E.Message)
	out.MessageContextInfo = nil
	if out.Conversation != nil {
		if out.ExtendedTextMessage == nil {
			out.ExtendedTextMessage = &waE2E.ExtendedTextMessage{Text: out.Conversation}
		}
		out.Conversation = nil
	}
	return out
}

// editedContent applies an edit to the cached original. An edit replaces the
// message, except a caption edit, which carries no media key: it is merged
// over the original so the media stays forwardable.
func editedContent(original []byte, edit *waE2E.Message) *waE2E.Message {
	edited := storableContent(edit)
	if edited == nil || len(original) == 0 {
		return edited
	}
	merged := &waE2E.Message{}
	if proto.Unmarshal(original, merged) != nil || !editKeepsOriginalMedia(merged, edited) {
		return edited
	}
	proto.Merge(merged, edited)
	return merged
}

func editKeepsOriginalMedia(original, edited *waE2E.Message) bool {
	keeps := false
	orig := original.ProtoReflect()
	edited.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Kind() != protoreflect.MessageKind || fd.IsList() || fd.IsMap() || !orig.Has(fd) {
			return true
		}
		mediaKey := fd.Message().Fields().ByName("mediaKey")
		if mediaKey == nil {
			return true
		}
		keeps = orig.Get(fd).Message().Has(mediaKey) && !v.Message().Has(mediaKey)
		return !keeps
	})
	return keeps
}

func marshalContent(content *waE2E.Message) []byte {
	if content == nil {
		return nil
	}
	raw, err := proto.Marshal(content)
	if err != nil {
		return nil
	}
	return raw
}

// forwardedCopy rebuilds a cached message as a WhatsApp forward: the same
// content, with its ContextInfo replaced by forward metadata. Quotes and
// mentions belong to the original chat and are not carried over. View-once
// content stays inside its envelope, which has no ContextInfo, so like in
// WhatsApp itself it is never forwarded.
func forwardedCopy(raw []byte) (*waE2E.Message, error) {
	msg := &waE2E.Message{}
	if err := proto.Unmarshal(raw, msg); err != nil {
		return nil, fmt.Errorf("decode cached message: %w", err)
	}
	marked := false
	msg.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Kind() != protoreflect.MessageKind || fd.IsList() || fd.IsMap() {
			return true
		}
		content := v.Message()
		ciField := content.Descriptor().Fields().ByName("contextInfo")
		if ciField == nil || ciField.Message() == nil || ciField.Message().FullName() != contextInfoName {
			return true
		}
		var prevScore uint32
		if content.Has(ciField) {
			prevScore = content.Get(ciField).Message().Interface().(*waE2E.ContextInfo).GetForwardingScore()
		}
		ci := &waE2E.ContextInfo{IsForwarded: proto.Bool(true), ForwardingScore: proto.Uint32(prevScore + 1)}
		content.Set(ciField, protoreflect.ValueOfMessage(ci.ProtoReflect()))
		marked = true
		return true
	})
	if !marked {
		return nil, fmt.Errorf("%w: message has no forwardable content", errNotForwardable)
	}
	return msg, nil
}
