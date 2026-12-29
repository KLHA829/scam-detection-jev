"""Unit tests for the V12.2 bilingual context-only ONNX name guard."""
from __future__ import annotations

import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:
    import numpy as np
except ImportError:  # pragma: no cover - stdlib-only CI environment
    np = None

import jevlike_serve
import mask_config
import mask_runtime
import name_guard_onnx


class _FakeTokenizer:
    cls_token_id = 101
    mask_token_id = 103
    sep_token_id = 102
    pad_token_id = 0

    def encode_ids(self, text: str) -> list[int]:
        return [1000 + (ord(ch) % 500) for ch in text]


class _FakeOnnxEncoder:
    def __init__(self, feature_mode: str = "concat", feature_layers: int = 4, hidden: int = 768):
        self.session = object()
        self.feature_mode = feature_mode
        self.feature_layers = feature_layers
        self.hidden = hidden
        self.calls = 0

    def __call__(self, input_ids, attention_mask):
        self.calls += 1
        batch, width = input_ids.shape
        # Produce deterministic non-zero features keyed by token IDs so [MASK] slot differs per context.
        out = np.zeros((batch, width, self.feature_layers * self.hidden), dtype=np.float32)
        for row in range(batch):
            val = float(np.sum(input_ids[row])) / 10000.0
            out[row, :, :] = val
        return out


class _FakeOnnxSession:
    def __init__(self, probs: list[float]):
        self._probs = np.asarray(probs, dtype=np.float32)
        self.calls = 0

    def run(self, output_names, feeds):
        self.calls += 1
        assert output_names == ["prob"]
        arr = feeds["slot_emb"]
        assert arr.dtype == np.float32
        assert arr.ndim == 2 and arr.shape[1] == 768
        return [self._probs[: arr.shape[0]]]


