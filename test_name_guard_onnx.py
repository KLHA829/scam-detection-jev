"""Unit tests for the V12.2 bilingual context-only ONNX name guard."""
from __future__ import annotations

import hashlib
import os
import re
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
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


# A forwarded news digest with 62 name-like substrings (金鐘, 路政署, 安排, 時間, 方面 ...).
_LONG_FORWARD = """【本地新聞】運輸署公布，由下星期一起，中環及金鐘一帶將實施臨時交通安排，以配合路政署進行道路改善工程。受影響嘅路段包括德輔道中、干諾道中、夏愨道及金鐘道。多條巴士路線將會改道，乘客請留意各巴士公司嘅公布。
署方發言人表示，工程預計為期三個月，期間會分階段封閉部分行車線。警方會視乎實際交通情況，適時調整交通措施。市民應盡量使用公共交通工具，並預留充足時間出門。
另外，天文台預測，受東北季候風影響，未來數日氣溫將會顯著下降，市區最低氣溫約十二度，新界再低兩三度。天文台提醒市民注意保暖，慎防感冒，並關心獨居長者同長期病患者嘅需要。民政事務總署已經開放多間臨時避寒中心，供有需要人士使用。
經濟方面，政府統計處公布，上月整體消費物價指數按年上升百分之二點一，較前一個月高零點二個百分點。當中食品價格升幅較為明顯，電力、燃氣及水費亦錄得上升。政府經濟顧問表示，外圍環境不明朗，通脹壓力仍然存在，但整體通脹應該大致溫和。
教育局亦宣布，新學年小一入學申請將於九月尾開始接受報名，家長可以親身到學校遞交申請表，或者透過電子平台提交。如有查詢，可以致電教育局熱線或者瀏覽教育局網頁。
體育方面，香港代表隊喺亞洲錦標賽中連勝三場，成功晉級四強。教練賽後表示，球員表現出色，但仍然有進步空間，希望下場比賽可以爭取更好成績。
以上消息由網友整理，請以官方公布為準。"""

_BOT_MASK_TIMEOUT_S = 30.0
_SIMULATED_PI4_SECONDS_PER_TOKEN = 0.012


class _CharTokenizer(jevlike_serve._FastTokenizerAdapter):
    def __init__(self) -> None:
        self.pad_token_id = 0
        self.padding_side = "right"

    def encode_ids(self, text: str) -> list[int]:
        return [1000 + (ord(ch) % 500) for ch in text]

    def token_to_id(self, token: str) -> int | None:
        return {"[PAD]": 0, "[CLS]": 101, "[SEP]": 102, "[MASK]": 103}.get(token)

    def has_tokens(self, text: str) -> bool:
        return bool(text)

    def encode_windows(self, text: str, limit: int, stride: int) -> list[SimpleNamespace]:
        size = limit - 2
        windows = []
        start = 0
        while True:
            chunk = text[start : start + size]
            offsets = [(0, 0), *((start + i, start + i + 1) for i in range(len(chunk))), (0, 0)]
            ids = [101, *self.encode_ids(chunk), 102]
            windows.append(SimpleNamespace(ids=ids, attention_mask=[1] * len(ids), offsets=offsets))
            if start + size >= len(text):
                return windows
            start += size - stride


class _TimedOnnxSession:
    def __init__(self, sec_per_token: float) -> None:
        self.sec_per_token = sec_per_token
        self.sequences = 0
        self.calls = 0
        self.seconds = 0.0

    def run(self, _output_names, feeds):
        batch, width = feeds["input_ids"].shape
        self.calls += 1
        self.sequences += batch
        self.seconds += batch * width * self.sec_per_token
        return [np.zeros((batch, width, 4 * 768), dtype=np.float32)]


class _AcceptNothingSession:
    def run(self, _output_names, feeds):
        return [np.zeros((feeds["slot_emb"].shape[0],), dtype=np.float32)]


