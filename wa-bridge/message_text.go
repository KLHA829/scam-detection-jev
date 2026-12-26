package main

import (
	"encoding/json"
	"sort"
	"strings"

	"go.mau.fi/whatsmeow/proto/waE2E"
)

// extractStructuredMessage maps every content-bearing message kind other than
// plain text and media to the text WhatsApp shows for it (names, captions,
// buttons, links, phone numbers), so it reaches the same mask and review path
// as a chat message. A kind with no visible text keeps an empty body.
func extractStructuredMessage(msg *waE2E.Message) (extractedMessage, bool) {
	if c := msg.GetContactMessage(); c != nil {
		return reviewableMessage("vcard", c.GetContextInfo(), contactText(c)), true
	}
	if cs := msg.GetContactsArrayMessage(); cs != nil {
		parts := []string{cs.GetDisplayName()}
		for _, c := range cs.GetContacts() {
			parts = append(parts, contactText(c)...)
		}
		return reviewableMessage("multi_vcard", cs.GetContextInfo(), parts), true
	}
	if loc := msg.GetLocationMessage(); loc != nil {
		return reviewableMessage("location", loc.GetContextInfo(), locationText(loc)), true
	}
	if live := msg.GetLiveLocationMessage(); live != nil {
		return reviewableMessage("location", live.GetContextInfo(), []string{live.GetCaption()}), true
	}
	if b := msg.GetButtonsMessage(); b != nil {
		parts := []string{b.GetText()}
		parts = append(parts, mediaHeaderText(b.GetImageMessage(), b.GetVideoMessage(), b.GetDocumentMessage(), b.GetLocationMessage())...)
		parts = append(parts, b.GetContentText(), b.GetFooterText())
		for _, button := range b.GetButtons() {
			parts = append(parts, button.GetButtonText().GetDisplayText())
			parts = append(parts, nativeFlowParamsText(button.GetNativeFlowInfo().GetParamsJSON())...)
		}
		return reviewableMessage("buttons", b.GetContextInfo(), parts), true
	}
	if l := msg.GetListMessage(); l != nil {
		parts := []string{l.GetTitle(), l.GetDescription(), l.GetButtonText()}
		for _, section := range l.GetSections() {
			parts = append(parts, section.GetTitle())
			for _, row := range section.GetRows() {
				parts = append(parts, row.GetTitle(), row.GetDescription())
			}
		}
		for _, section := range l.GetProductListInfo().GetProductSections() {
			parts = append(parts, section.GetTitle())
		}
		parts = append(parts, l.GetFooterText())
		return reviewableMessage("list", l.GetContextInfo(), parts), true
	}
	if tpl := msg.GetTemplateMessage(); tpl != nil {
		return reviewableMessage("template", tpl.GetContextInfo(), templateMessageText(tpl)), true
	}
	if im := msg.GetInteractiveMessage(); im != nil {
		return reviewableMessage("interactive", im.GetContextInfo(), interactiveText(im)), true
	}
	if poll := pollCreation(msg); poll != nil {
		parts := []string{poll.GetName()}
		for _, option := range poll.GetOptions() {
			parts = append(parts, option.GetOptionName())
		}
		return reviewableMessage("poll_creation", poll.GetContextInfo(), parts), true
	}
	if ev := msg.GetEventMessage(); ev != nil {
		parts := []string{ev.GetName(), ev.GetDescription()}
		parts = append(parts, locationText(ev.GetLocation())...)
		parts = append(parts, ev.GetJoinLink())
		return reviewableMessage("event", ev.GetContextInfo(), parts), true
	}
	if inv := msg.GetGroupInviteMessage(); inv != nil {
		return reviewableMessage("groups_v4_invite", inv.GetContextInfo(), []string{inv.GetGroupName(), inv.GetCaption()}), true
	}
	if p := msg.GetProductMessage(); p != nil {
		return reviewableMessage("product", p.GetContextInfo(), productText(p)), true
	}
	if r := msg.GetButtonsResponseMessage(); r != nil {
		return reviewableMessage("buttons_response", r.GetContextInfo(), []string{r.GetSelectedDisplayText()}), true
	}
	if r := msg.GetListResponseMessage(); r != nil {
		return reviewableMessage("list_response", r.GetContextInfo(), []string{r.GetTitle(), r.GetDescription()}), true
	}
	if r := msg.GetTemplateButtonReplyMessage(); r != nil {
		return reviewableMessage("template_button_reply", r.GetContextInfo(), []string{r.GetSelectedDisplayText()}), true
	}
	if r := msg.GetInteractiveResponseMessage(); r != nil {
		return reviewableMessage("interactive_response", r.GetContextInfo(), []string{r.GetBody().GetText()}), true
	}
	if o := msg.GetOrderMessage(); o != nil {
		return reviewableMessage("order", o.GetContextInfo(), []string{o.GetOrderTitle(), o.GetMessage()}), true
	}
	if inv := msg.GetInvoiceMessage(); inv != nil {
		return reviewableMessage("invoice", nil, []string{inv.GetNote()}), true
	}
	if hsm := msg.GetHighlyStructuredMessage(); hsm != nil {
		parts := templateMessageText(hsm.GetHydratedHsm())
		parts = append(parts, hsm.GetParams()...)
		for _, p := range hsm.GetLocalizableParams() {
			parts = append(parts, p.GetDefault())
		}
		return reviewableMessage("template", hsm.GetHydratedHsm().GetContextInfo(), parts), true
	}
	if inv := msg.GetNewsletterAdminInviteMessage(); inv != nil {
		return reviewableMessage("newsletter_invite", inv.GetContextInfo(), []string{inv.GetNewsletterName(), inv.GetCaption()}), true
	}
	if inv := msg.GetNewsletterFollowerInviteMessageV2(); inv != nil {
		return reviewableMessage("newsletter_invite", inv.GetContextInfo(), []string{inv.GetNewsletterName(), inv.GetCaption()}), true
	}
	if ev := msg.GetEventInviteMessage(); ev != nil {
		return reviewableMessage("event_invite", ev.GetContextInfo(), []string{ev.GetEventTitle(), ev.GetCaption(), ev.GetLocationName(), ev.GetCallLink()}), true
	}
	if sc := msg.GetScheduledCallCreationMessage(); sc != nil {
		return reviewableMessage("scheduled_call", nil, []string{sc.GetTitle()}), true
	}
	if bc := msg.GetBcallMessage(); bc != nil {
		return reviewableMessage("bcall", nil, []string{bc.GetCaption()}), true
	}
	if sp := msg.GetStickerPackMessage(); sp != nil {
		return reviewableMessage("sticker_pack", sp.GetContextInfo(), []string{sp.GetName(), sp.GetPublisher(), sp.GetCaption(), sp.GetPackDescription()}), true
	}
	if snap := pollResultSnapshot(msg); snap != nil {
		parts := []string{snap.GetName()}
		for _, v := range snap.GetPollVotes() {
			parts = append(parts, v.GetOptionName())
		}
		return reviewableMessage("poll_result", snap.GetContextInfo(), parts), true
	}
	if opt := msg.GetPollAddOptionMessage(); opt != nil {
		return reviewableMessage("poll_add_option", nil, []string{opt.GetAddOption().GetOptionName()}), true
	}
	if sq := msg.GetStatusQuotedMessage(); sq != nil {
		return reviewableMessage("status_quoted", nil, []string{sq.GetText()}), true
	}
	if sqa := msg.GetStatusQuestionAnswerMessage(); sqa != nil {
		return reviewableMessage("status_question_answer", nil, []string{sqa.GetText()}), true
	}
	if qr := msg.GetQuestionResponseMessage(); qr != nil {
		return reviewableMessage("question_response", nil, []string{qr.GetText()}), true
	}
	if pr := msg.GetPaymentReminderMessage(); pr != nil {
		return reviewableMessage("payment_reminder", nil, []string{pr.GetDescription()}), true
	}
	if sp := msg.GetSplitPaymentMessage(); sp != nil {
		return reviewableMessage("split_payment", sp.GetContextInfo(), []string{sp.GetDescription()}), true
	}
	if rr := msg.GetRichResponseMessage(); rr != nil {
		parts := make([]string, 0, len(rr.GetSubmessages()))
		for _, sub := range rr.GetSubmessages() {
			parts = append(parts, sub.GetMessageText())
		}
		return reviewableMessage("rich_response", rr.GetContextInfo(), parts), true
	}
	return extractedMessage{}, false
}

