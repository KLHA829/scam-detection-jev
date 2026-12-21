package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

const (
	maxVoiceNoteWAVBytes = 6 << 20
	maxVoiceNoteSeconds  = 30
	opusSampleRate       = 48000
)

var (
	errVoiceNoteNotSelf = errors.New("voice notes can only be sent to the paired account's self-chat")
	errVoiceNoteAudio   = errors.New("voice note must be valid audio of at most 30 seconds")
)

type voiceNoteClient interface {
	Upload(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error)
	SendMessage(context.Context, types.JID, *waE2E.Message, ...whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error)
}

func isVoiceNoteWAV(wav []byte) bool {
	return len(wav) > 44 && string(wav[:4]) == "RIFF" && string(wav[8:12]) == "WAVE"
}

func voiceNoteTarget(chatID string, ownPN, ownLID types.JID) (types.JID, error) {
	target, err := parseInputJID(chatID)
	if err != nil {
		return types.EmptyJID, fmt.Errorf("%w: invalid voice note chat ID", errBadRequest)
	}
	if target != ownPN.ToNonAD() && target != ownLID.ToNonAD() {
		return types.EmptyJID, errVoiceNoteNotSelf
	}
	return target, nil
}

func (b *WhatsmeowBridge) SendVoiceNote(ctx context.Context, chatID string, wav []byte) (string, error) {
	b.mu.RLock()
	cli, gen, ready := b.client, b.connGen, b.connected && b.loggedIn
	b.mu.RUnlock()
	if !ready || cli == nil || cli.Store == nil {
		return "", errNotReady
	}
	ownPN, ownLID := cli.Store.GetJID(), cli.Store.GetLID()
	target, err := voiceNoteTarget(chatID, ownPN, ownLID)
	if err != nil {
		return "", err
	}
	if !b.voiceNoteMu.TryLock() {
		return "", fmt.Errorf("%w: voice note sender busy", errNotReady)
	}
	defer b.voiceNoteMu.Unlock()
	current := func() bool {
		b.mu.RLock()
		defer b.mu.RUnlock()
		return b.client == cli && b.connGen == gen && b.connected && b.loggedIn &&
			cli.Store.GetJID() == ownPN && cli.Store.GetLID() == ownLID
	}
	opus, seconds, err := encodeVoiceNote(ctx, b.voiceNoteFFmpeg, wav)
	if err != nil {
		return "", err
	}
	return uploadVoiceNote(ctx, cli, current, target, opus, seconds)
}

func encodeVoiceNote(ctx context.Context, ffmpeg string, wav []byte) ([]byte, uint32, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
		"-protocol_whitelist", "pipe", "-f", "wav", "-i", "pipe:0", "-map", "0:a:0",
		"-map_metadata", "-1", "-t", strconv.Itoa(maxVoiceNoteSeconds+1), "-ac", "1",
		"-ar", strconv.Itoa(opusSampleRate), "-c:a", "libopus", "-b:a", "64k", "-f", "ogg", "pipe:1")
	var stderr bytes.Buffer
	cmd.Stdin = bytes.NewReader(wav)
	cmd.Stderr = &stderr
	opus, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if ctx.Err() == nil && errors.As(err, &exit) && !isFFmpegConfigError(stderr.String()) {
			return nil, 0, errVoiceNoteAudio
		}
		return nil, 0, errors.New("could not run FFmpeg for voice note encoding")
	}
	seconds, err := voiceNoteDuration(opus)
	return opus, seconds, err
}

func isFFmpegConfigError(stderr string) bool {
	msg := bytes.ToLower([]byte(stderr))
	for _, needle := range []string{
		"unknown encoder",
		"encoder 'libopus' not found",
		"unrecognized option",
		"option not found",
		"protocol not found",
		"requested output format",
	} {
		if bytes.Contains(msg, []byte(needle)) {
			return true
		}
	}
	return false
}

func voiceNoteDuration(ogg []byte) (uint32, error) {
	var preSkip uint64
	for first := true; len(ogg) >= 27; first = false {
		segments := int(ogg[26])
		header := 27 + segments
		if string(ogg[:4]) != "OggS" || len(ogg) < header {
			break
		}
		end := header
		for _, size := range ogg[27:header] {
			end += int(size)
		}
		if end > len(ogg) {
			break
		}
		if first {
			packet := ogg[header:end]
			if len(packet) < 19 || string(packet[:8]) != "OpusHead" || packet[9] != 1 {
				break
			}
			preSkip = uint64(binary.LittleEndian.Uint16(packet[10:12]))
		}
		if ogg[5]&4 != 0 && end == len(ogg) {
			granule := binary.LittleEndian.Uint64(ogg[6:14])
			if granule > preSkip && granule-preSkip <= maxVoiceNoteSeconds*opusSampleRate {
				return uint32((granule - preSkip + opusSampleRate - 1) / opusSampleRate), nil
			}
			break
		}
		ogg = ogg[end:]
	}
	return 0, errVoiceNoteAudio
}

func uploadVoiceNote(ctx context.Context, cli voiceNoteClient, current func() bool, target types.JID, opus []byte, seconds uint32) (string, error) {
	if !current() {
		return "", errNotReady
	}
	uploaded, err := cli.Upload(ctx, opus, whatsmeow.MediaAudio)
	if err != nil {
		return "", errors.New("voice note upload failed")
	}
	if !current() {
		return "", errNotReady
	}
	response, err := cli.SendMessage(ctx, target, &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		URL:              proto.String(uploaded.URL),
		DirectPath:       proto.String(uploaded.DirectPath),
		MediaKey:         uploaded.MediaKey,
		FileSHA256:       uploaded.FileSHA256,
		FileEncSHA256:    uploaded.FileEncSHA256,
		FileLength:       proto.Uint64(uploaded.FileLength),
		StreamingSidecar: uploaded.StreamingSidecar,
		Mimetype:         proto.String("audio/ogg; codecs=opus"),
		PTT:              proto.Bool(true),
		Seconds:          proto.Uint32(seconds),
	}})
	if err != nil {
		return "", errors.New("voice note send failed")
	}
	return string(response.ID), nil
}