class TestNameGuardOnnx(unittest.TestCase):
    def test_propose_name_candidates_english_and_cantonese(self) -> None:
        text = "搵返 Jason Wong 同陳大文，唔係公司職員或者銀行"
        cands = name_guard_onnx.propose_name_candidates(text)
        extracted = [text[a:b] for a, b in cands]
        self.assertIn("Jason Wong", extracted)
        self.assertIn("陳大文", extracted)
        self.assertNotIn("公司", extracted)
        self.assertNotIn("職員", extracted)
        self.assertNotIn("銀行", extracted)

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_augment_spans_batch_skips_covered_and_adds_utf16_spans(self) -> None:
        # Includes a non-BMP emoji (2 UTF-16 code units) before "Jason" to verify UTF-16 indexing.
        text = "😀搵返 Jason 同 David 覆我"
        # Suppose v5 already masked "David" (UTF-16 offsets).
        bounds = name_guard_onnx._utf16_bounds(text)
        david_idx = text.index("David")
        existing = [
            {
                "start": bounds[david_idx],
                "end": bounds[david_idx + len("David")],
                "label": "name",
            }
        ]
        encoder = _FakeOnnxEncoder()
        tokenizer = _FakeTokenizer()
        session = _FakeOnnxSession([0.995])
        guard = name_guard_onnx.OnnxNameGuard(session, threshold=0.98)

        result = guard.augment_spans_batch([text], [existing], encoder, tokenizer)
        self.assertEqual(encoder.calls, 1)
        self.assertEqual(session.calls, 1)
        spans = result[0]
        self.assertEqual(len(spans), 2)
        jason_idx = text.index("Jason")
        self.assertEqual(
            spans[0],
            {
                "start": bounds[jason_idx],
                "end": bounds[jason_idx + len("Jason")],
                "label": "name",
            },
        )
        self.assertEqual(spans[1], existing[0])

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_augment_spans_batch_skips_encoder_when_all_candidates_covered(self) -> None:
        text = "搵返 Jason"
        bounds = name_guard_onnx._utf16_bounds(text)
        idx = text.index("Jason")
        existing = [{"start": bounds[idx], "end": bounds[idx + len("Jason")], "label": "name"}]
        encoder = _FakeOnnxEncoder()
        session = _FakeOnnxSession([0.999])
        guard = name_guard_onnx.OnnxNameGuard(session, threshold=0.98)

        result = guard.augment_spans_batch([text], [existing], encoder, _FakeTokenizer())
        self.assertEqual(encoder.calls, 0)
        self.assertEqual(session.calls, 0)
        self.assertEqual(result[0], existing)

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_augment_spans_batch_rejects_below_threshold(self) -> None:
        text = "我用 PayMe 過數"
        encoder = _FakeOnnxEncoder()
        session = _FakeOnnxSession([0.12])
        guard = name_guard_onnx.OnnxNameGuard(session, threshold=0.98)

        result = guard.augment_spans_batch([text], [[]], encoder, _FakeTokenizer())
        self.assertEqual(result[0], [])

    def test_verify_sha256_enforces_exact_match(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "guard.onnx"
            p.write_bytes(b"fake-onnx-bytes")
            good = hashlib.sha256(b"fake-onnx-bytes").hexdigest()
            self.assertEqual(name_guard_onnx.verify_name_guard_sha256(p, good), good)
            with self.assertRaises(ValueError):
                name_guard_onnx.verify_name_guard_sha256(p, "0" * 64)

    def test_env_config_validation(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(mask_config.resolve_name_guard_mode(), "auto")
            self.assertAlmostEqual(mask_config.resolve_name_guard_threshold(), 0.98)
            mask_config.validate_mask_env_config()

        with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "bogus"}, clear=True):
            with self.assertRaises(ValueError):
                mask_config.validate_mask_env_config()

        with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_THRESHOLD": "1.5"}, clear=True):
            with self.assertRaises(ValueError):
                mask_config.validate_mask_env_config()

        with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_THRESHOLD": "0.95"}, clear=True):
            self.assertAlmostEqual(mask_config.resolve_name_guard_threshold(), 0.95)

    def test_load_optional_name_guard_modes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            missing = Path(td) / "missing.onnx"
            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "false"}, clear=True):
                self.assertIsNone(mask_runtime._load_optional_name_guard(jevlike_serve, 1))

            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "auto"}, clear=True), mock.patch.object(
                jevlike_serve, "resolve_name_guard_onnx_path", return_value=(missing, False)
            ):
                self.assertIsNone(mask_runtime._load_optional_name_guard(jevlike_serve, 1))

            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "true"}, clear=True), mock.patch.object(
                jevlike_serve, "resolve_name_guard_onnx_path", return_value=(missing, False)
            ):
                with self.assertRaises(FileNotFoundError):
                    mask_runtime._load_optional_name_guard(jevlike_serve, 1)

            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "auto"}, clear=True), mock.patch.object(
                jevlike_serve, "resolve_name_guard_onnx_path", return_value=(missing, True)
            ):
                with self.assertRaises(FileNotFoundError):
                    mask_runtime._load_optional_name_guard(jevlike_serve, 1)

    def test_span_coalescing_and_whitespace_trimming(self) -> None:
        # Overlapping 2-char and 3-char proposals coalesce into a single span.
        text_zh = "找陳大文幫手"
        bounds_zh = name_guard_onnx._utf16_bounds(text_zh)
        merged_zh = name_guard_onnx._add_utf16_name_spans(text_zh, [], [(1, 3), (1, 4)], bounds_zh)
        self.assertEqual(merged_zh, [{"start": 1, "end": 4, "label": "name"}])

        # Partial existing name span merges cleanly with full accepted name without a leading-space split span.
        text_en = "Contact Jason Wong now"
        bounds_en = name_guard_onnx._utf16_bounds(text_en)
        existing_en = [{"start": 8, "end": 13, "label": "name"}]  # "Jason"
        merged_en = name_guard_onnx._add_utf16_name_spans(text_en, existing_en, [(8, 18)], bounds_en)
        self.assertEqual(merged_en, [{"start": 8, "end": 18, "label": "name"}])

        # Remainder bordering a non-name span trims leading whitespace.
        text_mix = "12345678 Wong"
        bounds_mix = name_guard_onnx._utf16_bounds(text_mix)
        existing_mix = [{"start": 0, "end": 8, "label": "phone"}]
        merged_mix = name_guard_onnx._add_utf16_name_spans(text_mix, existing_mix, [(0, 13)], bounds_mix)
        self.assertEqual(
            merged_mix,
            [
                {"start": 0, "end": 8, "label": "phone"},
                {"start": 9, "end": 13, "label": "name"},
            ],
        )

    def test_load_optional_name_guard_encoder_compatibility(self) -> None:
        class _IncompatibleOnnxEncoder:
            session = object()
            feature_mode = "last"
            feature_layers = 1

        with mock.patch.object(jevlike_serve, "_ENCODER", _IncompatibleOnnxEncoder()):
            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "auto"}, clear=True):
                self.assertIsNone(mask_runtime._load_optional_name_guard(jevlike_serve, 1))
            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_ENABLED": "true"}, clear=True):
                with self.assertRaises(RuntimeError):
                    mask_runtime._load_optional_name_guard(jevlike_serve, 1)


if __name__ == "__main__":
    unittest.main()