func reviewableMessage(msgType string, ci *waE2E.ContextInfo, parts []string) extractedMessage {
	quotedID, isForwarded := extractContextMeta(ci)
	return extractedMessage{msgType: msgType, body: joinReviewText(parts), quotedID: quotedID, isForwarded: isForwarded}
}

// joinReviewText keeps each distinct non-empty part once, one per line.
func joinReviewText(parts []string) string {
	seen := make(map[string]bool, len(parts))
	lines := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" || seen[part] {
			continue
		}
		seen[part] = true
		lines = append(lines, part)
	}
	return strings.Join(lines, "\n")
}

// appendReviewText adds each part the body does not already show on its own line.
// The body itself is kept exactly as sent.
func appendReviewText(body string, parts ...string) string {
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" || strings.Contains(body, part) {
			continue
		}
		if body != "" {
			body += "\n"
		}
		body += part
	}
	return body
}

func linkPreviewText(ext *waE2E.ExtendedTextMessage) string {
	return joinReviewText([]string{ext.GetTitle(), ext.GetDescription(), ext.GetMatchedText()})
}

func pollCreation(msg *waE2E.Message) *waE2E.PollCreationMessage {
	for _, poll := range []*waE2E.PollCreationMessage{
		msg.GetPollCreationMessage(),
		msg.GetPollCreationMessageV2(),
		msg.GetPollCreationMessageV3(),
		msg.GetPollCreationMessageV5(),
		msg.GetPollCreationMessageV6(),
	} {
		if poll != nil {
			return poll
		}
	}
	return nil
}

