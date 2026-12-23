package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
)

func voiceNoteTestWAV(seconds int) []byte {
	const rate = 8000
	wav := make([]byte, 44+rate*2*seconds)
	copy(wav, "RIFF")
	binary.LittleEndian.PutUint32(wav[4:], uint32(len(wav)-8))
	copy(wav[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wav[16:], 16)
	binary.LittleEndian.PutUint16(wav[20:], 1)
	binary.LittleEndian.PutUint16(wav[22:], 1)
	binary.LittleEndian.PutUint32(wav[24:], rate)
	binary.LittleEndian.PutUint32(wav[28:], rate*2)
	binary.LittleEndian.PutUint16(wav[32:], 2)
	binary.LittleEndian.PutUint16(wav[34:], 16)
	copy(wav[36:], "data")
	binary.LittleEndian.PutUint32(wav[40:], uint32(len(wav)-44))
	return wav
}

func TestVoiceNoteRouteRequiresLoopbackTokenAndBoundedWAV(t *testing.T) {
	backend := &fakeBackend{}
	handler := NewBridgeHandler(backend, "test-token")
	wav := voiceNoteTestWAV(1)
	const route = "/v1/send/voice-note?chatId=123%40c.us"
	for _, tc := range []struct {
		name, path, remote, auth, mime string
		body                           []byte
		want                           int
	}{
		{"valid", route, "127.0.0.1:1234", "Bearer test-token", "audio/wav", wav, 200},
		{"no token", route, "127.0.0.1:1234", "", "audio/wav", wav, 401},
		{"not loopback", route, "192.0.2.1:1234", "Bearer test-token", "audio/wav", wav, 403},
		{"missing identity", "/v1/send/voice-note", "127.0.0.1:1234", "Bearer test-token", "audio/wav", wav, 400},
		{"wrong MIME", route, "127.0.0.1:1234", "Bearer test-token", "audio/ogg", wav, 415},
		{"not WAV", route, "127.0.0.1:1234", "Bearer test-token", "audio/wav", []byte("bad"), 400},
		{"oversized", route, "127.0.0.1:1234", "Bearer test-token", "audio/wav", make([]byte, maxVoiceNoteWAVBytes+1), 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			backend.lastCall = ""
			req := httptest.NewRequest(http.MethodPost, tc.path, bytes.NewReader(tc.body))
			req.RemoteAddr = tc.remote
			req.Header.Set("Authorization", tc.auth)
			req.Header.Set("Content-Type", tc.mime)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status %d, want %d: %s", rec.Code, tc.want, rec.Body.String())
			}
			if tc.want == 200 && (!strings.Contains(rec.Body.String(), "msg-voice-1") || !strings.HasPrefix(backend.lastCall, "voice-note:123@c.us:")) {
				t.Fatalf("voice note not sent: %q, %s", backend.lastCall, rec.Body.String())
			}
			if tc.want != 200 && backend.lastCall != "" {
				t.Fatalf("invalid request reached backend: %q", backend.lastCall)
			}
		})
	}
}

func TestVoiceNoteRejectsOtherRecipientsBeforeEncoding(t *testing.T) {
	pn := types.NewJID("123", types.DefaultUserServer)
	lid := types.NewJID("456", types.HiddenUserServer)
	for _, tc := range []struct {
		input string
		want  types.JID
	}{
		{"123@c.us", pn}, {"456@lid", lid},
	} {
		got, err := voiceNoteTarget(tc.input, pn, lid)
		if err != nil || got != tc.want {
			t.Fatalf("target %s: %v, %v", tc.input, got, err)
		}
	}
	b := &WhatsmeowBridge{
		client:    &whatsmeow.Client{Store: &store.Device{ID: &pn, LID: lid}},
		connected: true, loggedIn: true, voiceNoteFFmpeg: "must-not-run",
	}
	for _, input := range []string{"124@c.us", "123@g.us", "123@lid", "456@c.us"} {
		if _, err := b.SendVoiceNote(t.Context(), input, voiceNoteTestWAV(1)); !errors.Is(err, errVoiceNoteNotSelf) {
			t.Fatalf("target %s: %v", input, err)
		}
	}
}

