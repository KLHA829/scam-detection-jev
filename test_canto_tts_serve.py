import io
import json
import unittest
import wave
from http.client import HTTPConnection
from threading import Thread

from canto_tts_serve import make_server


class CantoneseWorkerTest(unittest.TestCase):
    def setUp(self):
        self.spoken = []

        def stub(text):
            self.spoken.append(text)
            if text == "fail":
                raise RuntimeError("private error")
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
        self.assertTrue(json.loads(payload)["ok"])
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