func pollResultSnapshot(msg *waE2E.Message) *waE2E.PollResultSnapshotMessage {
	for _, snap := range []*waE2E.PollResultSnapshotMessage{
		msg.GetPollResultSnapshotMessage(),
		msg.GetPollResultSnapshotMessageV3(),
	} {
		if snap != nil {
			return snap
		}
	}
	return nil
}

func templateMessageText(tpl *waE2E.TemplateMessage) []string {
	if tpl == nil {
		return nil
	}
	parts := hydratedTemplateText(tpl.GetHydratedTemplate())
	parts = append(parts, hydratedTemplateText(tpl.GetHydratedFourRowTemplate())...)
	parts = append(parts, interactiveText(tpl.GetInteractiveMessageTemplate())...)
	return parts
}

func locationText(loc *waE2E.LocationMessage) []string {
	return []string{loc.GetName(), loc.GetAddress(), loc.GetComment(), loc.GetURL()}
}

func mediaHeaderText(img *waE2E.ImageMessage, vid *waE2E.VideoMessage, doc *waE2E.DocumentMessage, loc *waE2E.LocationMessage) []string {
	return append([]string{img.GetCaption(), vid.GetCaption(), doc.GetCaption(), doc.GetTitle(), doc.GetFileName()}, locationText(loc)...)
}

func productText(p *waE2E.ProductMessage) []string {
	product := p.GetProduct()
	return []string{product.GetTitle(), product.GetDescription(), product.GetURL(), p.GetBody(), p.GetFooter()}
}

func hydratedTemplateText(t *waE2E.TemplateMessage_HydratedFourRowTemplate) []string {
	parts := []string{t.GetHydratedTitleText()}
	parts = append(parts, mediaHeaderText(t.GetImageMessage(), t.GetVideoMessage(), t.GetDocumentMessage(), t.GetLocationMessage())...)
	parts = append(parts, t.GetHydratedContentText(), t.GetHydratedFooterText())
	for _, button := range t.GetHydratedButtons() {
		parts = append(parts,
			button.GetQuickReplyButton().GetDisplayText(),
			button.GetUrlButton().GetDisplayText(), button.GetUrlButton().GetURL(),
			button.GetCallButton().GetDisplayText(), button.GetCallButton().GetPhoneNumber(),
		)
	}
	return parts
}