def _mask_with_timed_encoder(text: str, name_guard, sec_per_token: float) -> _TimedOnnxSession:
    from pii_mask_head import TypedBioLinearHead

    head = TypedBioLinearHead(
        np.zeros((3, 4 * 768), dtype=np.float32),
        np.asarray([10.0, -10.0, -10.0], dtype=np.float32),
        ["O", "B-X", "I-X"],
        feature_mode="concat",
        feature_layers=4,
        hidden_dim=768,
    )
    session = _TimedOnnxSession(sec_per_token)
    with (
        mock.patch.multiple(
            jevlike_serve,
            _ENCODER=jevlike_serve._OnnxEncoderAdapter(session, feature_mode="concat", feature_layers=4),
            _TOKENIZER=_CharTokenizer(),
            _DEVICE="cpu",
            _MASK_HEAD=head,
            _MASK_CFG={"context_tokens": 128},
            _MASK_THRESHOLD=0.5,
            _NAME_GUARD=name_guard,
        ),
        mock.patch.object(time, "monotonic", side_effect=lambda: 1000.0 + session.seconds),
        mock.patch.object(time, "perf_counter", side_effect=lambda: 1000.0 + session.seconds),
    ):
        jevlike_serve.mask_payload([text])
    return session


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

        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertAlmostEqual(
                mask_config.resolve_name_guard_time_budget_s(),
                mask_config.DEFAULT_NAME_GUARD_TIME_BUDGET_S,
            )

        with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_TIME_BUDGET_S": "0"}, clear=True):
            self.assertIsNone(mask_config.resolve_name_guard_time_budget_s())
            mask_config.validate_mask_env_config()

        for bad in ("-1", "nan", "inf", "abc"):
            with mock.patch.dict(os.environ, {"JEVLIKE_NAME_GUARD_TIME_BUDGET_S": bad}, clear=True):
                with self.assertRaises(ValueError):
                    mask_config.validate_mask_env_config()

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_long_message_is_masked_before_the_bot_gives_up(self) -> None:
        without = _mask_with_timed_encoder(_LONG_FORWARD, None, _SIMULATED_PI4_SECONDS_PER_TOKEN)
        self.assertLess(without.seconds, _BOT_MASK_TIMEOUT_S, "the v5 head alone fits")

        guard = name_guard_onnx.OnnxNameGuard(_AcceptNothingSession())
        with_guard = _mask_with_timed_encoder(_LONG_FORWARD, guard, _SIMULATED_PI4_SECONDS_PER_TOKEN)
        self.assertLess(
            with_guard.seconds,
            _BOT_MASK_TIMEOUT_S,
            f"the name guard ran {with_guard.sequences - without.sequences} extra encoder sequences for one "
            f"{len(_LONG_FORWARD)}-character message",
        )
        self.assertLessEqual(with_guard.seconds, mask_config.DEFAULT_MASK_SOFT_BUDGET_S)

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_fast_cpu_scores_every_unique_candidate(self) -> None:
        without = _mask_with_timed_encoder(_LONG_FORWARD, None, 0.0001)
        guard = name_guard_onnx.OnnxNameGuard(_AcceptNothingSession())
        with_guard = _mask_with_timed_encoder(_LONG_FORWARD, guard, 0.0001)
        # All unique candidate contexts run on a fast CPU.
        tokenizer = _CharTokenizer()
        unique, _raw = name_guard_onnx._build_unique_entries(
            [_LONG_FORWARD], [[]], [name_guard_onnx._utf16_bounds(_LONG_FORWARD)], tokenizer
        )
        self.assertEqual(with_guard.sequences - without.sequences, len(unique))

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_duplicate_contexts_run_encoder_once_and_score_all_owners(self) -> None:
        text = "搵返 Jason"
        seen_rows: list[int] = []

        class _CountingOnnxEncoder(_FakeOnnxEncoder):
            def __call__(self, input_ids, attention_mask):
                seen_rows.append(int(input_ids.shape[0]))
                return super().__call__(input_ids, attention_mask)

        encoder = _CountingOnnxEncoder()
        session = _FakeOnnxSession([0.995])
        guard = name_guard_onnx.OnnxNameGuard(session, threshold=0.98)
        result = guard.augment_spans_batch([text, text], [[], []], encoder, _FakeTokenizer())
        self.assertEqual(seen_rows, [1])
        self.assertEqual(len(result[0]), 1)
        self.assertEqual(len(result[1]), 1)
        self.assertEqual(result[0], result[1])

    @unittest.skipUnless(np is not None, "numpy not installed")
    def test_lock_is_released_between_name_guard_chunks(self) -> None:
        # Build 18 comma-separated English names so chunking (size 16) runs 2 encoder calls.
        letters = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India",
                   "Juliet", "Kilo", "Lima", "Mike", "November", "Oscar", "Papa", "Quebec", "Romeo"]
        text = ", ".join(letters)
        lock = threading.Lock()
        events: list[str] = []

        class _LockObservingLock:
            def __enter__(self):
                lock.acquire()
                events.append("enter")
                return self

            def __exit__(self, *_exc):
                events.append("exit")
                lock.release()

        encoder = _FakeOnnxEncoder()
        session = _FakeOnnxSession([0.0] * 18)
        guard = name_guard_onnx.OnnxNameGuard(session, threshold=0.98)
        guard.augment_spans_batch([text], [[]], encoder, _FakeTokenizer(), lock=_LockObservingLock())
        self.assertEqual(encoder.calls, 2)
        self.assertEqual(events, ["enter", "exit", "enter", "exit"])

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

    def test_documented_compose_install_loads_the_name_guard(self) -> None:
        readme = (mask_config.ROOT / "README.md").read_text(encoding="utf-8")
        dockerfile = (mask_config.ROOT / "Dockerfile.mask").read_text(encoding="utf-8")
        workdir = re.search(r"^WORKDIR (\S+)", dockerfile, re.MULTILINE).group(1)
        image_env = dict(re.findall(r"\b(JEVLIKE_[A-Z_]+)=(\S+)", dockerfile))
        seeded = re.findall(r"cat > (/models/[^'\s]+)", readme)
        self.assertIn(image_env["JEVLIKE_MASK_CKPT"], seeded)

        with tempfile.TemporaryDirectory() as td:
            for name in seeded:
                target = Path(td + name)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"seeded")
            env = {key: td + value if value.startswith("/") else value for key, value in image_env.items()}
            image_default = Path(td + workdir) / "models" / name_guard_onnx.NAME_GUARD_ASSET
            loaded = object()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(name_guard_onnx, "DEFAULT_NAME_GUARD_ONNX", image_default),
                mock.patch.object(name_guard_onnx, "load_name_guard_onnx", return_value=loaded) as load_mock,
                mock.patch.object(jevlike_serve, "_module_available", return_value=True),
                mock.patch.object(jevlike_serve, "_ENCODER", None),
            ):
                guard = mask_runtime._load_optional_name_guard(jevlike_serve, 1)
        self.assertIs(guard, loaded, "the Compose worker starts without the V12.2 name guard")
        self.assertTrue(load_mock.call_args.kwargs["verify_sha256"])

    def test_sibling_name_guard_discovery_respects_auto_fallback_and_explicit_override(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ckpt = root / "vol" / "jevlike_hf_pii_mask.pt"
            ckpt.parent.mkdir(parents=True, exist_ok=True)
            ckpt.write_bytes(b"ckpt")
            missing_default = root / "app" / "models" / name_guard_onnx.NAME_GUARD_ASSET

            # Volume with only .pt still starts cleanly with None in auto mode.
            with (
                mock.patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(ckpt), "JEVLIKE_NAME_GUARD_ENABLED": "auto"}, clear=True),
                mock.patch.object(name_guard_onnx, "DEFAULT_NAME_GUARD_ONNX", missing_default),
                mock.patch.object(jevlike_serve, "_ENCODER", None),
            ):
                self.assertIsNone(mask_runtime._load_optional_name_guard(jevlike_serve, 1))

            # Explicit path overrides sibling discovery.
            sibling = ckpt.parent / name_guard_onnx.NAME_GUARD_ASSET
            sibling.write_bytes(b"sibling")
            explicit = root / "custom.onnx"
            explicit.write_bytes(b"custom")
            with mock.patch.dict(
                os.environ,
                {"JEVLIKE_MASK_CKPT": str(ckpt), "JEVLIKE_NAME_GUARD_ONNX": str(explicit)},
                clear=True,
            ):
                self.assertEqual(mask_config.resolve_name_guard_onnx_path(), (explicit, True))


if __name__ == "__main__":
    unittest.main()
