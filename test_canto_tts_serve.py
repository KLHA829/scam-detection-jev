import io
import json
import os
import sys
import unittest
import wave
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
from unittest.mock import Mock, patch

from canto_tts_serve import FrameLimitReached, bounded_acoustic, main, make_server, wav_synthesizer


class CantoneseWorkerTest(unittest.TestCase):
    def setUp(self):
        self.spoken = []

        def stub(text):
            self.spoken.append(text)
            if text == "fail":
                raise RuntimeError("private error")
            if text == "capped":
                raise FrameLimitReached()
            output = io.BytesIO()
            with wave.open(output, "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                wav.writeframes(b"\x00\x00")
            return output.getvalue()

        self.server = make_server(0, stub, max_chars=25, max_body_bytes=100, read_timeout=2)
        thread = Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, body=None, extra=None):
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        try:
            conn.request(method, path, body, {"Content-Type": "application/json", **(extra or {})})
            result = conn.getresponse()
            return result.status, result.getheader("Content-Type"), result.read()
        finally:
            conn.close()

    def test_health_and_wav(self):
        status, _, payload = self.request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(payload), {"ok": True, "model": "jyutvoice"})
        status, mime, payload = self.request(
            "POST", "/v1/synthesize", json.dumps({"text": "打 18222 或 ９２，開 WhatsApp"})
        )
        self.assertEqual((status, mime), (200, "audio/wav"))
        self.assertEqual(payload[:4], b"RIFF")
        self.assertEqual(self.spoken, ["打 一 八 二 二 二 或 九 二，開 WhatsApp"])

    def test_rejects_invalid_large_and_browser_requests(self):
        for body, headers, status in [
            ("{bad", {}, 400),
            ('{"text":" "}', {}, 422),
            ('{"text":"\\ud800"}', {}, 422),
            (json.dumps({"text": "a" * 26}), {}, 413),
            (json.dumps({"text": "a" * 100}), {}, 413),
            ('{"text":"Hi"}', {"Content-Type": "text/plain"}, 415),
            ('{"text":"Hi"}', {"Origin": "https://example.com"}, 403),
            ('{"text":"Hi"}', {"Host": "example.com"}, 403),
        ]:
            with self.subTest(status=status, headers=headers):
                self.assertEqual(self.request("POST", "/v1/synthesize", body, headers)[0], status)
        self.assertEqual(self.spoken, [])

    def test_synthesis_failure_does_not_expose_error_or_leave_worker_busy(self):
        status, _, payload = self.request("POST", "/v1/synthesize", '{"text":"fail"}')
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(payload), {"error": "speech synthesis failed"})
        self.assertEqual(self.request("POST", "/v1/synthesize", '{"text":"ok"}')[0], 200)

    def test_frame_limit_does_not_send_audio_or_leave_worker_busy(self):
        status, mime, payload = self.request("POST", "/v1/synthesize", '{"text":"capped"}')
        self.assertEqual((status, mime), (422, "application/json"))
        self.assertEqual(json.loads(payload), {"error": "audio frame limit reached"})
        self.assertEqual(self.request("POST", "/v1/synthesize", '{"text":"ok"}')[0], 200)


class WavSynthesizerTest(unittest.TestCase):
    def test_rejects_generation_at_budget_regardless_of_codec_output(self):
        def acoustic(count):
            return SimpleNamespace(mu_y=SimpleNamespace(shape=(1, 80, count)))

        predict = bounded_acoustic(acoustic, max_frames=4)
        decoded = []

        def synthesize(count):
            frames = predict(count).mu_y.shape[-1]
            decoded.append(frames)
            output = io.BytesIO()
            with wave.open(output, "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
                wav.writeframes(b"\x00" * (frames * 480 * 2))
            return output.getvalue()

        for count in (4, 5):
            with self.subTest(count=count), self.assertRaises(FrameLimitReached):
                synthesize(count)
        for count in (2, 3):
            with self.subTest(count=count), wave.open(io.BytesIO(synthesize(count))) as wav:
                self.assertEqual(wav.getnframes(), count * 480)
        self.assertEqual(decoded, [2, 3])

    def test_missing_model_fails_without_importing_runtime(self):
        with TemporaryDirectory() as directory, self.assertRaisesRegex(ValueError, "local JyutVoice setup missing"):
            wav_synthesizer(Path(directory), threads=1, max_frames=4)

    def test_startup_does_not_open_health_when_cantonese_preparation_fails(self):
        prepare_text = Mock(side_effect=OSError("incompatible segmenter binary"))
        infer = SimpleNamespace(
            OUTPUT_SAMPLE_RATE=24000,
            extract_spk_embedding=None,
            load_decoder_and_vocoder=None,
            prepare_text=prepare_text,
            synthesise_wave=None,
            to_16k_mono=None,
        )
        modules = {
            "nltk": SimpleNamespace(data=SimpleNamespace(find=Mock())),
            "soundfile": SimpleNamespace(),
            "torch": SimpleNamespace(),
            "torchaudio": SimpleNamespace(),
            "jyutvoice.utils.onnx_infer": infer,
            "jyutvoice.utils.onnx_synth": SimpleNamespace(OnnxAcousticModel=None, load_session=None, text_tokens=None),
        }
        with TemporaryDirectory() as directory:
            model_dir = Path(directory)
            (model_dir / "runtime/jyutvoice").mkdir(parents=True)
            (model_dir / "onnx_models").mkdir()
            (model_dir / "onnx_models/manifest.json").touch()
            env = {"OPERATOR_TTS_ENABLED": "1", "OPERATOR_TTS_MODEL_DIR": directory}
            stderr = io.StringIO()
            with (
                patch.dict(os.environ, env),
                patch.dict(sys.modules, modules),
                patch.object(sys, "path", sys.path.copy()),
                patch.object(sys, "stderr", stderr),
                patch("canto_tts_serve.platform.system", return_value="Linux"),
                patch("canto_tts_serve.platform.machine", return_value="aarch64"),
                patch("canto_tts_serve.make_server") as server,
                self.assertRaises(SystemExit) as failure,
            ):
                main()
            self.assertEqual(failure.exception.code, 1)
            self.assertIn("JyutVoice Cantonese text preparation failed on Linux aarch64", stderr.getvalue())
            prepare_text.assert_called_once_with("你好。")
            server.assert_not_called()

    def test_main_defaults_to_port_8768(self):
        fake_server = Mock()
        fake_server.__enter__ = Mock(return_value=fake_server)
        fake_server.__exit__ = Mock(return_value=False)
        with (
            patch.dict(os.environ, {"OPERATOR_TTS_ENABLED": "1"}, clear=False),
            patch("canto_tts_serve.wav_synthesizer", return_value=lambda text: b""),
            patch("canto_tts_serve.make_server", return_value=fake_server) as make_srv,
        ):
            main()
        self.assertEqual(make_srv.call_args.args[0], 8768)
        fake_server.serve_forever.assert_called_once()