func interactiveText(im *waE2E.InteractiveMessage) []string {
	header := im.GetHeader()
	parts := []string{header.GetTitle(), header.GetSubtitle()}
	parts = append(parts, mediaHeaderText(header.GetImageMessage(), header.GetVideoMessage(), header.GetDocumentMessage(), header.GetLocationMessage())...)
	if header.GetProductMessage() != nil {
		parts = append(parts, productText(header.GetProductMessage())...)
	}
	parts = append(parts, im.GetBody().GetText(), im.GetFooter().GetText())
	for _, button := range im.GetNativeFlowMessage().GetButtons() {
		parts = append(parts, nativeFlowParamsText(button.GetButtonParamsJSON())...)
	}
	for _, card := range im.GetCarouselMessage().GetCards() {
		parts = append(parts, interactiveText(card)...)
	}
	return parts
}

// nativeFlowTextKeys are the native-flow button params WhatsApp renders or
// opens (labels, list rows, links, numbers, codes), in display order. IDs and
// other machine fields are left out.
var nativeFlowTextKeys = []string{"header", "title", "display_text", "description", "url", "merchant_url", "phone_number", "copy_code"}

func nativeFlowParamsText(paramsJSON string) []string {
	var params any
	if paramsJSON == "" || json.Unmarshal([]byte(paramsJSON), &params) != nil {
		return nil
	}
	return nativeFlowValueText(params)
}

func nativeFlowValueText(value any) []string {
	var parts []string
	switch v := value.(type) {
	case []any:
		for _, item := range v {
			parts = append(parts, nativeFlowValueText(item)...)
		}
	case map[string]any:
		for _, key := range nativeFlowTextKeys {
			if text, ok := v[key].(string); ok {
				parts = append(parts, text)
			}
		}
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			if _, isText := v[key].(string); !isText {
				parts = append(parts, nativeFlowValueText(v[key])...)
			}
		}
	}
	return parts
}

type vcardValueKind int

const (
	vcardURI vcardValueKind = iota
	vcardText
	vcardStructured
)

// vcardTextProps are the vCard properties a contact card shows. URI values
// (links, numbers, addresses) stay whole; unescaped semicolons separate the
// components of structured values only.
var vcardTextProps = map[string]vcardValueKind{
	"TEL": vcardURI, "EMAIL": vcardURI, "URL": vcardURI,
	"FN": vcardText, "TITLE": vcardText, "NOTE": vcardText,
	"ORG": vcardStructured, "ADR": vcardStructured,
}

var vcardUnescape = map[vcardValueKind]*strings.Replacer{
	vcardText:       strings.NewReplacer(`\n`, " ", `\N`, " ", `\,`, ",", `\;`, ";", `\\`, `\`),
	vcardStructured: strings.NewReplacer(`\n`, " ", `\N`, " ", `\,`, ",", `\;`, ";", `\\`, `\`, ";", " "),
}

func contactText(c *waE2E.ContactMessage) []string {
	parts := []string{c.GetDisplayName()}
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "").Replace(c.GetVcard())
	for _, line := range strings.Split(unfolded, "\n") {
		name, value, ok := strings.Cut(strings.TrimRight(line, "\r"), ":")
		if !ok {
			continue
		}
		name, _, _ = strings.Cut(name, ";")
		if _, prop, grouped := strings.Cut(name, "."); grouped {
			name = prop
		}
		kind, shown := vcardTextProps[strings.ToUpper(name)]
		if !shown {
			continue
		}
		if unescape := vcardUnescape[kind]; unescape != nil {
			value = unescape.Replace(value)
		}
		parts = append(parts, strings.Join(strings.Fields(value), " "))
	}
	return parts
}
