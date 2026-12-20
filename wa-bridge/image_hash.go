package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

const (
	imageVersion   = "sha256+pdq256-v1/canonical-v1"
	imageByteLimit = 5 << 20
	imageWindow    = 10 * time.Minute
)

type imageRequest struct {
	MessageID string `json:"messageId"`
	ChatID    string `json:"chatId"`
	Purpose   string `json:"purpose"`
}

type imageFingerprint struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
	PDQ     string `json:"pdq"`
	Quality int    `json:"quality"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

type imageMedia interface {
	whatsmeow.DownloadableMessage
	GetMimetype() string
	GetFileLength() uint64
}

// Never traverse quoted messages, carousels, stickers or arbitrary nested
// content. Only the first directly displayed image header is eligible.
func directImage(msg *waE2E.Message) imageMedia {
	if msg == nil || msg.GetViewOnceMessage() != nil || msg.GetViewOnceMessageV2() != nil ||
		msg.GetViewOnceMessageV2Extension() != nil || msg.GetEphemeralMessage() != nil {
		return nil
	}
	if doc := msg.GetDocumentMessage(); doc != nil {
		return doc
	}
	tpl := msg.GetTemplateMessage()
	for _, img := range []*waE2E.ImageMessage{
		msg.GetImageMessage(), msg.GetInstantImageMessage(), msg.GetButtonsMessage().GetImageMessage(),
		tpl.GetHydratedTemplate().GetImageMessage(), tpl.GetHydratedFourRowTemplate().GetImageMessage(),
		tpl.GetInteractiveMessageTemplate().GetHeader().GetImageMessage(),
		msg.GetInteractiveMessage().GetHeader().GetImageMessage(),
	} {
		if img != nil {
			if img.GetViewOnce() {
				return nil
			}
			return img
		}
	}
	return nil
}

func supportedMedia(img imageMedia) bool {
	if img == nil || img.GetFileLength() == 0 || img.GetFileLength() > imageByteLimit ||
		len(img.GetFileSHA256()) != 32 || len(img.GetFileEncSHA256()) != 32 ||
		len(img.GetMediaKey()) != 32 || !strings.HasPrefix(img.GetDirectPath(), "/") {
		return false
	}
	switch strings.ToLower(img.GetMimetype()) {
	case "image/jpeg", "image/png", "image/webp":
		return true
	}
	return false
}

type imageTicket struct {
	gen     uint64
	until   time.Time
	content [32]byte
	taken   bool
}

// Consent to hash a self-chat copy and permission for shadow matching are
// separate. The short-lived in-memory index also records exclusions which
// would be lost by inspecting only the unwrapped protobuf in the message DB.
type imageService struct {
	collect, shadow bool
	bin             string
	mu              sync.Mutex
	recent          map[imageRequest]imageTicket
	busy            sync.Mutex
}

func newImageService() *imageService {
	collect := os.Getenv("IMAGE_HASH_COLLECT") == "1"
	shadow := os.Getenv("IMAGE_HASH_MODE") == "shadow"
	bin := os.Getenv("IMAGE_HASH_BIN")
	if !filepath.IsAbs(bin) || (!collect && !shadow) {
		return nil
	}
	return &imageService{collect: collect, shadow: shadow, bin: bin, recent: make(map[imageRequest]imageTicket)}
}

func (s *imageService) remember(evt *events.Message, content []byte, wid, lid string, gen uint64, now time.Time) bool {
	if wid == "" || len(content) == 0 || evt.SourceWebMsg != nil || evt.UnavailableRequestID != "" ||
		evt.IsViewOnce || evt.IsViewOnceV2 || evt.IsViewOnceV2Extension || evt.IsEphemeral || evt.IsEdit ||
		evt.IsLottieSticker || evt.Info.IsGroup || evt.Info.ID == "" || evt.Info.Chat.User == "" || evt.Info.Chat.User == "0" ||
		(evt.Info.Chat.Server != types.DefaultUserServer && evt.Info.Chat.Server != types.HiddenUserServer) ||
		!supportedMedia(directImage(evt.Message)) {
		return false
	}
	chat := canonicalJID(evt.Info.Chat)
	self := chat == wid || chat == lid
	req := imageRequest{MessageID: string(evt.Info.ID), ChatID: chat, Purpose: "shadow"}
	switch {
	case s.collect && evt.Info.IsFromMe && self:
		req.Purpose = "collect"
	case s.shadow && !evt.Info.IsFromMe && !self:
	default:
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, t := range s.recent {
		if t.gen != gen || !t.until.After(now) {
			delete(s.recent, k)
		}
	}
	if _, ok := s.recent[req]; ok || len(s.recent) >= 256 {
		return false
	}
	s.recent[req] = imageTicket{gen: gen, until: now.Add(imageWindow), content: sha256.Sum256(content)}
	return req.Purpose == "shadow"
}

func (s *imageService) take(req imageRequest, now time.Time) (imageTicket, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.recent[req]
	if !ok || t.taken || !now.Before(t.until) {
		return imageTicket{}, false
	}
	t.taken = true
	s.recent[req] = t
	return t, true
}

var errImageUnavailable = errors.New("image unavailable")

func (b *WhatsmeowBridge) hashImage(ctx context.Context, req imageRequest) (imageFingerprint, error) {
	var empty imageFingerprint
	s := b.images
	if s == nil || !s.busy.TryLock() {
		return empty, errImageUnavailable
	}
	defer s.busy.Unlock()
	t, ok := s.take(req, time.Now())
	if !ok || !b.isGenActive(t.gen) {
		return empty, errImageUnavailable
	}
	cli := b.currentClient()
	if cli == nil {
		return empty, errImageUnavailable
	}
	load := func() ([]byte, bool) {
		stored, found, err := b.store.GetMessage(ctx, req.MessageID)
		return stored.Content, err == nil && found && !stored.Edited && stored.ChatJID == req.ChatID &&
			stored.FromMe == (req.Purpose == "collect") && sha256.Sum256(stored.Content) == t.content
	}
	raw, ok := load()
	msg := new(waE2E.Message)
	if !ok || proto.Unmarshal(raw, msg) != nil || !b.isGenActive(t.gen) {
		return empty, errImageUnavailable
	}
	img := directImage(msg)
	if !supportedMedia(img) {
		return empty, errImageUnavailable
	}
	result, err := s.downloadHash(ctx, img, cli.DownloadToFile)
	if err != nil {
		return empty, errImageUnavailable
	}
	if _, ok := load(); !ok || !b.isGenActive(t.gen) || b.currentClient() != cli {
		return empty, errImageUnavailable
	}
	return result, nil
}

type imageDownload func(context.Context, whatsmeow.DownloadableMessage, whatsmeow.File) error

func (s *imageService) downloadHash(ctx context.Context, img imageMedia, download imageDownload) (imageFingerprint, error) {
	var empty imageFingerprint
	if !supportedMedia(img) {
		return empty, errImageUnavailable
	}
	// WhatsApp's encrypted file adds at most a block of padding and a 10-byte MAC.
	buf := &mediaBuffer{data: make([]byte, 0, int(img.GetFileLength())+16+10)}
	defer clear(buf.data[:cap(buf.data)])
	dctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	err := download(dctx, img, buf)
	cancel()
	if err != nil || len(buf.data) != int(img.GetFileLength()) ||
		http.DetectContentType(buf.data) != strings.ToLower(img.GetMimetype()) {
		return empty, errImageUnavailable
	}
	digest := sha256.Sum256(buf.data)
	if !bytes.Equal(digest[:], img.GetFileSHA256()) {
		return empty, errImageUnavailable
	}
	hctx, stop := context.WithTimeout(ctx, 2*time.Second)
	defer stop()
	cmd := exec.CommandContext(hctx, s.bin, "hash", "-")
	cmd.Env = []string{"GOMEMLIMIT=192MiB", "GOMAXPROCS=1"}
	cmd.Stdin = bytes.NewReader(buf.data)
	output := &mediaBuffer{data: make([]byte, 0, 1024)}
	cmd.Stdout = output
	if cmd.Run() != nil {
		return empty, errImageUnavailable
	}
	var result imageFingerprint
	if json.Unmarshal(output.data, &result) != nil || result.Version != imageVersion || result.SHA256 != hex.EncodeToString(digest[:]) ||
		len(result.PDQ) != 64 || result.Quality < 0 || result.Quality > 100 ||
		result.Width < 160 || result.Height < 160 || result.Width > 4096 || result.Height > 4096 {
		return empty, errImageUnavailable
	}
	if _, err := hex.DecodeString(result.PDQ); err != nil {
		return empty, errImageUnavailable
	}
	return result, nil
}
