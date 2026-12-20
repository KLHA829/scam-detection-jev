"""Opt-in local Cantonese speech worker (GET /health, POST /v1/synthesize)."""

import json
import os
import re
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock


ROOT = Path(__file__).resolve().parent
DIGITS = str.maketrans("0123456789０１２３４５６７８９", "零一二三四五六七八九" * 2)


class FrameLimitReached(Exception):
    pass


def positive_env(name, default):
    value = int(os.environ.get(name, default))
    if value <= 0:
        raise ValueError(f"{name} must be a positive integer")
    return value


def speech_text(text):
    return re.sub(r"[0-9０-９]+", lambda match: " ".join(match[0].translate(DIGITS)), text)


def wav_synthesizer(model_dir, threads, max_frames):
    manifest_path = model_dir / "browser_poc_manifest.json"
    if not manifest_path.is_file():
        raise ValueError("local Cantonese model missing; run scripts/download_canto_tts_model.sh")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    codec_path = model_dir / manifest["model_files"]["codec_meta"]
    codec = json.loads(codec_path.read_text(encoding="utf-8"))["codec_config"]
    samples_per_frame = codec["downsample_rate"]
    if type(samples_per_frame) is not int or samples_per_frame <= 0:
        raise ValueError("invalid model codec downsample rate")
    os.environ["HF_HUB_OFFLINE"] = "1"
    from canto_tts import CantoTTS

    model = CantoTTS(checkpoint=str(model_dir), backend="onnx", thread_count=threads)

    def synthesize(text):
        with TemporaryDirectory(prefix="canto-tts-") as scratch:
            path = Path(scratch) / "speech.wav"
            model.synthesize(text, str(path), max_new_frames=max_frames)
            with wave.open(str(path), "rb") as wav:
                samples = wav.getnframes()
                if wav.getframerate() != codec["sample_rate"] or samples <= 0 or samples % samples_per_frame:
                    raise ValueError("unexpected model WAV format")
                # The SDK exposes no stop reason. Filling the frame budget means it never observed EOS.
                if samples >= max_frames * samples_per_frame:
                    raise FrameLimitReached()
            return path.read_bytes()

    return synthesize


def make_server(port, synthesize, *, max_chars, max_body_bytes, read_timeout):
    busy = Lock()

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(read_timeout)
            super().setup()

        def log_message(self, *_args):
            pass

        def reply(self, status, payload, content_type="application/json"):
            if content_type == "application/json":
                payload = json.dumps(payload).encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(payload)
            except (ConnectionError, TimeoutError):
                pass

        def local_request(self):
            authority = self.headers.get("Host")
            return authority == f"127.0.0.1:{self.server.server_port}" and not self.headers.get("Origin")

        def do_GET(self):
            if not self.local_request():
                return self.reply(403, {"error": "local requests only"})
            if self.path != "/health":
                return self.reply(404, {"error": "not found"})
            return self.reply(200, {"ok": True, "model": "canto-tts-nano"})

        def do_POST(self):
            if not self.local_request():
                return self.reply(403, {"error": "local requests only"})
            if self.path != "/v1/synthesize":
                return self.reply(404, {"error": "not found"})
            if self.headers.get_content_type() != "application/json":
                return self.reply(415, {"error": "expected application/json"})
            if self.headers.get("Transfer-Encoding") or not self.headers.get("Content-Length"):
                return self.reply(411, {"error": "content length required"})
            try:
                size = int(self.headers["Content-Length"])
                if size <= 0:
                    raise ValueError()
                if size > max_body_bytes:
                    return self.reply(413, {"error": "request too large"})
                body = json.loads(self.rfile.read(size).decode("utf-8"))
            except TimeoutError:
                return self.reply(408, {"error": "request timed out"})
            except ValueError:
                return self.reply(400, {"error": "invalid request"})
            text = body.get("text") if isinstance(body, dict) else None
            if not isinstance(text, str) or not (text := text.strip()):
                return self.reply(422, {"error": "text is required"})
            try:
                text.encode("utf-8")
            except UnicodeEncodeError:
                return self.reply(422, {"error": "text is not valid Unicode"})
            if len(text) > max_chars:
                return self.reply(413, {"error": "text too long"})
            if not busy.acquire(blocking=False):
                return self.reply(503, {"error": "worker busy"})
            try:
                audio = synthesize(speech_text(text))
            except FrameLimitReached:
                return self.reply(422, {"error": "audio frame limit reached"})
            except Exception:  # noqa: BLE001 - backend failures must not expose input or crash the worker
                return self.reply(500, {"error": "speech synthesis failed"})
            finally:
                busy.release()
            return self.reply(200, audio, "audio/wav")

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def main():
    if os.environ.get("OPERATOR_TTS_ENABLED") != "1":
        print("Cantonese TTS disabled; set OPERATOR_TTS_ENABLED=1 to start.")
        return
    try:
        model_dir = ROOT / Path(os.environ.get("OPERATOR_TTS_MODEL_DIR", "models/canto-tts-nano")).expanduser()
        port = positive_env("OPERATOR_TTS_PORT", 8767)
        if port > 65535:
            raise ValueError("OPERATOR_TTS_PORT must be at most 65535")
        max_chars = positive_env("OPERATOR_TTS_MAX_CHARS", 160)
        max_body_bytes = positive_env("OPERATOR_TTS_MAX_BODY_BYTES", 4096)
        read_timeout = positive_env("OPERATOR_TTS_READ_TIMEOUT_SECONDS", 5)
        synthesize = wav_synthesizer(
            model_dir,
            positive_env("OPERATOR_TTS_THREADS", 4),
            positive_env("OPERATOR_TTS_MAX_FRAMES", 375),
        )
        with make_server(port, synthesize, max_chars=max_chars,
                         max_body_bytes=max_body_bytes, read_timeout=read_timeout) as server:
            print(f"Cantonese TTS listening on http://127.0.0.1:{port}", flush=True)
            server.serve_forever()
    except (ValueError, OSError, ImportError, RuntimeError) as error:
        print(f"Cantonese TTS startup failed: {error}", file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
