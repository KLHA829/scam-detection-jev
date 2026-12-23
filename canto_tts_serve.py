"""Opt-in local Cantonese speech worker (GET /health, POST /v1/synthesize)."""

import json
import os
import platform
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from threading import Lock


ROOT = Path(__file__).resolve().parent
DIGITS = str.maketrans("0123456789０１２３４５６７８９", "零一二三四五六七八九" * 2)
MODEL = "jyutvoice"


class FrameLimitReached(Exception):
    pass


def positive_env(name, default):
    value = int(os.environ.get(name, default))
    if value <= 0:
        raise ValueError(f"{name} must be a positive integer")
    return value


def speech_text(text):
    return re.sub(r"[0-9０-９]+", lambda match: " ".join(match[0].translate(DIGITS)), text)


def bounded_acoustic(acoustic, max_frames):
    def predict(*args, **kwargs):
        result = acoustic(*args, **kwargs)
        if result.mu_y.shape[-1] >= max_frames:
            raise FrameLimitReached()
        return result

    return predict


def wav_synthesizer(model_dir, threads, max_frames):
    acoustic_dir = model_dir / "onnx_models"
    runtime_dir = model_dir / "runtime"
    if not (acoustic_dir / "manifest.json").is_file() or not (runtime_dir / "jyutvoice").is_dir():
        raise ValueError("local JyutVoice setup missing; follow the README and run scripts/download_canto_tts_model.sh")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"

    import nltk
    # g2p_en attempts downloads on import if these archives are absent.
    try:
        nltk.data.find("corpora/cmudict.zip")
        nltk.data.find("taggers/averaged_perceptron_tagger.zip")
        nltk.data.find("taggers/averaged_perceptron_tagger_eng/")
    except LookupError as error:
        raise ValueError("local NLTK data missing; follow the JyutVoice setup in the README") from error

    sys.path.insert(0, str(runtime_dir))
    import soundfile
    import torch
    import torchaudio
    from jyutvoice.utils.onnx_infer import (
        OUTPUT_SAMPLE_RATE,
        extract_spk_embedding,
        load_decoder_and_vocoder,
        prepare_text,
        synthesise_wave,
        to_16k_mono,
    )
    from jyutvoice.utils.onnx_synth import OnnxAcousticModel, load_session, text_tokens

    try:
        prepare_text("你好。")
    except (ImportError, OSError, RuntimeError, ValueError) as error:
        system = f"{platform.system()} {platform.machine()}"
        raise RuntimeError(f"JyutVoice Cantonese text preparation failed on {system}: {error}") from error

    torch.set_num_threads(threads)
    device = torch.device("cpu")
    pretrained_dir = model_dir / "pretrained_models"
    acoustic = OnnxAcousticModel(str(acoustic_dir), threads=threads)
    predict = bounded_acoustic(acoustic, max_frames)
    decoder, speaker_layer, vocoder = load_decoder_and_vocoder(
        str(runtime_dir / "configs/onnx_infer.yaml"), "onnx", str(pretrained_dir), device, threads=threads,
    )
    speaker_model = load_session(str(pretrained_dir / "campplus.onnx"), threads=1)
    reference, rate = torchaudio.load(str(runtime_dir / "playground/voices/yue-high-1.wav"))
    with torch.no_grad():
        embedding = torch.nn.functional.normalize(
            extract_spk_embedding(speaker_model, to_16k_mono(reference, rate)), dim=1,
        )
        speaker = speaker_layer(embedding)

    def synthesize(text):
        tokens = text_tokens(prepare_text(text), add_blank=acoustic.add_blank)
        audio, _ = synthesise_wave(
            predict, decoder, vocoder, embedding, speaker, tokens, device=device, seed=1234, length_scale=1.15,
        )
        output = BytesIO()
        soundfile.write(output, audio.squeeze(0).cpu().numpy(), OUTPUT_SAMPLE_RATE, format="WAV", subtype="PCM_16")
        return output.getvalue()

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
            return self.reply(200, {"ok": True, "model": MODEL})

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
        model_dir = ROOT / Path(os.environ.get("OPERATOR_TTS_MODEL_DIR", "models/jyutvoice")).expanduser()
        port = positive_env("OPERATOR_TTS_PORT", 8767)
        if port > 65535:
            raise ValueError("OPERATOR_TTS_PORT must be at most 65535")
        max_chars = positive_env("OPERATOR_TTS_MAX_CHARS", 160)
        max_body_bytes = positive_env("OPERATOR_TTS_MAX_BODY_BYTES", 4096)
        read_timeout = positive_env("OPERATOR_TTS_READ_TIMEOUT_SECONDS", 5)
        synthesize = wav_synthesizer(
            model_dir,
            positive_env("OPERATOR_TTS_THREADS", 4),
            positive_env("OPERATOR_TTS_MAX_FRAMES", 1500),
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