type testVoiceNoteClient struct {
	format  whatsmeow.MediaType
	audio   []byte
	target  types.JID
	message *waE2E.Message
}

func (c *testVoiceNoteClient) Upload(_ context.Context, data []byte, format whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
	c.format, c.audio = format, data
	return whatsmeow.UploadResponse{URL: "media-url", DirectPath: "media-path", MediaKey: []byte{1}, FileSHA256: []byte{2}, FileEncSHA256: []byte{3}, FileLength: uint64(len(data))}, nil
}

func (c *testVoiceNoteClient) SendMessage(_ context.Context, target types.JID, message *waE2E.Message, _ ...whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
	c.target, c.message = target, message
	return whatsmeow.SendResponse{ID: "voice-id"}, nil
}

func TestVoiceNoteUploadsAudioAndSendsPTTOnlyForCurrentAccount(t *testing.T) {
	target := types.NewJID("123", types.DefaultUserServer)
	opus := []byte("encoded")
	fake := &testVoiceNoteClient{}
	id, err := uploadVoiceNote(t.Context(), fake, func() bool { return true }, target, opus, 2)
	if err != nil || id != "voice-id" || fake.target != target || fake.format != whatsmeow.MediaAudio || !bytes.Equal(fake.audio, opus) {
		t.Fatalf("unexpected send: %v, %q, %+v", err, id, fake)
	}
	msg := fake.message.GetAudioMessage()
	if !msg.GetPTT() || msg.GetMimetype() != "audio/ogg; codecs=opus" || msg.GetSeconds() != 2 ||
		msg.GetURL() != "media-url" || msg.GetDirectPath() != "media-path" || msg.GetFileLength() != uint64(len(opus)) ||
		!bytes.Equal(msg.GetMediaKey(), []byte{1}) || !bytes.Equal(msg.GetFileSHA256(), []byte{2}) ||
		!bytes.Equal(msg.GetFileEncSHA256(), []byte{3}) {
		t.Fatalf("unexpected AudioMessage: %v", msg)
	}
	fake = &testVoiceNoteClient{}
	_, err = uploadVoiceNote(t.Context(), fake, func() bool { return fake.audio == nil }, target, opus, 2)
	if !errors.Is(err, errNotReady) || fake.message != nil {
		t.Fatalf("account changed during upload: %v, %v", err, fake.message)
	}
}

func TestVoiceNoteFFmpegCreatesMonoOpusAndRejectsOverlongAudio(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("FFmpeg is optional")
	}
	encoders, err := exec.Command(ffmpeg, "-hide_banner", "-encoders").Output()
	if err != nil || !bytes.Contains(encoders, []byte("libopus")) {
		t.Skip("FFmpeg libopus is optional")
	}
	ogg, seconds, err := encodeVoiceNote(t.Context(), ffmpeg, voiceNoteTestWAV(1))
	if err != nil || seconds != 1 || !bytes.HasPrefix(ogg, []byte("OggS")) {
		t.Fatalf("unexpected encoding: %v, %d seconds", err, seconds)
	}
	if _, _, err := encodeVoiceNote(t.Context(), ffmpeg, voiceNoteTestWAV(maxVoiceNoteSeconds+2)); !errors.Is(err, errVoiceNoteAudio) {
		t.Fatalf("overlong audio: %v", err)
	}
}

func TestIsFFmpegConfigError(t *testing.T) {
	if !isFFmpegConfigError("Unknown encoder 'libopus'") {
		t.Fatal("expected unknown encoder to be treated as config error")
	}
	if !isFFmpegConfigError("Unrecognized option 'protocol_whitelist'.") {
		t.Fatal("expected unrecognized option to be treated as config error")
	}
	if isFFmpegConfigError("pipe:0: Invalid data found when processing input") {
		t.Fatal("expected invalid input data to stay an audio error")
	}
}
