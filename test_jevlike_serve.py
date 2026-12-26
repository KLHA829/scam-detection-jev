#!/usr/bin/env python3
"""Mapping helpers for jevlike_serve.py (no torch / no encoder download)."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import jevlike_serve as serve
from test_url_parity_invariants import UrlParityInvariantsTests  # noqa: F401


def tiny_mask_runtime(torch):
    class Tokenizer:
        option_calls = 0
        pad_token_id = 0

        def __call__(
            self,
            text,
            max_length=512,
            stride=0,
            return_overflowing_tokens=False,
            add_special_tokens=True,
            **kwargs,
        ):
            """One token per character, windowed like a Hugging Face fast tokenizer."""
            is_options = isinstance(text, list)
            self.option_calls += int(is_options)
            if is_options:
                rows = [[(ord(ch) % 97 + 1, [i, i + 1]) for i, ch in enumerate(row)] for row in text]
            else:
                chars = [(ord(ch) % 97 + 1, [i, i + 1]) for i, ch in enumerate(text) if not ch.isspace()]
                size = max_length - 2
                step = size - stride if return_overflowing_tokens else len(chars) + 1
                rows = [chars[start : start + size] for start in range(0, max(1, len(chars) - stride), step)]
            if add_special_tokens:
                rows = [[(3, [0, 0]), *row[: max_length - 2], (3, [0, 0])] for row in rows]
            width = max(map(len, rows))
            rows = [row + [(0, [0, 0])] * (width - len(row)) for row in rows]
            tokens = torch.tensor([[token for token, _ in row] for row in rows])
            result = {"input_ids": tokens, "attention_mask": (tokens != 0).long()}
            if not is_options:
                result["offset_mapping"] = torch.tensor([[span for _, span in row] for row in rows])
                result["overflow_to_sample_mapping"] = torch.zeros(len(rows), dtype=torch.long)
            return result

    class Encoder:
        calls = 0
        option_calls = 0

        def __init__(self):
            self.shapes = []
            self.seen_inputs = []

        def __call__(self, input_ids, attention_mask):
            self.calls += 1
            self.option_calls += int(input_ids.shape[0] == 2)
            self.shapes.append(tuple(input_ids.shape))
            self.seen_inputs.append((input_ids.detach().clone(), attention_mask.detach().clone()))
            hidden = torch.sin(input_ids.float().unsqueeze(-1) + torch.arange(64))
            return SimpleNamespace(last_hidden_state=hidden)

    class Head:
        rank = 64
        context_norm = staticmethod(lambda value: value)
        option_norm = staticmethod(lambda value: value)
        query = staticmethod(lambda value: value)
        key = staticmethod(lambda value: value)

    return {
        "_ENCODER": Encoder(),
        "_TOKENIZER": Tokenizer(),
        "_DEVICE": torch.device("cpu"),
        "_MASK_HEAD": Head(),
        "_MASK_CFG": {"context_tokens": 96},
        "_MASK_THRESHOLD": 0.5,
        "_MASK_OPTION_CACHE": None,
    }


class MaskOptionCacheTests(unittest.TestCase):
    def test_cached_and_uncached_rows_are_bit_identical(self):
        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        import pii_mask_head

        runtime = tiny_mask_runtime(torch)
        rows = ["電話91234567", "普通訊息", "😀 驗證碼123456", "", "abc@example.com"] * 2
        logits = []
        original = pii_mask_head.mask_option_logits

        def record(*args):
            result = original(*args)
            logits.append(result.clone())
            return result

        with patch.multiple(serve, **runtime), patch.object(
            pii_mask_head, "mask_option_logits", side_effect=record
        ):
            uncached_batch = serve.mask_payload(rows)
            chunks_per_batch = len(logits)
            self.assertEqual(runtime["_ENCODER"].calls, 1 + chunks_per_batch)
            self.assertEqual(runtime["_ENCODER"].option_calls, 1)
            self.assertEqual(runtime["_TOKENIZER"].option_calls, 1)
            self.assertTrue(any(row["spans"] for row in uncached_batch["messages"]))
            cached_batch = serve.mask_payload(rows)
            self.assertEqual(runtime["_ENCODER"].calls, 1 + 2 * chunks_per_batch)
            self.assertEqual(runtime["_ENCODER"].option_calls, 1)
            self.assertEqual(runtime["_TOKENIZER"].option_calls, 1)
            self.assertEqual(cached_batch, uncached_batch)
            self.assertEqual(len(logits), 2 * chunks_per_batch)
            for before, after in zip(logits[:chunks_per_batch], logits[chunks_per_batch:], strict=True):
                self.assertTrue(torch.equal(before, after))
            uncached = []
            for row in rows:
                serve._MASK_OPTION_CACHE = None
                uncached.append({"spans": serve.model_mask_spans(row)})
            self.assertEqual(cached_batch["messages"], uncached)
            self.assertEqual(serve.mask_payload([])["messages"], [])
            serve._ENCODER = tiny_mask_runtime(torch)["_ENCODER"]
            serve.model_mask_spans("new model")
            self.assertEqual(serve._ENCODER.option_calls, 1)
            serve.model_mask_spans("next request")
            self.assertEqual(serve._ENCODER.option_calls, 1)
            serve._MASK_CFG = {"mask_option": "custom mask"}
            serve.model_mask_spans("custom options")
            self.assertEqual(serve._ENCODER.option_calls, 2)
            with patch.object(serve, "_MASK_HEAD", None):
                with self.assertRaises(RuntimeError):
                    serve.mask_payload(["private"])


class LongMessageMaskTests(unittest.TestCase):
    def setUp(self):
        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        self.runtime = tiny_mask_runtime(torch)

    def test_message_longer_than_context_is_masked_to_the_end(self):
        phone = "電話91234567"
        filler = "你" * 200
        with patch.multiple(serve, **self.runtime):
            expected = serve.model_mask_spans(phone)
            spans = serve.model_mask_spans(phone + filler + phone)
        self.assertTrue(expected)
        offset = len(phone) + len(filler)
        shifted = [{**span, "start": span["start"] + offset, "end": span["end"] + offset} for span in expected]
        self.assertEqual(spans, expected + shifted)
        self.assertEqual(self.runtime["_ENCODER"].calls, 3)

    def test_trailing_characters_without_tokens_are_not_truncation(self):
        tokenizer = self.runtime["_TOKENIZER"]
        self.assertFalse(serve.mask_coverage_truncated("甲 \n", [(0, 1)], tokenizer))
        self.assertTrue(serve.mask_coverage_truncated("甲 9", [(0, 1)], tokenizer))
        with patch.multiple(serve, **self.runtime):
            self.assertEqual(serve.model_mask_spans("電話91234567  "), serve.model_mask_spans("電話91234567"))

    def test_tokenizer_that_drops_the_tail_still_fails_closed(self):
        tokenizer = self.runtime["_TOKENIZER"]

        class Truncating(type(tokenizer)):
            def __call__(self, text, max_length=512, **kwargs):
                kwargs.pop("return_overflowing_tokens", None)
                return super().__call__(text, max_length, **kwargs)

        with patch.multiple(serve, **self.runtime), patch.object(
            serve, "_TOKENIZER", Truncating()
        ):
            with self.assertRaises(serve.MaskTruncated):
                serve.model_mask_spans("x" * 100)


class BatchedMaskTests(unittest.TestCase):
    def setUp(self):
        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        self.torch = torch
        self.runtime = tiny_mask_runtime(torch)

    def test_explicit_fields_fill_head_misses_across_windows_in_utf16(self):
        text = "📦" + "甲" * 89 + "我叫曾樂晴，生日係1952年9月8日，住址：九龍青苗街36號2樓B室。"
        self.runtime["_MASK_THRESHOLD"] = 1.0  # Simulate a head missing every field.
        with patch.multiple(serve, **self.runtime):
            rows = serve.mask_payload(["", text, "訂單編號 19520908"])["messages"]
        self.assertEqual(rows[0]["spans"], [])
        self.assertEqual(rows[2]["spans"], [])
        data = text.encode("utf-16-le")
        self.assertEqual(
            [data[2 * span["start"] : 2 * span["end"]].decode("utf-16-le") for span in rows[1]["spans"]],
            ["曾樂晴", "1952年9月8日", "九龍青苗街36號2樓B室"],
        )

    def test_mixed_lengths_empty_emoji_and_surrogates_keep_message_order(self):
        rows = [
            "電話91234567",
            "",
            "😀 驗證碼123456",
            "ab",
            "\ud800郵件abc@example.com",
            "你" * 110 + "電話91234567",
        ]
        with patch.multiple(serve, **self.runtime):
            batched = serve.mask_payload(rows)["messages"]
            individual = [{"spans": serve.model_mask_spans(row)} for row in rows]
            surrogate_free = serve.model_mask_spans("\ufffd郵件abc@example.com")
        self.assertEqual(batched, individual)
        self.assertEqual(batched[1]["spans"], [])
        self.assertEqual(batched[4]["spans"], surrogate_free)
        self.assertTrue(any(row["spans"] for row in batched))

    def test_total_windows_are_chunked_across_messages(self):
        rows = ["你" * 500, "電話91234567", "你" * 500]
        with patch.multiple(serve, **self.runtime):
            batched = serve.mask_payload(rows)["messages"]
            batch_calls = self.runtime["_ENCODER"].calls
            shapes = list(self.runtime["_ENCODER"].shapes)
            individual = [{"spans": serve.model_mask_spans(row)} for row in rows]
        self.assertEqual(batched, individual)
        self.assertEqual(batch_calls, 3)
        context_shapes = shapes[1:]
        self.assertEqual(sum(shape[0] for shape in context_shapes), 21)
        self.assertTrue(all(1 <= shape[0] <= serve._MASK_WINDOW_BATCH for shape in context_shapes))

    def test_mixed_length_batch_bounds_padding_work_and_prevents_padding_leakage(self):
        torch = self.torch
        tokenizer = self.runtime["_TOKENIZER"]
        tokenizer.pad_token_id = 200

        class AttentionAwareEncoder:
            def __init__(self):
                self.calls = 0
                self.shapes = []
                self.seen_inputs = []

            def __call__(self, input_ids, attention_mask):
                self.calls += 1
                self.shapes.append(tuple(input_ids.shape))
                self.seen_inputs.append((input_ids.detach().clone(), attention_mask.detach().clone()))
                base = torch.sin(input_ids.float().unsqueeze(-1) + torch.arange(64))
                # Any non-zero attention on padding tokens would shift row_mean and perturb real tokens.
                mask = attention_mask.unsqueeze(-1).float()
                row_mean = (base * mask).sum(dim=1, keepdim=True) / mask.sum(dim=1, keepdim=True).clamp_min(1.0)
                return SimpleNamespace(last_hidden_state=base + 0.1 * row_mean)

        encoder = AttentionAwareEncoder()
        self.runtime["_ENCODER"] = encoder

        rows = ["電話91234567"] * 9 + ["你" * 94]
        with patch.multiple(serve, **self.runtime):
            batched = serve.mask_payload(rows)["messages"]
            context_shapes = list(encoder.shapes[1:])
            context_inputs = list(encoder.seen_inputs[1:])
            individual = [{"spans": serve.model_mask_spans(row)} for row in rows]

        self.assertEqual(batched, individual)
        self.assertEqual(context_shapes, [(9, 12), (1, 96)])
        total_positions = sum(r * c for r, c in context_shapes)
        self.assertLess(total_positions, 250)
        for batch_ids, batch_mask in context_inputs:
            self.assertTrue(torch.all(batch_ids[batch_mask == 0] == tokenizer.pad_token_id))
            self.assertTrue(torch.all(batch_mask[batch_ids != tokenizer.pad_token_id] == 1))

    def test_attention_mask_zeros_all_padded_positions_in_mixed_width_chunks(self):
        torch = self.torch
        rows = ["ab", "電話91234567", "abc@example.com"]
        with patch.multiple(serve, **self.runtime):
            batched = serve.mask_payload(rows)["messages"]
            context_inputs = list(self.runtime["_ENCODER"].seen_inputs[1:])
            individual = [{"spans": serve.model_mask_spans(row)} for row in rows]
        self.assertEqual(batched, individual)
        for batch_ids, batch_mask in context_inputs:
            self.assertTrue(torch.all(batch_ids[batch_mask == 0] == 0))
            self.assertTrue(torch.all(batch_mask[batch_ids != 0] == 1))

    def test_message_too_long_fails_before_any_encoder_call(self):
        with patch.multiple(serve, **self.runtime), patch.object(serve, "_MAX_MASK_WINDOWS", 1):
            with self.assertRaisesRegex(ValueError, "message too long"):
                serve.mask_payload(["ok", "你" * 100])
        self.assertEqual(self.runtime["_ENCODER"].calls, 0)

    def test_truncated_batch_fails_before_any_encoder_call(self):
        tokenizer = self.runtime["_TOKENIZER"]

        class Truncating(type(tokenizer)):
            def __call__(self, text, max_length=512, **kwargs):
                kwargs.pop("return_overflowing_tokens", None)
                return super().__call__(text, max_length, **kwargs)

        with patch.multiple(serve, **self.runtime), patch.object(
            serve, "_TOKENIZER", Truncating()
        ):
            with self.assertRaises(serve.MaskTruncated):
                serve.mask_payload(["ok", "x" * 100])
        self.assertEqual(self.runtime["_ENCODER"].calls, 0)

    def test_empty_batch_runs_no_encoder_and_still_requires_the_head(self):
        with patch.multiple(serve, **self.runtime):
            self.assertEqual(serve.mask_payload([])["messages"], [])
            self.assertEqual(self.runtime["_ENCODER"].calls, 0)
            self.assertEqual(self.runtime["_TOKENIZER"].option_calls, 0)
            with patch.object(serve, "_MASK_HEAD", None):
                with self.assertRaises(RuntimeError):
                    serve.mask_payload([])
        self.assertEqual(self.runtime["_ENCODER"].calls, 0)


class ResolveMaskCheckpointTests(unittest.TestCase):
    def setUp(self):
        self._saved_env = {
            "JEVLIKE_MASK_CKPT": os.environ.pop("JEVLIKE_MASK_CKPT", None),
        }

    def tearDown(self):
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_explicit_env_uses_path(self):
        with tempfile.NamedTemporaryFile(delete=False) as handle:
            path = Path(handle.name)
        try:
            os.environ["JEVLIKE_MASK_CKPT"] = str(path)
            self.assertEqual(serve.resolve_mask_checkpoint(), path)
        finally:
            path.unlink(missing_ok=True)

    def test_explicit_env_missing_fails(self):
        os.environ["JEVLIKE_MASK_CKPT"] = "/tmp/jevlike-mask-missing-test.pt"
        with self.assertRaises(FileNotFoundError) as ctx:
            serve.resolve_mask_checkpoint()
        self.assertIn("JEVLIKE_MASK_CKPT not found", str(ctx.exception))

    def test_default_missing_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "jevlike_hf_pii_mask.pt"
            with patch.object(serve, "DEFAULT_MASK_CKPT", missing):
                with self.assertRaises(FileNotFoundError) as ctx:
                    serve.resolve_mask_checkpoint()
                msg = str(ctx.exception)
                self.assertIn("PII mask checkpoint not found", msg)
                self.assertIn(str(missing), msg)

    def test_default_loads_when_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            mask_ckpt = Path(tmp) / "jevlike_hf_pii_mask.pt"
            mask_ckpt.write_bytes(b"stub")
            with patch.object(serve, "DEFAULT_MASK_CKPT", mask_ckpt):
                self.assertEqual(serve.resolve_mask_checkpoint(), mask_ckpt)


class EnvDefaultTests(unittest.TestCase):
    def test_blank_bind_settings_stay_on_loopback(self):
        with patch.dict(
            os.environ,
            {"JEVLIKE_PORT": "", "JEVLIKE_HOST": "  ", "JEVLIKE_MAX_BODY": ""},
        ):
            self.assertEqual(serve.env_int("JEVLIKE_PORT", 8766), 8766)
            self.assertEqual(serve.env_str("JEVLIKE_HOST", "127.0.0.1"), "127.0.0.1")
            self.assertEqual(serve.env_int("JEVLIKE_MAX_BODY", 65536), 65536)
        with patch.dict(os.environ, {"JEVLIKE_PORT": "9001"}):
            self.assertEqual(serve.env_int("JEVLIKE_PORT", 8766), 9001)
        self.assertEqual(serve.env_int("JEVLIKE_PORT_UNSET_FOR_TEST", 8766), 8766)


class UnloadedEnvFileTests(unittest.TestCase):
    def test_lists_jevlike_keys_set_in_env_file_but_not_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                "# JEVLIKE_COMMENTED=1\n"
                "JEVLIKE_MASK_CKPT=./models/x.pt\n"
                "export JEVLIKE_DEVICE=cuda\n"
                "JEVLIKE_EMPTY=\n"
                "JEVLIKE_PORT=9001\n"
                "LLM_REVIEW_API_KEY=secret\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"JEVLIKE_PORT": "9001"}):
                os.environ.pop("JEVLIKE_MASK_CKPT", None)
                os.environ.pop("JEVLIKE_DEVICE", None)
                self.assertEqual(
                    serve.unloaded_env_file_keys(env_file),
                    ["JEVLIKE_MASK_CKPT", "JEVLIKE_DEVICE"],
                )

    def test_missing_env_file_needs_no_hint(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(serve.unloaded_env_file_keys(Path(tmp) / ".env"), [])


class PiiMaskLabelTests(unittest.TestCase):
    def test_order_reference_digits_are_not_training_otps(self):
        text = "訂單編號 20261127，三月十二日送到"
        self.assertEqual(serve.find_mask_spans(text), [])
        self.assertIn("20261127", _covered("電話 20261127", serve.find_mask_spans("電話 20261127")))
        self.assertIn("123456", _covered("驗證碼編號 123456 請收好", serve.find_mask_spans("驗證碼編號 123456 請收好")))

    def test_lure_words_are_cleared_from_model_flags(self):
        from pii_mask_head import clear_lure_chars, spans_from_flags

        text = "驗證碼 123456 請小心"
        flags = [True] * len(text)
        clear_lure_chars(text, flags)
        covered = _covered(text, spans_from_flags(text, flags))
        self.assertIn("123456", covered)
        self.assertNotIn("驗證碼", covered)
        self.assertNotIn("小心", covered)

    def test_single_character_model_flags_are_ignored(self):
        from pii_mask_head import spans_from_flags

        self.assertEqual(spans_from_flags("屋企人話唔使急", [True] + [False] * 7), [])
        text = "叫我阿明"
        flags = [False] * len(text)
        flags[2] = flags[3] = True
        self.assertEqual(spans_from_flags(text, flags), [{"start": 2, "end": 4, "label": "model"}])

    def test_service_and_english_otp_lure_words_are_cleared(self):
        from pii_mask_head import clear_lure_chars, spans_from_flags

        text = "FPS ABC123，Your OTP code is 123456，whatsapp 我"
        flags = [True] * len(text)
        clear_lure_chars(text, flags)
        covered = _covered(text, spans_from_flags(text, flags))
        self.assertNotIn("FPS", covered)
        self.assertNotIn("OTP", covered)
        self.assertNotIn("code", covered)
        self.assertNotIn("whatsapp", covered)
        self.assertIn("ABC123", covered)
        self.assertIn("123456", covered)

def _covered(text, spans):
    return "".join(text[span["start"] : span["end"]] for span in spans)


class ExplicitFieldTests(unittest.TestCase):
    def test_only_the_field_value_is_covered(self):
        for cue, value, tail in (
            ("我生日係", "1956年4月18日", "，訂單 20261127"),
            ("生日係：", "１９５４年０１月２３日", "，訂單 19750101"),
            ("出生日期：", "１９６１／０９／２５", "。"),
            ("出世年份 ", "一九五七", ""),
            ("我係", "1960年", "出世嘅"),
            ("我", "1965年", "出世㗎。"),
            ("我在", "1952年", "出生於香港。"),
            ("我", "1954年", "生。"),
            ("我", "一九五五年十月廿三日", "出生"),
            ("生日係", "八月初六", "。"),
            ("生日：", "3月5號", ""),
            ("生于", "1958年12月", ""),
            ("我生於", "一九六七年十月", "。"),
            ("生日係", "一九六二年十二月廿五", "。"),
            ("DOB: ", "28/02/1963", " (HK)"),
            ("Ｄ．Ｏ．Ｂ．：", "０２－０８－１９７０", "。"),
            ("Date of birth: ", "19760513", ""),
            ("Birth date = ", "15.02.1963", "，付款 HK$2000"),
            ("year of birth = ", "1949", "."),
            ("Born on ", "14 March 1959", "."),
            ("I was born on ", "18th March 1965", "."),
            ("My birthday is ", "May 7, 1962", "."),
            ("出生年月 ", "1959-11", ""),
            ("DOB ", "10/11/70", ""),
            ("訂單編號 20261127 出生日期：", "1953.02.17", "，金額 2026 元"),
            ("我叫", "梁嘉雯", "，電話"),
            ("我係 ", "歐陽嘉倫", "。"),
            ("我的名字是", "张晓丽", "。"),
            ("姓名：\n", "趙明", "，驗證碼"),
            ("名字：", "陳美彩", "。"),
            ("我個名叫", "阿健", "！"),
            ("中文名叫", "陳紫晴", "我出世嗰年"),
            ("我叫做", "陳明", "呀，唔該"),
            ("我叫", "徐嘉明", "㗎，唔該"),
            ("本人名叫", "林麗珊", "生日係星期三"),
            ("收件人: ", "周樂思", "（本人）"),
            ("My name is ", "Alice Wong", "."),
            ("英文姓名：", "CHAN MEI YAN", "。"),
            ("我地址係", "彌敦道 1 號", "，收費 $200"),
            ("地址是：", "九龍花園街88號五樓", "，訂單編號 19460728"),
            ("住址：", "香港中環皇后大道中68號海月大廈12樓A室", "。"),
            ("我住喺", "新界沙田安樂邨和樂樓1208室", "，小心"),
            ("收货地址: ", "九龙青禾街６２号３座８楼Ｂ室", "；订单"),
            ("住在", "星光花園第2座 13/F C室", "。"),
            ("家住", "新界青山道三十八號四樓乙室", "。"),
            ("屋企喺", "香港明華街32號地下", "。"),
            ("退休後，住", "九龍旭日街38號三樓", "。"),
            ("地址 ", "大埔雅和路12-16號12/F, C室", "，驗證碼"),
            ("Address: ", "Flat B, 6/F, 12 Lantern Street", ", Kowloon"),
            ("我住喺", "73 Queen's Road East", "。"),
            ("出生日期：", "1952-09-08", "，18歲。"),
            ("生日：", "1952年9月8日", "，18歲。"),
            ("出世年份：", "1952", "，18歲。"),
            ("我叫", "韩梅梅", "。"),
            ("姓名：", "蒋欣", "。"),
            ("我叫", "歐明", "。"),
            ("My name is ", "Alice", "."),
            ("Name: ", "Alice", ""),
            ("Name: ", "Alice Wong", " (HK)"),
            ("Name: ", "Alice", "，你好"),
            ("地址：", "九龍青苗街36號，海月大廈12樓A室", "。"),
            ("My birthday is ", "May 7，1962", "."),
            ("Address: ", "Flat B，6/F，12 Lantern Street", ", Kowloon"),
        ):
            text = cue + value + tail
            with self.subTest(text=text):
                spans = serve._finalize_mask_spans(text, [])
                self.assertEqual([(s["start"], s["end"]) for s in spans], [(len(cue), len(cue + value))])

    def test_unrelated_numbers_organisations_and_roles_do_not_add_spans(self):
        for text in (
            "訂單編號 19520908，參考編號 55001234，預約 2027-03-08",
            "上年 2025 年，今次 3月5號，總數 HK$1956，優惠 20%，2026年生效",
            "交易發生於2026年4月3日，账单产生于2026年，截止日期2026年5月15號",
            "2024年出生率，2025年出生人數，公司誕生於1956年",
            "訂單 19530607 出生地為香港。訂單編號 19760213 出生：195元",
            "訂單編號 20260101 出生 (填寫時請核對)",
            "生日蛋糕 $1980，生日優惠 2026年4月18日截止",
            "生日：2000蚊，生日：1980.50 元，生日：19800123456",
            "生日：2000 HKD；生日：1999,000；生日：19999999",
            "生日：1980美元，生日：2000 港幣，生日：1954人民币，生日：1999%",
            "Date: 28/02/1963. Invoice 19760513. Reborn 1952. This charity was born in 1984.",
            "我係張經理，我係陳先生，我係阿媽，我叫的士，我叫屋企人",
            "我係區議員，我係區議會，我係李師傅，聯絡人：周女士",
            "我係區長，我係陳記，我係阿公，我係阿嬸",
            "我係香港政府，我係黃氏公司，我係中銀香港，我是银行职员",
            "收件人：周大福集團，姓名：請填寫，英文姓名：Hong Kong Bank",
            "公司全名：陳家記，機構英文名：Golden Star，Name: Golden Holdings",
            "Name: Apex Trading Co., Ltd.\nName: HK Postal Department\nName: ABC Corporation",
            "Company Name: Golden Star\nAddress: See the website, reference 20260515",
            "公司地址：九龍展覽中心，地址：請見網站，電郵地址：請用表格",
            "我住喺香港，地址：訂單編號 19520908，會喺 5月8號送到",
            "記住喺九龍勝利道18號集合",
            "https://www.hsbc.com.hk/ 驗證碼 FPS WhatsApp 轉數快",
        ):
            with self.subTest(text=text):
                self.assertEqual(serve._finalize_mask_spans(text, []), [])


class HighPrecisionVerifierTests(unittest.TestCase):
    def _covered_labels(self, text):
        return [
            (text[span["start"] : span["end"]], span["label"])
            for span in serve.find_high_precision_spans(text)
        ]

    def _snap(self, text, part, label="model"):
        start = text.index(part)
        spans = serve.snap_atomic_span_boundaries(
            text, [{"start": start, "end": start + len(part), "label": label}]
        )
        return [(text[span["start"] : span["end"]], span["label"]) for span in spans]

    def test_hkid_check_digit_validation(self):
        for raw in (
            "A123456(3)",
            "A1234563",
            "A123456 (3)",
            "AB123456(9)",
            "ab123456(9)",
            "AB000005(A)",
        ):
            with self.subTest(raw=raw):
                self.assertTrue(serve.is_valid_hkid(raw))
        for raw in (
            "A123456(7)",
            "AB123456(A)",
            "SF7788990011",
            "A12345(3)",
            "123456(3)",
            "",
        ):
            with self.subTest(raw=raw):
                self.assertFalse(serve.is_valid_hkid(raw))

    def test_luhn_card_validation(self):
        for raw in (
            "4111 1111 1111 1111",
            "4111-1111-1111-1111",
            "5555 5555 5555 4444",
            "3782 822463 10005",
            "6011 1111 1111 1117",
        ):
            with self.subTest(raw=raw):
                self.assertTrue(serve.is_valid_luhn_card(raw))
        for raw in (
            "4111 1111 1111 1112",
            "8839201947",
            "1234567890123",
            "+852 6123 4567",
            "0000 0000 0000 0000",
            "1111 1111 1111 1111",
            "SF7788990011",
        ):
            with self.subTest(raw=raw):
                self.assertFalse(serve.is_valid_luhn_card(raw))

    def test_high_precision_ids_cards_and_emails(self):
        cases = (
            ("身份證 A123456(3)", "A123456(3)", "id"),
            ("身份證 AB000005(A)", "AB000005(A)", "id"),
            ("信用卡 4111 1111 1111 1111", "4111 1111 1111 1111", "card"),
            ("信用卡 5555-5555-5555-4444", "5555-5555-5555-4444", "card"),
            ("電郵 kelvin_cheung@example.com 請回覆", "kelvin_cheung@example.com", "email"),
            (
                "聯絡 kelvin_cheung (at) example (dot) hk 多謝",
                "kelvin_cheung (at) example (dot) hk",
                "email",
            ),
            ("聯絡 user [at] example [dot] com", "user [at] example [dot] com", "email"),
        )
        for text, value, label in cases:
            with self.subTest(text=text):
                self.assertIn((value, label), self._covered_labels(text))

        self.assertEqual(self._covered_labels("訂單編號 4111111111111111"), [])
        self.assertEqual(self._covered_labels("meet (at) park (dot) good"), [])
        self.assertEqual(self._covered_labels("信用卡 4111 1111 1111 1112"), [])

    def test_high_precision_phones_and_accounts(self):
        cases = (
            ("電話 +852 6123 4567", "+852 6123 4567", "phone"),
            ("手機 +86 138 0013 8000", "+86 138 0013 8000", "phone"),
            ("call +44 20 7946 0958", "+44 20 7946 0958", "phone"),
            ("我個手機 9 7 5 7 9 4 9 6", "9 7 5 7 9 4 9 6", "phone"),
            ("FPS 轉數快 1029384756", "1029384756", "account"),
            ("中銀戶口 012-883-9201947", "012-883-9201947", "account"),
            ("銀行戶口：012-883-9201947", "012-883-9201947", "account"),
        )
        for text, value, label in cases:
            with self.subTest(text=text):
                self.assertIn((value, label), self._covered_labels(text))

        self.assertEqual(self._covered_labels("普通訊息 9 7 5 7 9 4 9 6"), [])
        self.assertEqual(self._covered_labels("地址 012-883-9201947"), [])

    def test_cued_account_spans_cover_full_spaced_and_hyphenated_tokens(self):
        for text, value, label in (
            ("銀行戶口 1234 5678 9012 3456", "1234 5678 9012 3456", "account"),
            ("中銀戶口 012-883-9201947 001", "012-883-9201947 001", "account"),
        ):
            with self.subTest(text=text):
                spans = serve.find_high_precision_spans(text)
                self.assertEqual(_covered(text, spans), value)
                self.assertEqual([span["label"] for span in spans], [label])

        for text in (
            "銀行戶口 1234 5678 9012 3456 7890 1234",
            "銀行戶口 12345678 901234567890123",
            "戶口 1234567890123456789",
        ):
            with self.subTest(text=text):
                self.assertEqual(serve.find_high_precision_spans(text), [])

    def test_complete_luhn_card_unions_over_partial_overlap(self):
        for text, value, label in (
            ("卡號 4111 1111 1111 1111", "4111 1111 1111 1111", "account"),
            ("卡號 4111-1111 1111 1111", "4111-1111 1111 1111", "account"),
            ("電話 4111 1111 1111 1111", "4111 1111 1111 1111", "card"),
            ("聯絡 4111-1111 1111 1111", "4111-1111 1111 1111", "card"),
        ):
            with self.subTest(text=text):
                spans = serve.find_high_precision_spans(text)
                self.assertEqual(_covered(text, spans), value)
                self.assertEqual([span["label"] for span in spans], [label])

    def test_finalize_keeps_lure_words_inside_explicit_field_spans(self):
        text = "地址：新聞街18號"
        spans = serve._finalize_mask_spans(text, [])
        self.assertEqual(
            [(text[span["start"] : span["end"]], span["label"]) for span in spans],
            [("新聞街18號", "address")],
        )

    def test_cued_phone_does_not_mask_iso_dates(self):
        for text in (
            "聯絡日期 2026-08-19",
            "聯絡 2026-08-19",
            "聯絡日期 2026/08/19",
        ):
            with self.subTest(text=text):
                self.assertEqual(serve.find_high_precision_spans(text), [])
                self.assertEqual(serve._finalize_mask_spans(text, []), [])

        text = "聯絡日期 2026-08-19，電話 6123 4567"
        self.assertIn(("6123 4567", "phone"), self._covered_labels(text))
        self.assertNotIn(("2026-08-19", "phone"), self._covered_labels(text))

    def test_generic_international_phone_keeps_multi_group_formats(self):
        for text, value in (
            ("+33 1 23 45 67 89", "+33 1 23 45 67 89"),
            ("+44 20 7946 0958 12", "+44 20 7946 0958 12"),
            ("call +44 20 7946 0958.", "+44 20 7946 0958"),
        ):
            with self.subTest(text=text):
                spans = serve.find_high_precision_spans(text)
                self.assertEqual(_covered(text, spans), value)
                self.assertEqual([span["label"] for span in spans], ["phone"])

        self.assertEqual(serve.find_high_precision_spans("+33 1 23 45 67 89 99 11"), [])

    def test_atomic_boundary_snap_expands_digits_dates_emails_and_handles(self):
        cases = (
            ("卡號 9788 2210", "9788 221", [("9788 2210", "model")]),
            ("卡嘅 CVV 係 739", "73", [("739", "model")]),
            ("中銀戶口 012-883-9201947", "012", [("012-883-9201947", "model")]),
            ("生日係 1961年4月7日", "1961年4月", [("1961年4月7日", "model")]),
            ("生日 1952-09-08", "09-08", [("1952-09-08", "model")]),
            ("Born 15th December 1952", "15th", [("15th December 1952", "model")]),
            ("Born 15th December 1952", "December", [("15th December 1952", "model")]),
            (
                "Email kelvin_cheung@example.com ok",
                "kelvin_cheung",
                [("kelvin_cheung@example.com", "model")],
            ),
            (
                "Email kelvin_cheung (at) example (dot) hk ok",
                "example",
                [("kelvin_cheung (at) example (dot) hk", "model")],
            ),
            ("Contact @john_doe now", "@john", [("@john_doe", "model")]),
            ("Contact @john_doe now", "john_doe", [("@john_doe", "model")]),
        )
        for text, part, expected in cases:
            with self.subTest(text=text, part=part):
                self.assertEqual(self._snap(text, part), expected)

    def test_atomic_boundary_snap_stops_before_units_and_guards_order_and_lure(self):
        self.assertEqual(self._snap("用咗 80%", "8"), [("80", "model")])
        self.assertEqual(self._snap("等 48小時後", "4"), [("48", "model")])
        self.assertEqual(self._snap("739室", "73"), [("739", "model")])
        self.assertEqual(self._snap("張明91234567", "張明"), [("張明", "model")])
        self.assertEqual(self._snap("訂單編號 8839201947", "8839"), [])
        self.assertEqual(
            self._snap("驗證碼 123456 請小心", "123"),
            [("123456", "model")],
        )

    def test_finalize_uses_snapped_and_verified_spans_with_utf16_offsets(self):
        text = "😀 身份證 A123456(3)，卡 9788 2210"
        partial_start = text.index("9788 221")
        spans = serve._finalize_mask_spans(
            text, [{"start": partial_start, "end": partial_start + len("9788 221"), "label": "model"}]
        )
        data = text.encode("utf-16-le")
        covered = [data[2 * span["start"] : 2 * span["end"]].decode("utf-16-le") for span in spans]
        self.assertEqual(covered, ["A123456(3)", "9788 2210"])
        self.assertEqual(spans[0], {"start": 7, "end": 17, "label": "id"})
        self.assertEqual(spans[1]["start"], partial_start + 1)

    def test_finalize_masks_only_email_address_value(self):
        text = "公司地址：九龍展覽中心，地址：請見網站，電郵地址：help@example.org"
        spans = serve._finalize_mask_spans(text, [])
        self.assertEqual(
            [(text[span["start"] : span["end"]], span["label"]) for span in spans],
            [("help@example.org", "email")],
        )

    def test_deterministic_hard_negatives_stay_completely_unmasked(self):
        for text in (
            "順豐速運：包裹已到荃灣自取點，取件碼 4821，48小時內取",
            "快遞通知：你嘅包裹編號 SF7788990011 已到自取點",
            "csl 提示：你的流動數據已用咗 80%，可以打 *111# 查詢。",
            "入境事務處：預約換證日期 2026-08-19，地址 灣仔入境事務大樓",
            "家庭群組：星期日拜山，朝早八點喺荃灣地鐵站等，記得帶遮",
            "入學日期：1962-11-08，帶齊文件",
            "Room 739",
            "訂單編號 8839201947",
        ):
            with self.subTest(text=text):
                self.assertEqual(serve.find_high_precision_spans(text), [])
                self.assertEqual(serve._finalize_mask_spans(text, []), [])


class LiveOtpAndHkLureRegressionTests(unittest.TestCase):
    def test_finalize_masks_live_cue_gated_otps_without_model_spans(self):
        for text, code in (
            ("你嘅驗證碼係 839201，千祈唔好話畀人知", "839201"),
            ("一次性密碼：482910", "482910"),
            ("短訊密碼 739104", "739104"),
            ("Your OTP is 654321", "654321"),
            ("Your one-time password is 739104.", "739104"),
            ("2FA: 482910", "482910"),
            ("OTP 123 456", "123 456"),
            ("驗證碼 1234-5678", "1234-5678"),
            ("verification code: 918273", "918273"),
            ("one-time passcode 551203", "551203"),
        ):
            with self.subTest(text=text):
                spans = serve._finalize_mask_spans(text, [])
                covered = [
                    (text[span["start"] : span["end"]], span["label"])
                    for span in spans
                ]
                self.assertIn((code, "otp"), covered)
                self.assertNotIn("驗證碼", _covered(text, spans))
                self.assertNotIn("密碼", _covered(text, spans))

    def test_finalize_does_not_false_mask_non_otp_numbers(self):
        for text in (
            "promo code 2026",
            "error code 4040",
            "訂單編號：123456",
            "驗證碼唔好畀人。金額 5000 元",
            "驗證碼有效期至 2026-04-01",
        ):
            with self.subTest(text=text):
                self.assertEqual(serve._finalize_mask_spans(text, []), [])

    def test_hk_institution_lures_clear_in_prose_but_stay_masked_in_urls(self):
        import pii_mask_head as mh

        terms = (
            "滙豐",
            "匯豐",
            "恒生",
            "恆生",
            "中銀",
            "中银",
            "渣打",
            "星展",
            "花旗",
            "東亞",
            "东亚",
            "八達通",
            "八达通",
            "支付寶",
            "支付宝",
            "順豐",
            "顺丰",
            "易通行",
            "香港郵政",
            "香港邮政",
            "警察",
            "警務處",
            "警务处",
            "反詐騙協調中心",
            "反诈骗协调中心",
            "海關",
            "海关",
            "入境處",
            "入境处",
            "稅務局",
            "税务局",
            "衛生署",
            "衞生署",
            "卫生署",
            "醫管局",
            "医管局",
            "金管局",
            "廉政公署",
            "HSBC",
            "BOCHK",
            "DBS",
            "HKMA",
            "AlipayHK",
            "Octopus",
            "Carousell",
        )
        for term in terms:
            text = (
                f"呢度係 {term} 通知你"
                if term.isascii()
                else f"呢度係{term}銀行通知你"
            )
            start = text.index(term)
            flags = [False] * len(text)
            for index in range(start, start + len(term)):
                flags[index] = True
            out = mh.clear_lure_chars(text, list(flags))
            spans = serve._finalize_mask_spans(
                text,
                [{"start": start, "end": start + len(term), "label": "model"}],
            )
            with self.subTest(term=term):
                self.assertFalse(any(out[start : start + len(term)]), term)
                self.assertNotIn(term, _covered(text, spans))

        for text, term in (
            ("睇 hsbc-secure.com 更新資料", "hsbc"),
            ("HSBC.verify.biz", "HSBC"),
            ("user@hsbc-fake.com", "hsbc"),
            ("登入 https://hsbc-fake.com/login", "hsbc"),
            ("myhsbc123", "hsbc"),
        ):
            with self.subTest(text=text):
                flags = [True] * len(text)
                out = mh.clear_lure_chars(text, list(flags))
                pos = text.index(term)
                self.assertTrue(all(out[pos : pos + len(term)]), text)

        for text, term in (
            ("Your OTP.", "OTP"),
            ("I'm the buyer from Carousell.", "Carousell"),
        ):
            with self.subTest(text=text):
                flags = [True] * len(text)
                out = mh.clear_lure_chars(text, list(flags))
                pos = text.index(term)
                self.assertFalse(any(out[pos : pos + len(term)]), text)


class MaskSpanTests(unittest.TestCase):
    def test_span_helpers_stay_importable_from_jevlike_serve(self):
        import mask_spans

        # scam-detection-jev-lab imports these through `jevlike_serve`.
        for name in (
            "_NAME_TOKEN",
            "_drop_order_reference_spans",
            "find_mask_spans",
            "merge_mask_spans",
        ):
            self.assertIs(getattr(serve, name), getattr(mask_spans, name), name)

    def test_masks_phone_name_and_otp_keeps_lure_words(self):
        text = "我係陳大文，電話 +852 6123 4567，驗證碼 123456"
        spans = serve.find_mask_spans(text)
        covered = []
        for span in spans:
            covered.append(text[span["start"] : span["end"]])
        self.assertIn("+852 6123 4567", covered)
        self.assertIn("陳大文", covered)
        self.assertIn("123456", covered)
        self.assertNotIn("驗證碼", "".join(covered))
        self.assertNotIn("我係", "".join(covered))

    def test_does_not_mask_org_or_role_or_year(self):
        for text in ("我係收數公司", "我係張經理", "如非本人操作", "今晚2026年見"):
            covered = "".join(
                text[span["start"] : span["end"]] for span in serve.find_mask_spans(text)
            )
            self.assertNotIn("收數", covered)
            self.assertNotIn("張經理", covered)
            self.assertNotIn("操作", covered)
            self.assertNotIn("2026", covered)

    def test_url_span_is_the_path_not_the_host(self):
        text = "睇 https://evil.example/secret?x=1"
        spans = [span for span in serve.find_mask_spans(text) if span["label"] == "url"]
        self.assertEqual(len(spans), 1)
        secret = text[spans[0]["start"] : spans[0]["end"]]
        self.assertIn("/secret", secret)
        self.assertNotIn("evil.example", secret)
        self.assertEqual(spans[0]["replacement"], " XXX")

    def test_payload_requires_the_mask_head(self):
        with self.assertRaises(RuntimeError):
            serve.mask_payload(["我係陳大文，電話 +852 6123 4567"])

    def test_rejects_more_than_ten_messages(self):
        with self.assertRaises(ValueError):
            serve.mask_payload(["x"] * 11)

    def test_mask_coverage_truncated_ignores_empty_offsets(self):
        self.assertFalse(serve.mask_coverage_truncated("", [(0, 0)]))
        self.assertFalse(serve.mask_coverage_truncated("甲" * 4, [(0, 0), (0, 4)]))
        self.assertTrue(serve.mask_coverage_truncated("甲" * 100 + "91234567", [(0, 1), (95, 96)]))
        self.assertTrue(isinstance(serve.MaskTruncated("mask truncated"), Exception))
        self.assertFalse(issubclass(serve.MaskTruncated, RuntimeError))

    def test_userinfo_idn_and_chinese_glued_identifiers(self):
        userinfo = "https://alice:s3cret!@evil.example/reset"
        self.assertEqual(
            _covered(userinfo, serve.find_mask_spans(userinfo)),
            "alice:s3cret!/reset",
        )
        idn = "https://例子.測試/secret-token"
        covered = _covered(idn, serve.find_mask_spans(idn))
        self.assertIn("secret-token", covered)
        self.assertNotIn("例子", covered)
        glued = "電郵user@example.com請回覆"
        self.assertIn("user@example.com", _covered(glued, serve.find_mask_spans(glued)))
        short = "請開wa.me/abc123secret"
        self.assertIn("abc123secret", _covered(short, serve.find_mask_spans(short)))

    def test_emoji_before_a_phone_uses_utf16_indexes(self):
        text = "😀91234567"
        spans = serve._to_utf16_spans(
            text, [{"start": 1, "end": 9, "label": "phone"}]
        )
        self.assertEqual(text[1:9], "91234567")
        self.assertEqual(spans, [{"start": 2, "end": 10, "label": "phone"}])

    def test_utf16_boundaries_inside_and_around_non_bmp_text(self):
        text = "甲😀\ud800𠀀乙"
        self.assertEqual(serve._sanitize_surrogates(text), "甲😀\ufffd𠀀乙")
        spans = [{"start": 3, "end": 5}, {"start": 1, "end": 4}, {"start": 0, "end": 1}]
        self.assertEqual(
            serve._to_utf16_spans(text, spans),
            [{"start": 4, "end": 7}, {"start": 1, "end": 6}, {"start": 0, "end": 1}],
        )


class LabelMetricTests(unittest.TestCase):
    def test_authorized_requires_the_bearer_when_a_key_is_set(self):
        class Header:
            def __init__(self, value):
                self.value = value

            def get(self, _name, default=""):
                return self.value

        class Handler:
            def __init__(self, value):
                self.headers = Header(value)

        with patch.object(serve, "API_KEY", ""):
            self.assertTrue(serve.authorized(Handler("")))
        with patch.object(serve, "API_KEY", "   "):
            self.assertTrue(serve.authorized(Handler("")))
        with patch.object(serve, "API_KEY", "secret"):
            self.assertTrue(serve.authorized(Handler("Bearer secret")))
            self.assertFalse(serve.authorized(Handler("Bearer other")))
            self.assertFalse(serve.authorized(Handler("secret")))
            self.assertFalse(serve.authorized(Handler("")))
            self.assertFalse(serve.authorized(Handler(None)))
            self.assertFalse(serve.authorized(Handler("Bearer 秘密")))
        with patch.object(serve, "API_KEY", "秘密"):
            self.assertTrue(serve.authorized(Handler("Bearer 秘密")))
            self.assertFalse(serve.authorized(Handler("Bearer secret")))
        for padded in (" secret ", " secret", "secret ", "\tsecret\t"):
            with patch.object(serve, "API_KEY", padded):
                self.assertTrue(serve.authorized(Handler("Bearer secret")), padded)
                self.assertFalse(serve.authorized(Handler(f"Bearer {padded}")), padded)

    def test_authorized_uses_constant_time_compare_digest(self):
        import hmac

        class Header:
            def __init__(self, value):
                self.value = value

            def get(self, _name, default=""):
                return self.value

        class Handler:
            def __init__(self, value):
                self.headers = Header(value)

        with patch.object(serve, "API_KEY", "secret"):
            with patch.object(
                serve.hmac, "compare_digest", wraps=hmac.compare_digest
            ) as mock_compare:
                self.assertTrue(serve.authorized(Handler("Bearer secret")))
                self.assertFalse(serve.authorized(Handler("Bearer wrong")))
                self.assertEqual(mock_compare.call_count, 2)

    def test_is_loopback_host(self):
        for allowed in ("127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "::1", "[::1]", " 127.0.0.1 "):
            self.assertTrue(serve.is_loopback_host(allowed), allowed)
        for denied in ("", "0.0.0.0", "::", "[::]", "192.168.1.5", "example.com"):
            self.assertFalse(serve.is_loopback_host(denied), denied)

    def test_validate_bind_auth_refuses_open_non_loopback_bind(self):
        for host in ("127.0.0.1", "localhost", "::1", "[::1]"):
            serve.validate_bind_auth(host, "")
        for host in ("0.0.0.0", "::", "192.168.1.5", "example.com"):
            with self.assertRaises(ValueError):
                serve.validate_bind_auth(host, "")
            with self.assertRaises(ValueError):
                serve.validate_bind_auth(host, "   ")
            serve.validate_bind_auth(host, "secret")

    def test_main_refuses_non_loopback_bind_before_loading_runtime(self):
        import io
        import subprocess
        import sys

        stderr_buf = io.StringIO()
        with (
            patch.object(serve, "HOST", "0.0.0.0"),
            patch.object(serve, "API_KEY", ""),
            patch.object(serve, "load_runtime") as mock_load,
            patch.object(serve, "ThreadingHTTPServer") as mock_server,
            patch.object(sys, "stderr", stderr_buf),
        ):
            with self.assertRaises(SystemExit) as ctx:
                serve.main()
            self.assertEqual(ctx.exception.code, 1)
            mock_load.assert_not_called()
            mock_server.assert_not_called()
            self.assertIn("JEVLIKE_API_KEY", stderr_buf.getvalue())

        env = os.environ.copy()
        env["JEVLIKE_HOST"] = "0.0.0.0"
        env["JEVLIKE_API_KEY"] = ""
        proc = subprocess.run(
            [sys.executable, str(serve.ROOT / "jevlike_serve.py")],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("JEVLIKE_API_KEY", proc.stderr)

    def test_main_prints_bilingual_recovery_on_missing_or_incompatible_model(self):
        import io
        import pickle
        import sys
        import zipfile

        for exc, zh_needle, en_needle in (
            (FileNotFoundError("missing.pt"), "搵唔到本機遮罩模型", "download_pii_mask_ckpt.sh"),
            (ValueError("bad checkpoint"), "唔相容", "JEVLIKE_CKPT_FORCE=1"),
            (RuntimeError("torch mismatch"), "唔相容", "incompatible"),
            (ImportError("no onnxruntime"), "唔相容", "onnxruntime"),
            (pickle.UnpicklingError("truncated"), "損壞", "$env:JEVLIKE_CKPT_FORCE"),
            (EOFError("unexpected eof"), "損壞", "JEVLIKE_CKPT_FORCE=1"),
            (zipfile.BadZipFile("not a zip"), "損壞", "$env:JEVLIKE_CKPT_FORCE"),
        ):
            stderr_buf = io.StringIO()
            with (
                self.subTest(exc=type(exc).__name__),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "load_runtime", side_effect=exc),
                patch.object(serve, "ThreadingHTTPServer") as mock_server,
                patch.object(sys, "stderr", stderr_buf),
            ):
                with self.assertRaises(type(exc)):
                    serve.main()
                mock_server.assert_not_called()
                out = stderr_buf.getvalue()
                self.assertIn(zh_needle, out)
                self.assertIn(en_needle, out)


class HeadStateTests(unittest.TestCase):
    def test_strips_encoder_and_head_prefix(self):
        from pii_mask_head import head_state_from_checkpoint

        state = head_state_from_checkpoint(
            {
                "encoder.weight": 1,
                "head.query.weight": 2,
                "context_norm.weight": 3,
                "other": 4,
            }
        )
        self.assertEqual(state, {"query.weight": 2, "context_norm.weight": 3})

    def test_empty_head_is_an_error(self):
        from pii_mask_head import head_state_from_checkpoint

        with self.assertRaises(ValueError):
            head_state_from_checkpoint({"encoder.weight": 1})


class UnloadedWorkerTests(unittest.TestCase):
    def test_mask_helpers_fail_closed_until_runtime_is_loaded(self):
        with self.assertRaisesRegex(
            RuntimeError, "PII mask runtime is not fully initialized"
        ):
            serve.model_mask_spans("電話91234567")
        with self.assertRaisesRegex(
            RuntimeError, "PII mask runtime is not fully initialized"
        ):
            serve.model_mask_spans_batch(["電話91234567"])
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.pt"
            with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(missing)}):
                with self.assertRaises(FileNotFoundError):
                    serve.resolve_mask_checkpoint()
            present = Path(tmp) / "mask.pt"
            present.write_bytes(b"stub")
            with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(present)}):
                self.assertEqual(serve.resolve_mask_checkpoint(), present)

    def test_http_routes_without_a_loaded_checkpoint(self):
        import threading
        from urllib.request import Request, urlopen
        from urllib.error import HTTPError

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(f"http://127.0.0.1:{port}/health") as res:
                body = json.loads(res.read().decode())
            self.assertEqual(res.status, 200)
            self.assertFalse(body["ok"])
            self.assertFalse(body["pii_mask"])
            self.assertIsNone(body["pii_mask_threshold"])
            self.assertIsNone(body["mask_temperature"])

            mask = Request(
                f"http://127.0.0.1:{port}/v1/mask",
                data=json.dumps({"messages": ["電話91234567"]}).encode(),
                headers={"content-type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(mask)
            self.assertEqual(ctx.exception.code, 503)

            bad = Request(
                f"http://127.0.0.1:{port}/v1/mask",
                data=b"not-json",
                headers={"content-type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(bad)
            self.assertEqual(ctx.exception.code, 422)

            for retired_path in ("/v1/score", "/score", "/predict", "/nope"):
                missing = Request(
                    f"http://127.0.0.1:{port}{retired_path}",
                    data=b"{}",
                    method="POST",
                )
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(missing)
                self.assertEqual(ctx.exception.code, 404, retired_path)

            healthz = urlopen(f"http://127.0.0.1:{port}/healthz")
            self.assertEqual(healthz.status, 200)
            healthz.close()

            not_object = Request(
                f"http://127.0.0.1:{port}/v1/mask",
                data=b"[]",
                headers={"content-type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(not_object)
            self.assertEqual(ctx.exception.code, 422)

            text_mask = Request(
                f"http://127.0.0.1:{port}/v1/mask",
                data=json.dumps({"text": "電話91234567"}).encode(),
                headers={"content-type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(text_mask)
            self.assertEqual(ctx.exception.code, 503)

            with patch.object(serve, "API_KEY", "secret"):
                denied = Request(
                    f"http://127.0.0.1:{port}/health",
                    method="POST",
                    data=b"{}",
                )
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(denied)
                self.assertEqual(ctx.exception.code, 401)

                wrong_key = Request(
                    f"http://127.0.0.1:{port}/v1/mask",
                    method="POST",
                    data=json.dumps({"messages": ["hi"]}).encode(),
                    headers={"Authorization": "Bearer wrong"},
                )
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(wrong_key)
                self.assertEqual(ctx.exception.code, 401)

                valid_key = Request(
                    f"http://127.0.0.1:{port}/v1/mask",
                    method="POST",
                    data=json.dumps({"messages": ["hi"]}).encode(),
                    headers={
                        "Authorization": "Bearer secret",
                        "content-type": "application/json",
                    },
                )
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(valid_key)
                self.assertEqual(ctx.exception.code, 503)

            import http.client

            conn = http.client.HTTPConnection("127.0.0.1", port)
            conn.request(
                "POST",
                "/v1/mask",
                body=None,
                headers={"content-length": str(serve.MAX_BODY + 1)},
            )
            too_big = conn.getresponse()
            self.assertEqual(too_big.status, 413)
            too_big.read()
            conn.request(
                "POST",
                "/v1/mask",
                body=b"not-a-json",
                headers={"content-length": "-1"},
            )
            negative = conn.getresponse()
            self.assertEqual(negative.status, 400)
            negative.read()
            conn.close()
        finally:
            server.shutdown()
            server.server_close()


class MaskRuntimeFailClosedTests(unittest.TestCase):
    def _start_server(self):
        import threading

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, port

    def _stop_server(self, server):
        server.shutdown()
        server.server_close()

    def test_health_is_not_ready_when_any_runtime_global_is_missing(self):
        from urllib.request import urlopen

        server, port = self._start_server()
        full_runtime = {
            "_MASK_HEAD": object(),
            "_ENCODER": object(),
            "_TOKENIZER": object(),
            "_DEVICE": "cpu",
        }
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
            ):
                for missing in full_runtime:
                    values = dict(full_runtime)
                    values[missing] = None
                    with self.subTest(missing=missing), patch.multiple(serve, **values):
                        with urlopen(f"http://127.0.0.1:{port}/health") as res:
                            body = json.loads(res.read().decode())
                        self.assertEqual(res.status, 200)
                        self.assertFalse(body["ok"])
                        self.assertFalse(body["pii_mask"])
                        self.assertIsNone(body["pii_mask_threshold"])
                        self.assertIsNone(body["mask_temperature"])
                with patch.multiple(serve, **full_runtime):
                    with urlopen(f"http://127.0.0.1:{port}/health") as res:
                        body = json.loads(res.read().decode())
                    self.assertEqual(res.status, 200)
                    self.assertTrue(body["ok"])
                    self.assertTrue(body["pii_mask"])
        finally:
            self._stop_server(server)

    def test_partial_runtime_mask_functions_raise_runtime_error(self):
        full_runtime = {
            "_MASK_HEAD": object(),
            "_ENCODER": object(),
            "_TOKENIZER": object(),
            "_DEVICE": "cpu",
        }
        for missing in full_runtime:
            values = dict(full_runtime)
            values[missing] = None
            with self.subTest(missing=missing), patch.multiple(serve, **values):
                checks = (
                    lambda: serve.mask_payload(["private"]),
                    lambda: serve.model_mask_spans_batch(["private"]),
                    lambda: serve.model_mask_spans("private"),
                    lambda: serve._run_model_mask_spans_batch_bio_onnx(["private"]),
                    lambda: serve._run_model_mask_spans_batch_bio_torch(["private"]),
                    lambda: serve._run_model_mask_spans_batch_onnx(["private"]),
                    lambda: serve._run_model_mask_spans_batch_attention(["private"]),
                )
                for check in checks:
                    with self.assertRaisesRegex(
                        RuntimeError, "PII mask runtime is not fully initialized"
                    ):
                        check()

    def test_partial_runtime_http_mask_returns_503(self):
        from urllib.error import HTTPError
        from urllib.request import Request, urlopen

        server, port = self._start_server()
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.multiple(
                    serve,
                    _MASK_HEAD=object(),
                    _ENCODER=object(),
                    _TOKENIZER=object(),
                    _DEVICE=None,
                ),
            ):
                request = Request(
                    f"http://127.0.0.1:{port}/v1/mask",
                    data=json.dumps({"messages": ["private"]}).encode(),
                    headers={"content-type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(request)
                self.assertEqual(ctx.exception.code, 503)
                error_body = json.loads(ctx.exception.read().decode())
                self.assertEqual(
                    error_body,
                    {"error": "PII mask runtime is not fully initialized"},
                )
        finally:
            self._stop_server(server)


class KeepAliveBodyTests(unittest.TestCase):
    def _exchange(self, port, request):
        import socket

        with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
            sock.sendall(request)
            chunks = []
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                chunks.append(chunk)
        return b"".join(chunks)

    def test_get_with_content_length_closes_connection(self):
        import threading

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            response = self._exchange(
                port,
                b"GET /health HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Length: 5\r\n"
                b"\r\n"
                b"hello",
            )
        finally:
            server.shutdown()
            server.server_close()
        self.assertIn(b"HTTP/1.1 200", response)
        self.assertIn(b"connection: close", response.lower())

    def test_post_with_non_chunked_transfer_encoding_is_rejected_and_closes(self):
        import threading

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            with patch.object(serve, "API_KEY", ""):
                response = self._exchange(
                    port,
                    b"POST /v1/mask HTTP/1.1\r\n"
                    b"Host: 127.0.0.1\r\n"
                    b"Transfer-Encoding: gzip\r\n"
                    b"Content-Type: application/json\r\n"
                    b"\r\n"
                    b"\x1f\x8b\x08\x00",
                )
        finally:
            server.shutdown()
            server.server_close()
        self.assertIn(b"HTTP/1.1 400", response)
        self.assertIn(b"connection: close", response.lower())

    def test_duplicate_content_length_is_rejected_and_closes(self):
        import threading

        cases = [
            b"Content-Length: 2\r\nContent-Length: 5\r\n",
            b"Content-Length: 2\r\nContent-Length: 2\r\n",
            b"Content-Length: 2, 2\r\n",
        ]
        for headers in cases:
            with self.subTest(headers=headers):
                server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                port = server.server_address[1]
                try:
                    with patch.object(serve, "API_KEY", ""):
                        response = self._exchange(
                            port,
                            b"POST /v1/mask HTTP/1.1\r\n"
                            b"Host: 127.0.0.1\r\n"
                            b"Content-Type: application/json\r\n"
                            + headers
                            + b"\r\n"
                            b"{}",
                        )
                finally:
                    server.shutdown()
                    server.server_close()
                self.assertIn(b"HTTP/1.1 400", response)
                self.assertIn(b"connection: close", response.lower())

    def test_get_duplicate_content_length_is_rejected_and_closes(self):
        import threading

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            response = self._exchange(
                port,
                b"GET /health HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Length: 5\r\n"
                b"Content-Length: 5\r\n"
                b"\r\n"
                b"hello",
            )
        finally:
            server.shutdown()
            server.server_close()
        self.assertIn(b"HTTP/1.1 400", response)
        self.assertIn(b"connection: close", response.lower())


class OnnxRuntimeSettingsTests(unittest.TestCase):
    def test_resolve_backend_defaults_and_validation(self):
        with patch.dict(os.environ, {"JEVLIKE_BACKEND": ""}):
            self.assertEqual(serve.resolve_backend(), "auto")
        with patch.dict(os.environ, {"JEVLIKE_BACKEND": " ONNX "}):
            self.assertEqual(serve.resolve_backend(), "onnx")
        with patch.dict(os.environ, {"JEVLIKE_BACKEND": "torch"}):
            self.assertEqual(serve.resolve_backend(), "torch")
        with patch.dict(os.environ, {"JEVLIKE_BACKEND": "bogus"}):
            with self.assertRaises(ValueError):
                serve.resolve_backend()

    def test_resolve_threads_and_cache_dir_defaults(self):
        with patch.dict(os.environ, {"JEVLIKE_THREADS": "", "JEVLIKE_ONNX_CACHE_DIR": ""}):
            self.assertEqual(serve.resolve_threads(), min(4, os.cpu_count() or 2))
            self.assertEqual(
                serve.resolve_onnx_cache_dir(),
                Path.home() / ".cache" / "scam-detection-jev" / "onnx",
            )
        with patch.dict(os.environ, {"JEVLIKE_THREADS": "7", "JEVLIKE_ONNX_CACHE_DIR": " /tmp/onnx-cache "}):
            self.assertEqual(serve.resolve_threads(), 7)
            self.assertEqual(serve.resolve_onnx_cache_dir(), Path("/tmp/onnx-cache"))
        with patch.dict(os.environ, {"JEVLIKE_THREADS": "0"}):
            self.assertEqual(serve.resolve_threads(), min(4, os.cpu_count() or 2))


class OnnxOnlyServingTests(unittest.TestCase):
    def test_importing_worker_without_torch_succeeds(self):
        import subprocess

        script = "\n".join(
            [
                "import builtins, sys",
                "real_import = builtins.__import__",
                "def guarded(name, *args, **kwargs):",
                "    if name.split('.', 1)[0] in {'torch', 'transformers', 'jevlike'}:",
                "        raise ModuleNotFoundError(\"No module named 'torch'\", name='torch')",
                "    return real_import(name, *args, **kwargs)",
                "builtins.__import__ = guarded",
                "import jevlike_serve as serve",
                "assert 'torch' not in sys.modules",
                "assert serve.resolve_backend() == 'auto'",
                "assert isinstance(serve._onnx_deps_available(), bool)",
                "print('ok')",
            ]
        )
        result = subprocess.run(
            [sys.executable, "-c", script],
            cwd=Path(__file__).resolve().parent,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ok", result.stdout)

    def test_pre_exported_onnx_cache_loads_without_importing_torch(self):
        import builtins
        import types

        try:
            import numpy as np
        except ImportError as exc:
            self.skipTest(f"numpy unavailable: {exc}")

        class FakeOutput:
            shape = ("batch", "seq", 8)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                pass

            def get_outputs(self):
                return [FakeOutput()]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession
        saved = _save_serve_globals()
        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                cache = root / "onnx-cache"
                encoder_id = "stub/encoder"
                enc_dir = serve._encoder_cache_dir(cache, encoder_id)
                enc_dir.mkdir(parents=True, exist_ok=True)
                (enc_dir / "encoder.onnx").write_bytes(b"onnx")
                (enc_dir / "encoder.onnx.data").write_bytes(b"data")
                (enc_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
                (enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "encoder_id": encoder_id,
                            "hidden_size": 8,
                            "pad_token_id": 0,
                            "padding_side": "right",
                        }
                    ),
                    encoding="utf-8",
                )
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                np.savez(
                    head_npz,
                    context_norm_weight=np.ones(8, dtype=np.float32),
                    context_norm_bias=np.zeros(8, dtype=np.float32),
                    option_norm_weight=np.ones(8, dtype=np.float32),
                    option_norm_bias=np.zeros(8, dtype=np.float32),
                    query_weight=np.ones((4, 8), dtype=np.float32),
                    key_weight=np.ones((4, 8), dtype=np.float32),
                )
                head_json.write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "rank": 4,
                            "hidden_size": 8,
                            "config": {"task": "pii_mask", "rank": 4, "mask_threshold": 0.5},
                        }
                    ),
                    encoding="utf-8",
                )
                real_import = builtins.__import__

                def no_torch_import(name, *args, **kwargs):
                    if name.split(".", 1)[0] in {"torch", "transformers", "jevlike"}:
                        raise AssertionError(f"ONNX path imported {name}")
                    return real_import(name, *args, **kwargs)

                tokenizer_stub = types.SimpleNamespace(pad_token_id=0, padding_side="right")
                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_MASK_CKPT": str(ckpt),
                            "JEVLIKE_ENCODER": encoder_id,
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_BACKEND": "onnx",
                            "JEVLIKE_DEVICE": "cpu",
                        },
                    ),
                    patch.object(serve, "_onnx_encoder_cache_valid", return_value=True),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=tokenizer_stub),
                    patch.object(builtins, "__import__", side_effect=no_torch_import),
                ):
                    serve.load_runtime()
            self.assertEqual(serve._BACKEND, "onnx")
            self.assertIsInstance(serve._ENCODER, serve._OnnxEncoderAdapter)
            self.assertIsInstance(serve._MASK_HEAD, serve._OnnxMaskHeadAdapter)
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort
            _restore_serve_globals(saved)

    def test_missing_onnx_cache_without_torch_reports_actionable_error(self):
        import types

        try:
            import numpy  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"numpy unavailable: {exc}")

        saved = _save_serve_globals()
        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = types.ModuleType("onnxruntime")
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                cache = root / "onnx-cache"
                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_MASK_CKPT": str(ckpt),
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_BACKEND": "onnx",
                            "JEVLIKE_DEVICE": "cpu",
                        },
                    ),
                    patch.object(
                        serve,
                        "_module_available",
                        side_effect=lambda name: name not in {"torch", "transformers", "onnx"},
                    ),
                ):
                    with self.assertRaises(RuntimeError) as ctx:
                        serve.load_runtime()
                self.assertIn("pre-exported ONNX", str(ctx.exception))
                self.assertNotIn("No module named 'torch'", str(ctx.exception))
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort
            _restore_serve_globals(saved)

    def test_auto_mode_missing_onnx_cache_without_torch_surfaces_onnx_error(self):
        import types

        try:
            import numpy  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"numpy unavailable: {exc}")

        saved = _save_serve_globals()
        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = types.ModuleType("onnxruntime")
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                cache = root / "onnx-cache"
                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_MASK_CKPT": str(ckpt),
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_BACKEND": "auto",
                            "JEVLIKE_DEVICE": "cpu",
                        },
                    ),
                    patch.object(
                        serve,
                        "_module_available",
                        side_effect=lambda name: name not in {"torch", "transformers", "onnx"},
                    ),
                ):
                    with self.assertRaises(RuntimeError) as ctx:
                        serve.load_runtime()
                self.assertIn("pre-exported ONNX", str(ctx.exception))
                self.assertIn(str(cache), str(ctx.exception))
                self.assertNotIn("PyTorch is not installed", str(ctx.exception))
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort
            _restore_serve_globals(saved)


class OnnxMaskHeadParityTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
            import torch  # noqa: F401
        except ImportError:
            self.skipTest("numpy or torch is not installed")

    def test_numpy_logits_match_torch_mask_option_logits(self):
        import numpy as np
        import torch
        from pii_mask_head import mask_option_logits

        rng = np.random.default_rng(17)
        hidden = 8
        rank = 4
        torch.manual_seed(17)

        class Head(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.context_norm = torch.nn.LayerNorm(hidden)
                self.option_norm = torch.nn.LayerNorm(hidden)
                self.query = torch.nn.Linear(hidden, rank, bias=False)
                self.key = torch.nn.Linear(hidden, rank, bias=False)
                self.rank = rank

        head = Head()
        with torch.no_grad():
            for parameter in head.parameters():
                parameter.copy_(torch.randn_like(parameter) * 0.2)
        arrays = {
            "context_norm_weight": head.context_norm.weight.detach().numpy(),
            "context_norm_bias": head.context_norm.bias.detach().numpy(),
            "option_norm_weight": head.option_norm.weight.detach().numpy(),
            "option_norm_bias": head.option_norm.bias.detach().numpy(),
            "query_weight": head.query.weight.detach().numpy(),
            "key_weight": head.key.weight.detach().numpy(),
        }
        adapter = serve._OnnxMaskHeadAdapter(arrays, rank)
        context_np = rng.normal(size=(2, 5, hidden)).astype("float32")
        options_np = rng.normal(size=(2, hidden)).astype("float32")
        expected = mask_option_logits(
            head,
            torch.from_numpy(context_np),
            torch.from_numpy(options_np),
        ).detach().numpy()
        actual = adapter.mask_option_logits_np(context_np, options_np)
        self.assertEqual(actual.shape, expected.shape)
        self.assertLess(float(np.max(np.abs(actual - expected))), 1e-5)
        sigmoid = adapter.sigmoid(np.array([-100.0, -1.0, 0.0, 1.0, 100.0], dtype=np.float32))
        self.assertTrue(np.all(np.isfinite(sigmoid)))
        self.assertAlmostEqual(float(sigmoid[2]), 0.5, places=6)


class _MockFastTokenizer(serve._FastTokenizerAdapter):
    def __init__(self):
        self.pad_token_id = 0
        self.padding_side = "right"
        self.option_calls = 0
        self.window_shapes = []

    def _rows_for_text(self, text, limit, stride):
        chars = [(ord(ch) % 97 + 1, (i, i + 1)) for i, ch in enumerate(text) if not ch.isspace()]
        size = limit - 2
        if len(chars) <= size:
            starts = [0]
        else:
            step = max(1, size - stride)
            starts = list(range(0, len(chars) - size + 1, step))
            final = len(chars) - size
            if starts[-1] != final:
                starts.append(final)
        rows = []
        for start in starts:
            row = [(3, (0, 0)), *chars[start : start + size], (3, (0, 0))]
            rows.append(
                SimpleNamespace(
                    ids=[token for token, _ in row],
                    attention_mask=[1] * len(row),
                    offsets=[span for _, span in row],
                    overflowing=[],
                )
            )
        return rows

    def encode_windows(self, text, limit, stride):
        self.window_shapes.append((len(text), limit, stride))
        return self._rows_for_text(text, limit, stride)

    def encode_options(self, options, max_length=16):
        import numpy as np

        self.option_calls += 1
        rows = [[3] + [(ord(ch) % 97 + 1) for ch in text[: max_length - 2]] + [3] for text in options]
        width = max(map(len, rows))
        ids = np.full((len(rows), width), self.pad_token_id, dtype=np.int64)
        mask = np.zeros((len(rows), width), dtype=np.int64)
        for row, values in enumerate(rows):
            ids[row, : len(values)] = values
            mask[row, : len(values)] = 1
        return ids, mask

    def has_tokens(self, text):
        return any(not ch.isspace() for ch in text)


class OnnxBatchPathTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("numpy is not installed")

    def _runtime(self):
        import numpy as np

        class FakeSession:
            def __init__(self):
                self.calls = []
                self.seen_inputs = []

            def run(self, outputs, inputs):
                ids = inputs["input_ids"]
                mask = inputs["attention_mask"]
                self.calls.append((outputs, ids.shape, mask.shape))
                self.seen_inputs.append((ids.copy(), mask.copy()))
                hidden = ids.astype(np.float32)[..., None] + np.arange(8, dtype=np.float32)
                return [hidden]

        rng = np.random.default_rng(23)
        arrays = {
            "context_norm_weight": np.ones(8, dtype=np.float32),
            "context_norm_bias": np.zeros(8, dtype=np.float32),
            "option_norm_weight": np.ones(8, dtype=np.float32),
            "option_norm_bias": np.zeros(8, dtype=np.float32),
            "query_weight": np.full((4, 8), 0.05, dtype=np.float32) + rng.normal(scale=0.001, size=(4, 8)).astype(np.float32),
            "key_weight": np.full((4, 8), 0.05, dtype=np.float32) + rng.normal(scale=0.001, size=(4, 8)).astype(np.float32),
        }
        session = FakeSession()
        tokenizer = _MockFastTokenizer()
        return {
            "_ENCODER": serve._OnnxEncoderAdapter(session),
            "_TOKENIZER": tokenizer,
            "_DEVICE": "cpu",
            "_MASK_HEAD": serve._OnnxMaskHeadAdapter(arrays, 4),
            "_MASK_CFG": {"context_tokens": 96},
            "_MASK_THRESHOLD": 0.5,
            "_MASK_OPTION_CACHE": None,
            "session": session,
        }

    def test_onnx_explicit_fields_extend_partial_model_spans_without_dropping_other_pii(self):
        runtime = self._runtime()
        text = "我叫梁美欣，出生日期：1964-03-12，電話61234567"
        flags = [False] * len(text)
        for part in ("美欣", "03-12", "61234567"):
            start = text.index(part)
            flags[start : start + len(part)] = [True] * len(part)
        with (
            patch.multiple(serve, **{key: value for key, value in runtime.items() if key.startswith("_")}),
            patch("pii_mask_head.flags_from_window_offsets", return_value=flags),
        ):
            spans = serve.mask_payload([text])["messages"][0]["spans"]
        self.assertEqual([text[s["start"] : s["end"]] for s in spans], ["梁美欣", "1964-03-12", "61234567"])

    def test_onnx_batch_matches_individual_and_never_imports_torch(self):
        import builtins

        runtime = self._runtime()
        rows = [
            "電話91234567",
            "",
            "😀 驗證碼123456",
            "ab",
            "\ud800郵件abc@example.com",
            "你" * 110 + "電話91234567",
        ]
        real_import = builtins.__import__

        def no_torch_import(name, *args, **kwargs):
            if name.split(".", 1)[0] == "torch":
                raise AssertionError("ONNX path imported torch")
            return real_import(name, *args, **kwargs)

        with patch.multiple(serve, **{key: value for key, value in runtime.items() if key.startswith("_")}):
            with patch.object(builtins, "__import__", side_effect=no_torch_import):
                batched = serve.mask_payload(rows)["messages"]
                individual = [{"spans": serve.model_mask_spans(row)} for row in rows]
                surrogate_free = serve.model_mask_spans("\ufffd郵件abc@example.com")
                again = serve.mask_payload(rows)["messages"]
        self.assertEqual(batched, individual)
        self.assertEqual(again, batched)
        self.assertEqual(batched[1]["spans"], [])
        self.assertEqual(batched[4]["spans"], surrogate_free)
        self.assertTrue(any(row["spans"] for row in batched))
        self.assertEqual(runtime["_TOKENIZER"].option_calls, 1)
        for ids, mask in runtime["session"].seen_inputs[1:]:
            self.assertTrue((ids[mask == 0] == 0).all())
            self.assertTrue((mask[ids != 0] == 1).all())

    def test_onnx_trims_padding_before_batching(self):
        for side in ("left", "right"):
            with self.subTest(side=side):
                runtime = self._runtime()
                tokenizer = runtime["_TOKENIZER"]
                tokenizer.padding_side = side
                window, = tokenizer.encode_windows("電話", 96, 48)
                expected = window.ids.copy()
                index = 0 if side == "left" else len(expected)
                window.ids.insert(index, 0)
                window.attention_mask.insert(index, 0)
                window.offsets.insert(index, (0, 0))
                with (
                    patch.object(tokenizer, "encode_windows", return_value=[window]),
                    patch.multiple(serve, **{key: value for key, value in runtime.items() if key.startswith("_")}),
                ):
                    serve.model_mask_spans("電話")
                ids, mask = runtime["session"].seen_inputs[-1]
                self.assertEqual(ids.tolist(), [expected])
                self.assertTrue((mask == 1).all())

    def test_onnx_option_cache_invalidates_on_option_change(self):
        runtime = self._runtime()
        with patch.multiple(serve, **{key: value for key, value in runtime.items() if key.startswith("_")}):
            serve.model_mask_spans("電話91234567")
            serve.model_mask_spans("普通訊息")
            self.assertEqual(runtime["_TOKENIZER"].option_calls, 1)
            serve._MASK_CFG = {"context_tokens": 96, "mask_option": "custom mask"}
            serve.model_mask_spans("普通訊息")
            self.assertEqual(runtime["_TOKENIZER"].option_calls, 2)

    def test_onnx_truncation_fails_before_encoder_call(self):
        runtime = self._runtime()

        class TruncatingTokenizer(_MockFastTokenizer):
            def encode_windows(self, text, limit, stride):
                rows = super().encode_windows(text[:2], limit, stride)
                return rows

        runtime["_TOKENIZER"] = TruncatingTokenizer()
        before = len(runtime["session"].calls)
        with patch.multiple(serve, **{key: value for key, value in runtime.items() if key.startswith("_")}):
            with self.assertRaises(serve.MaskTruncated):
                serve.mask_payload(["ok", "x" * 100])
        self.assertEqual(len(runtime["session"].calls), before)


class ExportPiiMaskOnnxTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
            import torch  # noqa: F401
        except ImportError:
            self.skipTest("numpy or torch is not installed")

    def test_head_extraction_and_cache_key_determinism(self):
        import hashlib
        import importlib.util

        import numpy as np
        import torch

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_under_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            checkpoint = root / "tiny.pt"
            state = {
                "head.context_norm.weight": torch.ones(8),
                "head.context_norm.bias": torch.zeros(8),
                "head.option_norm.weight": torch.ones(8),
                "head.option_norm.bias": torch.zeros(8),
                "head.query.weight": torch.arange(32, dtype=torch.float32).reshape(4, 8) / 100,
                "head.key.weight": torch.arange(32, dtype=torch.float32).reshape(4, 8) / 200,
                "head.value.weight": torch.ones(4, 8),
                "encoder.weight": torch.ones(1),
            }
            config = {"task": "pii_mask", "rank": 4, "hf_model": "tiny/encoder", "mask_threshold": 0.6}
            torch.save({"config": config, "state_dict": state}, checkpoint)
            _payload, loaded_config, head_state = exporter.validate_checkpoint(checkpoint)
            cache = root / "cache"
            npz_path, json_path, exported = exporter.export_head(cache, checkpoint, loaded_config, head_state)
            self.assertTrue(exported)
            digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()[:16]
            self.assertEqual(npz_path, cache / "heads" / f"{digest}.npz")
            self.assertEqual(json_path, cache / "heads" / f"{digest}.json")
            self.assertTrue(npz_path.is_file())
            self.assertTrue(json_path.is_file())
            with np.load(npz_path) as arrays:
                self.assertNotIn("value_weight", arrays.files)
                self.assertTrue(np.array_equal(arrays["query_weight"], state["head.query.weight"].numpy()))
                self.assertEqual(arrays["query_weight"].dtype, np.dtype("float32"))
            meta = json.loads(json_path.read_text(encoding="utf-8"))
            self.assertEqual(meta["format_version"], 1)
            self.assertEqual(meta["rank"], 4)
            self.assertEqual(meta["hidden_size"], 8)
            self.assertEqual(meta["config"], config)

            _npz2, _json2, exported2 = exporter.export_head(cache, checkpoint, loaded_config, head_state)
            self.assertFalse(exported2)
            _npz3, _json3, exported3 = exporter.export_head(cache, checkpoint, loaded_config, head_state, force=True)
            self.assertTrue(exported3)

            same_bytes = root / "same-bytes.pt"
            same_bytes.write_bytes(checkpoint.read_bytes())
            self.assertEqual(exporter.head_paths(cache, same_bytes)[:2], exporter.head_paths(cache, checkpoint)[:2])
            changed = root / "changed.pt"
            changed.write_bytes(checkpoint.read_bytes() + b"x")
            self.assertNotEqual(exporter.head_paths(cache, changed)[0], npz_path)


def _save_tiny_bert_and_checkpoint(
    root: Path,
    *,
    hidden_size: int = 16,
    rank: int = 4,
    context_tokens: int = 12,
    mask_threshold: float = 0.5,
    seed: int = 7,
    extra_tokens: list[str] | None = None,
):
    import torch
    from jevlike.model import AttentionHead
    from tokenizers import Tokenizer, models, normalizers, pre_tokenizers, processors
    from transformers import BertConfig, BertModel, PreTrainedTokenizerFast

    torch.manual_seed(seed)
    enc_dir = root / "encoder"
    enc_dir.mkdir(parents=True, exist_ok=True)

    chars = list("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@._+-電話普通訊息驗證碼😀")
    vocab = {"[UNK]": 0, "[PAD]": 1, "[CLS]": 2, "[SEP]": 3}
    for tok in [*chars, *(extra_tokens or [])]:
        if tok not in vocab:
            vocab[tok] = len(vocab)

    tok = Tokenizer(models.WordLevel(vocab=vocab, unk_token="[UNK]"))
    tok.normalizer = normalizers.Sequence([])
    tok.pre_tokenizer = pre_tokenizers.Split("", behavior="isolated")
    tok.post_processor = processors.TemplateProcessing(
        single="[CLS] $A [SEP]",
        special_tokens=[("[CLS]", vocab["[CLS]"]), ("[SEP]", vocab["[SEP]"])],
    )
    fast_tok = PreTrainedTokenizerFast(
        tokenizer_object=tok,
        unk_token="[UNK]",
        pad_token="[PAD]",
        cls_token="[CLS]",
        sep_token="[SEP]",
    )
    fast_tok.save_pretrained(str(enc_dir))

    cfg = BertConfig(
        vocab_size=len(vocab),
        hidden_size=hidden_size,
        num_hidden_layers=1,
        num_attention_heads=2,
        intermediate_size=hidden_size * 2,
        max_position_embeddings=64,
        type_vocab_size=2,
        pad_token_id=vocab["[PAD]"],
    )
    model = BertModel(cfg).eval()
    model.save_pretrained(str(enc_dir))

    head = AttentionHead(hidden_size, rank)
    with torch.no_grad():
        for name, param in head.named_parameters():
            if "bias" in name:
                param.fill_(0.0)
            else:
                param.copy_(torch.randn_like(param) * 0.4)
    state = {f"head.{k}": v.detach().cpu() for k, v in head.state_dict().items()}
    ckpt = root / f"head-{hidden_size}.pt"
    torch.save(
        {
            "config": {
                "task": "pii_mask",
                "rank": rank,
                "hf_model": str(enc_dir),
                "context_tokens": context_tokens,
                "mask_threshold": mask_threshold,
            },
            "state_dict": state,
        },
        ckpt,
    )
    return enc_dir, ckpt


def _save_serve_globals():
    return {
        "encoder": serve._ENCODER,
        "tokenizer": serve._TOKENIZER,
        "encoder_id": serve._ENCODER_ID,
        "device": serve._DEVICE,
        "head": serve._MASK_HEAD,
        "threshold": serve._MASK_THRESHOLD,
        "temperature": serve._MASK_TEMPERATURE,
        "cfg": serve._MASK_CFG,
        "path": serve._MASK_PATH,
        "cache": serve._MASK_OPTION_CACHE,
        "backend": serve._BACKEND,
    }


def _restore_serve_globals(saved):
    serve._ENCODER = saved["encoder"]
    serve._TOKENIZER = saved["tokenizer"]
    serve._ENCODER_ID = saved["encoder_id"]
    serve._DEVICE = saved["device"]
    serve._MASK_HEAD = saved["head"]
    serve._MASK_THRESHOLD = saved["threshold"]
    serve._MASK_TEMPERATURE = saved["temperature"]
    serve._MASK_CFG = saved["cfg"]
    serve._MASK_PATH = saved["path"]
    serve._MASK_OPTION_CACHE = saved["cache"]
    serve._BACKEND = saved["backend"]


class OnnxValidationAndCacheTests(unittest.TestCase):
    def test_head_adapter_rejects_missing_or_mismatched_shapes(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy is not installed")

        valid = {
            "context_norm_weight": np.ones(8, dtype=np.float32),
            "context_norm_bias": np.zeros(8, dtype=np.float32),
            "option_norm_weight": np.ones(8, dtype=np.float32),
            "option_norm_bias": np.zeros(8, dtype=np.float32),
            "query_weight": np.ones((4, 8), dtype=np.float32),
            "key_weight": np.ones((4, 8), dtype=np.float32),
        }
        with self.assertRaises(ValueError):
            serve._OnnxMaskHeadAdapter({k: v for k, v in valid.items() if k != "key_weight"}, 4, hidden_size=8)
        with self.assertRaises(ValueError):
            serve._OnnxMaskHeadAdapter(valid, 4, hidden_size=16)
        bad_norm = dict(valid, option_norm_bias=np.zeros(4, dtype=np.float32))
        with self.assertRaises(ValueError):
            serve._OnnxMaskHeadAdapter(bad_norm, 4, hidden_size=8)
        bad_key = dict(valid, key_weight=np.ones((3, 8), dtype=np.float32))
        with self.assertRaises(ValueError):
            serve._OnnxMaskHeadAdapter(bad_key, 4, hidden_size=8)

    def test_mismatched_encoder_width_fails_on_onnx_and_auto_without_becoming_ready(self):
        try:
            import numpy  # noqa: F401
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import torch  # noqa: F401
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _enc16, ckpt16 = _save_tiny_bert_and_checkpoint(root / "w16", hidden_size=16, rank=4, seed=11)
                enc32, _ckpt32 = _save_tiny_bert_and_checkpoint(root / "w32", hidden_size=32, rank=4, seed=12)
                cache = root / "onnx-cache"

                for backend in ("onnx", "auto"):
                    serve._ENCODER = None
                    serve._MASK_HEAD = None
                    serve._BACKEND = None
                    with patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_MASK_CKPT": str(ckpt16),
                            "JEVLIKE_ENCODER": str(enc32),
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_BACKEND": backend,
                            "JEVLIKE_DEVICE": "cpu",
                        },
                    ):
                        with self.assertRaises(ValueError):
                            serve.load_runtime()
                    self.assertIsNone(serve._ENCODER)
                    self.assertIsNone(serve._MASK_HEAD)
        finally:
            _restore_serve_globals(saved)

    def test_corrupt_onnx_head_cache_falls_back_to_torch_in_auto_mode(self):
        try:
            import numpy as np
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import torch  # noqa: F401
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc_dir, ckpt = _save_tiny_bert_and_checkpoint(root / "m", hidden_size=16, rank=4, seed=21)
                cache = root / "onnx-cache"

                env = {
                    "JEVLIKE_MASK_CKPT": str(ckpt),
                    "JEVLIKE_ENCODER": str(enc_dir),
                    "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                    "JEVLIKE_BACKEND": "onnx",
                    "JEVLIKE_DEVICE": "cpu",
                }
                with patch.dict(os.environ, env):
                    serve.load_runtime()

                head_npz, _head_json = serve._head_cache_paths(cache, ckpt)
                with np.load(head_npz, allow_pickle=False) as loaded:
                    incomplete = {name: loaded[name] for name in loaded.files if name != "key_weight"}

                # Case 1: readable archive missing a required head array (raises ValueError).
                np.savez(head_npz, **incomplete)
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="onnx")):
                    with self.assertRaises(ValueError):
                        serve.load_runtime()
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="auto")):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "torch")
                    self.assertIsNotNone(serve._MASK_HEAD)
                    self.assertIsInstance(serve.model_mask_spans("電話91234567"), list)

                # Case 2: unreadable archive bytes (wrapped as RuntimeError).
                head_npz.write_bytes(b"corrupt-archive-header")
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="onnx")):
                    with self.assertRaises(RuntimeError):
                        serve.load_runtime()
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="auto")):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "torch")
                    self.assertIsNotNone(serve._MASK_HEAD)
                    self.assertIsInstance(serve.model_mask_spans("電話91234567"), list)
        finally:
            _restore_serve_globals(saved)

    def test_same_path_encoder_upgrade_invalidates_onnx_cache_and_reexports(self):
        try:
            import importlib.util
            import numpy  # noqa: F401
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import torch  # noqa: F401
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_upgrade_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc_dir, ckpt = _save_tiny_bert_and_checkpoint(root / "v1", hidden_size=16, rank=4, seed=31)
                # Copy into a stable mutable path to simulate in-place encoder replacement.
                import shutil

                mutable_enc = root / "mutable-encoder"
                shutil.copytree(enc_dir, mutable_enc)
                cache = root / "onnx-cache"

                with patch.dict(
                    os.environ,
                    {
                        "JEVLIKE_MASK_CKPT": str(ckpt),
                        "JEVLIKE_ENCODER": str(mutable_enc),
                        "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                        "JEVLIKE_BACKEND": "onnx",
                        "JEVLIKE_DEVICE": "cpu",
                    },
                ):
                    serve.load_runtime()
                    export_dir = serve._encoder_cache_dir(cache, str(mutable_enc))
                    self.assertTrue(serve._onnx_encoder_cache_valid(export_dir, str(mutable_enc)))
                    self.assertTrue(exporter.encoder_cache_valid(export_dir, str(mutable_enc)))
                    first_meta = json.loads((export_dir / "tokenizer_meta.json").read_text(encoding="utf-8"))
                    first_fp = first_meta["encoder_fingerprint"]
                    self.assertTrue(first_fp)
                    self.assertIsNone(serve._TOKENIZER.tokenizer.token_to_id("新"))
                    self.assertEqual(
                        serve._TOKENIZER.tokenizer.encode("新", add_special_tokens=False).tokens,
                        ["[UNK]"],
                    )

                    # Replace encoder + tokenizer files in-place at the exact same path.
                    enc_v2, _ = _save_tiny_bert_and_checkpoint(
                        root / "v2",
                        hidden_size=16,
                        rank=4,
                        seed=99,
                        extra_tokens=["新"],
                    )
                    shutil.rmtree(mutable_enc)
                    shutil.copytree(enc_v2, mutable_enc)

                    self.assertFalse(serve._onnx_encoder_cache_valid(export_dir, str(mutable_enc)))
                    self.assertFalse(exporter.encoder_cache_valid(export_dir, str(mutable_enc)))

                    serve.load_runtime()
                    second_meta = json.loads((export_dir / "tokenizer_meta.json").read_text(encoding="utf-8"))
                    self.assertNotEqual(second_meta["encoder_fingerprint"], first_fp)
                    new_token_id = serve._TOKENIZER.tokenizer.token_to_id("新")
                    self.assertIsNotNone(new_token_id)
                    self.assertNotEqual(new_token_id, serve._TOKENIZER.tokenizer.token_to_id("[UNK]"))
                    self.assertEqual(
                        serve._TOKENIZER.tokenizer.encode("新", add_special_tokens=False).tokens,
                        ["新"],
                    )
        finally:
            _restore_serve_globals(saved)


class OnnxEncoderCachePathIndependenceTests(unittest.TestCase):
    def _write_cache(self, cache_dir, meta, *, tokenizer_json=None, data=True):
        cache_dir.mkdir(parents=True, exist_ok=True)
        (cache_dir / "encoder.onnx").write_bytes(b"onnx")
        if data:
            (cache_dir / "encoder.onnx.data").write_bytes(b"data")
        (cache_dir / "tokenizer.json").write_text(
            json.dumps(tokenizer_json if tokenizer_json is not None else {}),
            encoding="utf-8",
        )
        (cache_dir / "tokenizer_meta.json").write_text(
            json.dumps(meta), encoding="utf-8"
        )

    def _valid_meta(self, encoder_id):
        return {
            "format_version": 1,
            "encoder_id": encoder_id,
            "encoder_fingerprint": "dir:" + "a" * 64,
            "encoder_is_local": True,
            "hidden_size": 16,
            "feature_mode": "concat",
            "feature_layers": 2,
            "pad_token_id": 0,
            "padding_side": "right",
        }

    def test_existing_local_encoder_still_verifies_directory_fingerprint(self):
        from pii_mask_head import encoder_source_identity

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "local-encoder"
            source.mkdir()
            (source / "config.json").write_text("v1", encoding="utf-8")
            fingerprint, is_local = encoder_source_identity(str(source))
            self.assertTrue(is_local)
            self.assertTrue(fingerprint)
            meta = self._valid_meta(str(source))
            meta["encoder_fingerprint"] = fingerprint
            cache = root / "cache"
            self._write_cache(cache, meta)
            self.assertTrue(
                serve._onnx_encoder_cache_valid(
                    cache,
                    str(source),
                    feature_mode="concat",
                    feature_layers=2,
                )
            )
            (source / "config.json").write_text("v2-updated", encoding="utf-8")
            self.assertFalse(
                serve._onnx_encoder_cache_valid(
                    cache,
                    str(source),
                    feature_mode="concat",
                    feature_layers=2,
                )
            )

    def test_missing_local_encoder_accepts_self_contained_cache_in_container(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing_encoder = str(root / "host-only-encoder")
            meta = self._valid_meta(missing_encoder)
            cache = root / "cache"
            self._write_cache(
                cache,
                meta,
                tokenizer_json={"model": {"max_position_embeddings": 512}},
            )
            self.assertFalse(Path(missing_encoder).exists())
            self.assertTrue(
                serve._onnx_encoder_cache_valid(
                    cache,
                    missing_encoder,
                    feature_mode="concat",
                    feature_layers=2,
                )
            )

            optional_meta = dict(
                meta,
                max_length=512,
                output_hidden_states=True,
                external_data=True,
            )
            optional_cache = root / "optional-cache"
            self._write_cache(
                optional_cache,
                optional_meta,
                tokenizer_json={"model": {"max_position_embeddings": 512}},
            )
            self.assertTrue(
                serve._onnx_encoder_cache_valid(
                    optional_cache,
                    missing_encoder,
                    feature_mode="concat",
                    feature_layers=2,
                )
            )

    def test_missing_local_encoder_rejects_mismatched_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing_encoder = str(root / "missing-encoder")
            cases = [
                ("not_local", lambda meta: meta.update(encoder_is_local=False)),
                ("fingerprint_none", lambda meta: meta.update(encoder_fingerprint=None)),
                ("fingerprint_empty", lambda meta: meta.update(encoder_fingerprint="")),
                ("fingerprint_prefix", lambda meta: meta.update(encoder_fingerprint="dir:")),
                ("fingerprint_hf", lambda meta: meta.update(encoder_fingerprint="hf:rev:abc")),
                ("hidden_missing", lambda meta: meta.pop("hidden_size")),
                ("hidden_zero", lambda meta: meta.update(hidden_size=0)),
                ("hidden_bool", lambda meta: meta.update(hidden_size=True)),
                ("pad_token_id_missing", lambda meta: meta.pop("pad_token_id")),
                ("pad_token_id_negative", lambda meta: meta.update(pad_token_id=-1)),
                ("pad_token_id_bool", lambda meta: meta.update(pad_token_id=True)),
                ("padding_side_missing", lambda meta: meta.pop("padding_side")),
                ("padding_side_invalid", lambda meta: meta.update(padding_side="center")),
                ("source_encoder_id_empty", lambda meta: meta.update(source_encoder_id=" ")),
                ("lora_state_digest_empty", lambda meta: meta.update(lora_state_digest="")),
                ("max_length_zero", lambda meta: meta.update(max_length=0)),
                ("max_length_mismatch", lambda meta: meta.update(max_length=256)),
                (
                    "output_hidden_states_false",
                    lambda meta: meta.update(output_hidden_states=False),
                ),
                (
                    "output_hidden_states_non_bool",
                    lambda meta: meta.update(output_hidden_states="yes"),
                ),
                ("feature_layers_zero", lambda meta: meta.update(feature_layers=0)),
                (
                    "external_data_bad_type",
                    lambda meta: meta.update(external_data="true"),
                ),
            ]
            for index, (name, mutate) in enumerate(cases):
                meta = self._valid_meta(missing_encoder)
                mutate(meta)
                cache = root / f"cache-{index}"
                self._write_cache(
                    cache,
                    meta,
                    tokenizer_json={"model": {"max_position_embeddings": 512}},
                )
                with self.subTest(case=name):
                    self.assertFalse(
                        serve._onnx_encoder_cache_valid(
                            cache,
                            missing_encoder,
                            feature_mode="concat",
                            feature_layers=2,
                        )
                    )

            layer_mismatch = root / "layer-mismatch"
            self._write_cache(layer_mismatch, self._valid_meta(missing_encoder))
            self.assertFalse(
                serve._onnx_encoder_cache_valid(
                    layer_mismatch,
                    missing_encoder,
                    feature_mode="concat",
                    feature_layers=4,
                )
            )
            self.assertFalse(
                serve._onnx_encoder_cache_valid(
                    layer_mismatch,
                    missing_encoder,
                    feature_mode="last",
                )
            )

    def test_missing_local_encoder_checks_required_artifacts_and_external_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing_encoder = str(root / "missing-encoder")
            meta = self._valid_meta(missing_encoder)

            no_data_cache = root / "no-data"
            self._write_cache(no_data_cache, meta, data=False)
            self.assertFalse(
                serve._onnx_encoder_cache_valid(
                    no_data_cache,
                    missing_encoder,
                    feature_mode="concat",
                    feature_layers=2,
                )
            )

            no_external_meta = dict(meta, external_data=False)
            self._write_cache(no_data_cache, no_external_meta, data=False)
            self.assertTrue(
                serve._onnx_encoder_cache_valid(
                    no_data_cache,
                    missing_encoder,
                    feature_mode="concat",
                    feature_layers=2,
                )
            )

            for artifact in ("encoder.onnx", "tokenizer.json", "tokenizer_meta.json"):
                broken = root / f"missing-{artifact}"
                self._write_cache(broken, meta)
                (broken / artifact).unlink()
                with self.subTest(artifact=artifact):
                    self.assertFalse(
                        serve._onnx_encoder_cache_valid(
                            broken,
                            missing_encoder,
                            feature_mode="concat",
                            feature_layers=2,
                        )
                    )

    def test_embedded_onnx_without_external_data_passes_validation_and_loader(self):
        try:
            import numpy as np
        except ImportError as exc:
            self.skipTest(f"numpy unavailable: {exc}")
        import types

        class FakeOutput:
            shape = ("batch", "seq", 8)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                pass

            def get_outputs(self):
                return [FakeOutput()]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession
        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                missing_encoder = str(root / "host-only-encoder")
                cache = root / "onnx-cache"
                enc_dir = serve._encoder_cache_dir(cache, missing_encoder)
                meta = self._valid_meta(missing_encoder)
                meta.pop("feature_mode")
                meta.pop("feature_layers")
                meta.update(hidden_size=8, external_data=False)
                self._write_cache(enc_dir, meta, data=False)

                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                np.savez(
                    head_npz,
                    context_norm_weight=np.ones(8, dtype=np.float32),
                    context_norm_bias=np.zeros(8, dtype=np.float32),
                    option_norm_weight=np.ones(8, dtype=np.float32),
                    option_norm_bias=np.zeros(8, dtype=np.float32),
                    query_weight=np.ones((4, 8), dtype=np.float32),
                    key_weight=np.ones((4, 8), dtype=np.float32),
                )
                head_json.write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "rank": 4,
                            "hidden_size": 8,
                            "config": {
                                "task": "pii_mask",
                                "rank": 4,
                                "mask_threshold": 0.5,
                            },
                        }
                    ),
                    encoding="utf-8",
                )
                self.assertFalse((enc_dir / "encoder.onnx.data").exists())
                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_ENCODER": missing_encoder,
                        },
                    ),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=object()),
                ):
                    self.assertTrue(serve._onnx_encoder_cache_valid(enc_dir, missing_encoder))
                    runtime = serve._load_onnx_runtime(ckpt, 1)
                self.assertIsInstance(runtime["head"], serve._OnnxMaskHeadAdapter)
                self.assertEqual(runtime["encoder_id"], missing_encoder)

                external_meta = dict(meta, external_data=True)
                self._write_cache(enc_dir, external_meta, data=False)
                self.assertFalse(serve._onnx_encoder_cache_valid(enc_dir, missing_encoder))
                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_ENCODER": missing_encoder,
                        },
                    ),
                    patch.object(serve, "_onnx_encoder_cache_valid", return_value=True),
                    self.assertRaisesRegex(RuntimeError, "encoder.onnx.data"),
                ):
                    serve._load_onnx_runtime(ckpt, 1)
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort

    def test_existing_empty_local_encoder_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "empty-local-encoder"
            source.mkdir()
            cache = root / "cache"
            self._write_cache(
                cache,
                self._valid_meta(str(source)),
                tokenizer_json={"model": {"max_position_embeddings": 512}},
            )
            self.assertFalse(
                serve._onnx_encoder_cache_valid(
                    cache,
                    str(source),
                    feature_mode="concat",
                    feature_layers=2,
                )
            )


class OnnxEndToEndParityTests(unittest.TestCase):
    def test_exported_onnx_runtime_matches_torch_spans_across_mixed_and_windowed_batches(self):
        try:
            import numpy as np
            import onnx
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import torch
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc_dir, ckpt = _save_tiny_bert_and_checkpoint(
                    root / "model",
                    hidden_size=16,
                    rank=4,
                    context_tokens=12,
                    mask_threshold=0.45,
                    seed=17,
                )
                cache = root / "onnx-cache"
                rows = [
                    "電話91234567",
                    "",
                    "😀 驗證碼123456",
                    "ab",
                    "\ud800abc@example.com",
                    "普通訊息" * 5 + "電話91234567",
                ]

                with patch.dict(
                    os.environ,
                    {
                        "JEVLIKE_MASK_CKPT": str(ckpt),
                        "JEVLIKE_ENCODER": str(enc_dir),
                        "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                        "JEVLIKE_BACKEND": "torch",
                        "JEVLIKE_DEVICE": "cpu",
                    },
                ):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "torch")
                    torch_spans = serve.model_mask_spans_batch(rows)
                    ids = torch.tensor([[2, 4, 5, 3], [2, 6, 3, 1]])
                    mask = (ids != 1).long()
                    with torch.inference_mode():
                        hidden = serve._ENCODER(input_ids=ids, attention_mask=mask).last_hidden_state.numpy()

                with patch.dict(
                    os.environ,
                    {
                        "JEVLIKE_MASK_CKPT": str(ckpt),
                        "JEVLIKE_ENCODER": str(enc_dir),
                        "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                        "JEVLIKE_BACKEND": "onnx",
                        "JEVLIKE_DEVICE": "cpu",
                    },
                ):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "onnx")
                    self.assertIsInstance(serve._ENCODER, serve._OnnxEncoderAdapter)
                    self.assertIsInstance(serve._TOKENIZER, serve._FastTokenizerAdapter)
                    self.assertIsInstance(serve._MASK_HEAD, serve._OnnxMaskHeadAdapter)
                    onnx_spans = serve.model_mask_spans_batch(rows)
                    onnx_single = [serve.model_mask_spans(row) for row in rows]
                    np.testing.assert_allclose(
                        serve._ENCODER(ids.numpy(), mask.numpy()), hidden, rtol=1e-5, atol=1e-5
                    )

                path = serve._encoder_cache_dir(cache, str(enc_dir)) / "encoder.onnx"
                onnx.checker.check_model(str(path))
                graph = onnx.load(str(path), load_external_data=False).graph
                self.assertEqual([item.name for item in graph.input], ["input_ids", "attention_mask"])
                weights = {tensor.name for tensor in graph.initializer if tensor.data_location == onnx.TensorProto.EXTERNAL}
                self.assertTrue(weights)
                self.assertFalse(any(node.op_type == "Transpose" and node.input[0] in weights for node in graph.node))
                self.assertEqual(onnx_spans, torch_spans)
                self.assertEqual(onnx_single, torch_spans)
                self.assertEqual(onnx_spans[1], [])
                self.assertTrue(any(onnx_spans))
        finally:
            _restore_serve_globals(saved)


def _install_jevlike_stub():
    import sys
    import types

    if "jevlike" in sys.modules and hasattr(sys.modules["jevlike"], "model"):
        return
    try:
        import jevlike.model
        return
    except ImportError:
        pass
    jevlike = types.ModuleType("jevlike")
    model = types.ModuleType("jevlike.model")

    class AttentionHead:
        def __init__(self, *args, **kwargs):
            pass

    model.AttentionHead = AttentionHead
    jevlike.model = model
    sys.modules["jevlike"] = jevlike
    sys.modules["jevlike.model"] = model


class TorchHelperTests(unittest.TestCase):
    def setUp(self):
        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        self.torch = torch
        _install_jevlike_stub()

    def test_pool_and_mask_logits(self):
        from pii_mask_head import mask_option_logits, pool_token_hidden

        torch = self.torch
        hidden = torch.ones(2, 3, 4)
        mask = torch.tensor([[True, True, False], [True, False, False]])
        pooled = pool_token_hidden(hidden, mask)
        self.assertEqual(tuple(pooled.shape), (2, 4))
        self.assertTrue(torch.allclose(pooled[0], torch.ones(4)))

        class Head:
            rank = 4

            def context_norm(self, value):
                return value

            def option_norm(self, value):
                return value

            def query(self, value):
                return value[..., : self.rank]

            def key(self, value):
                return value[..., : self.rank]

        logits = mask_option_logits(Head(), hidden, torch.ones(2, 4))
        self.assertEqual(tuple(logits.shape), (2, 3))

    def test_truncated_mask_with_fakes(self):
        torch = self.torch
        saved = {
            "encoder": serve._ENCODER,
            "tokenizer": serve._TOKENIZER,
            "device": serve._DEVICE,
            "encoder_id": serve._ENCODER_ID,
            "head": serve._MASK_HEAD,
            "cfg": serve._MASK_CFG,
            "mask_option_cache": serve._MASK_OPTION_CACHE,
        }

        class Tok:
            def __call__(self, text, **kwargs):
                count = len(text) if isinstance(text, list) else 1
                length = 0 if isinstance(text, list) else len(text)
                out = {
                    "input_ids": torch.ones(count, 2, dtype=torch.long),
                    "attention_mask": torch.ones(count, 2, dtype=torch.long),
                }
                if kwargs.get("return_offsets_mapping"):
                    out["offset_mapping"] = torch.tensor([[[0, 0], [0, length]]])
                return out

        class Enc:
            def __call__(self, input_ids, attention_mask):
                batch, length = input_ids.shape[0], input_ids.shape[1]
                return type(
                    "Out",
                    (),
                    {"last_hidden_state": torch.ones(batch, length, 4)},
                )()

        class Head:
            rank = 4

            def context_norm(self, value):
                return value

            def option_norm(self, value):
                return value

            def query(self, value):
                return value[..., : self.rank]

            def key(self, value):
                return value[..., : self.rank]

        try:
            serve._MASK_HEAD = Head()
            serve._ENCODER = Enc()
            serve._TOKENIZER = Tok()
            serve._DEVICE = torch.device("cpu")
            serve._MASK_CFG = {"context_tokens": 8, "mask_threshold": 0.5}
            serve._MASK_OPTION_CACHE = None
            spans = serve.model_mask_spans("ab")
            self.assertIsInstance(spans, list)

            class ShortTok(Tok):
                def __call__(self, text, **kwargs):
                    out = super().__call__(text, **kwargs)
                    if kwargs.get("return_offsets_mapping"):
                        out["offset_mapping"] = torch.tensor([[[0, 0], [0, 1]]])
                    return out

            serve._TOKENIZER = ShortTok()
            with self.assertRaises(serve.MaskTruncated):
                serve.model_mask_spans("abcd")
        finally:
            serve._ENCODER = saved["encoder"]
            serve._TOKENIZER = saved["tokenizer"]
            serve._DEVICE = saved["device"]
            serve._ENCODER_ID = saved["encoder_id"]
            serve._MASK_HEAD = saved["head"]
            serve._MASK_CFG = saved["cfg"]
            serve._MASK_OPTION_CACHE = saved["mask_option_cache"]

    def test_load_runtime_rejects_a_checkpoint_that_is_not_a_head(self):
        torch = self.torch
        saved = {
            "encoder_id": serve._ENCODER_ID,
            "device": serve._DEVICE,
            "encoder": serve._ENCODER,
            "tokenizer": serve._TOKENIZER,
            "head": serve._MASK_HEAD,
            "cfg": serve._MASK_CFG,
            "path": serve._MASK_PATH,
            "threshold": serve._MASK_THRESHOLD,
            "cache": serve._MASK_OPTION_CACHE,
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "not-a-head.pt"
            torch.save({"nope": 1}, path)
            with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(path)}):
                with self.assertRaises(ValueError):
                    serve.load_runtime()
        serve._ENCODER_ID = saved["encoder_id"]
        serve._DEVICE = saved["device"]
        serve._ENCODER = saved["encoder"]
        serve._TOKENIZER = saved["tokenizer"]
        serve._MASK_HEAD = saved["head"]
        serve._MASK_CFG = saved["cfg"]
        serve._MASK_PATH = saved["path"]
        serve._MASK_THRESHOLD = saved["threshold"]
        serve._MASK_OPTION_CACHE = saved["cache"]


class MaskHeadLoadTests(unittest.TestCase):
    def setUp(self):
        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        self.torch = torch
        _install_jevlike_stub()

    def test_rejects_the_wrong_task_before_encoder_and_loads_a_pii_head(self):
        import types

        torch = self.torch
        saved = {
            "encoder_id": serve._ENCODER_ID,
            "device": serve._DEVICE,
            "encoder": serve._ENCODER,
            "tokenizer": serve._TOKENIZER,
            "head": serve._MASK_HEAD,
            "cfg": serve._MASK_CFG,
            "path": serve._MASK_PATH,
            "threshold": serve._MASK_THRESHOLD,
            "cache": serve._MASK_OPTION_CACHE,
            "backend": serve._BACKEND,
            "transformers": sys.modules.get("transformers"),
        }

        class Head:
            def __init__(self, hidden, rank):
                self.hidden = hidden
                self.rank = rank

            def load_state_dict(self, state, strict=True):
                if strict and "query.weight" not in state:
                    raise RuntimeError("missing query")
                self.state = state

            def to(self, _device):
                return self

            def eval(self):
                return self

        calls = []

        class StubEncoder:
            config = type("Cfg", (), {"hidden_size": 8})()

            def to(self, _device):
                return self

            def eval(self):
                return self

        class StubAutoModel:
            @staticmethod
            def from_pretrained(name):
                calls.append(("model", name))
                return StubEncoder()

        class StubAutoTokenizer:
            @staticmethod
            def from_pretrained(name, use_fast=True):
                calls.append(("tokenizer", name))
                return object()

        transformers_stub = types.ModuleType("transformers")
        transformers_stub.AutoModel = StubAutoModel
        transformers_stub.AutoTokenizer = StubAutoTokenizer

        saved_attention_head = sys.modules["jevlike.model"].AttentionHead
        sys.modules["jevlike.model"].AttentionHead = Head
        sys.modules["transformers"] = transformers_stub
        try:
            with tempfile.TemporaryDirectory() as tmp:
                wrong = Path(tmp) / "wrong.pt"
                torch.save({"config": {"task": "scam"}, "state_dict": {}}, wrong)
                with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(wrong), "JEVLIKE_BACKEND": "torch"}):
                    with self.assertRaises(ValueError):
                        serve.load_runtime()
                self.assertEqual(calls, [])

                good = Path(tmp) / "pii.pt"
                torch.save(
                    {
                        "config": {
                            "task": "pii_mask",
                            "rank": 4,
                            "mask_threshold": 0.42,
                            "context_tokens": 12,
                        },
                        "state_dict": {"head.query.weight": 1},
                    },
                    good,
                )
                with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(good), "JEVLIKE_BACKEND": "torch"}):
                    serve.load_runtime()
                self.assertEqual(serve._MASK_THRESHOLD, 0.42)
                self.assertEqual(serve._MASK_HEAD.state, {"query.weight": 1})
                self.assertEqual(serve._MASK_CFG["context_tokens"], 12)
                self.assertEqual(len(calls), 2)
                with self.assertRaises(ValueError):
                    serve.mask_payload(["ok", 1])
        finally:
            sys.modules["jevlike.model"].AttentionHead = saved_attention_head
            if saved["transformers"] is None:
                sys.modules.pop("transformers", None)
            else:
                sys.modules["transformers"] = saved["transformers"]
            serve._ENCODER_ID = saved["encoder_id"]
            serve._DEVICE = saved["device"]
            serve._ENCODER = saved["encoder"]
            serve._TOKENIZER = saved["tokenizer"]
            serve._MASK_HEAD = saved["head"]
            serve._MASK_CFG = saved["cfg"]
            serve._MASK_PATH = saved["path"]
            serve._MASK_THRESHOLD = saved["threshold"]
            serve._MASK_OPTION_CACHE = saved["cache"]
            serve._BACKEND = saved["backend"]

    def test_main_stops_before_listen_when_the_checkpoint_is_not_a_head(self):
        torch = self.torch
        saved = {
            "encoder_id": serve._ENCODER_ID,
            "device": serve._DEVICE,
            "encoder": serve._ENCODER,
            "tokenizer": serve._TOKENIZER,
            "head": serve._MASK_HEAD,
            "cfg": serve._MASK_CFG,
            "path": serve._MASK_PATH,
            "threshold": serve._MASK_THRESHOLD,
            "cache": serve._MASK_OPTION_CACHE,
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "not-a-head.pt"
            torch.save({"nope": 1}, path)
            with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(path)}):
                with self.assertRaises(ValueError):
                    serve.main()
        serve._ENCODER_ID = saved["encoder_id"]
        serve._DEVICE = saved["device"]
        serve._ENCODER = saved["encoder"]
        serve._TOKENIZER = saved["tokenizer"]
        serve._MASK_HEAD = saved["head"]
        serve._MASK_CFG = saved["cfg"]
        serve._MASK_PATH = saved["path"]
        serve._MASK_THRESHOLD = saved["threshold"]
        serve._MASK_OPTION_CACHE = saved["cache"]


class LegacyEncoderLoadTests(unittest.TestCase):
    """The default encoder ships only a legacy pickle that current PyTorch refuses."""

    def _load(self, tmp, trusted):
        import hashlib
        import pickle
        import types

        import encoder_loader

        weights = Path(tmp) / encoder_loader.LEGACY_WEIGHTS_NAME
        weights.write_bytes(b"legacy weights")
        calls = {"unpickled": [], "state": None}

        class AutoModel:
            @staticmethod
            def from_pretrained(_name, **_kwargs):
                raise pickle.UnpicklingError("not in the zipfile format")

        class BertModel:
            @staticmethod
            def from_pretrained(name, *, config, state_dict, add_pooling_layer):
                self.assertIsNone(name)
                self.assertEqual(config, "config")
                self.assertFalse(add_pooling_layer)
                calls["state"] = state_dict
                return "encoder"

        def torch_load(handle, *, map_location, weights_only):
            self.assertEqual((map_location, weights_only), ("cpu", False))
            calls["unpickled"].append(handle.read())
            return {"weight": 1}

        torch_stub = types.ModuleType("torch")
        torch_stub.load = torch_load
        transformers_stub = types.ModuleType("transformers")
        transformers_stub.AutoModel = AutoModel
        transformers_stub.BertModel = BertModel
        transformers_stub.AutoConfig = SimpleNamespace(from_pretrained=lambda _name: "config")
        utils_stub = types.ModuleType("transformers.utils")
        utils_stub.cached_file = lambda *_args: self.fail("a local directory needs no download")
        digest = hashlib.sha256(b"legacy weights").hexdigest()
        modules = {
            "torch": torch_stub,
            "transformers": transformers_stub,
            "transformers.utils": utils_stub,
        }
        with patch.dict(sys.modules, modules), patch.object(
            encoder_loader, "TRUSTED_LEGACY_SHA256", frozenset({digest} if trusted else ())
        ):
            try:
                return encoder_loader.load_encoder_model(str(tmp)), calls
            except RuntimeError as exc:
                return exc, calls

    def test_trusted_legacy_weights_load_when_pytorch_refuses_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            model, calls = self._load(tmp, trusted=True)
        self.assertEqual(model, "encoder")
        self.assertEqual(calls["unpickled"], [b"legacy weights"])
        self.assertEqual(calls["state"], {"weight": 1})

    def test_unknown_legacy_weights_are_never_unpickled(self):
        with tempfile.TemporaryDirectory() as tmp:
            error, calls = self._load(tmp, trusted=False)
        self.assertIsInstance(error, RuntimeError)
        self.assertIn("not trusted", str(error))
        self.assertEqual(calls["unpickled"], [])


class RegressionFixTests(unittest.TestCase):
    def test_clear_lure_chars_clears_advice_but_keeps_names_emails_and_urls(self):
        try:
            import pii_mask_head as mh
        except ImportError as exc:
            self.skipTest(f"pii_mask_head unavailable: {exc}")

        cases = [
            ("驗證碼 123456 請小心", [True] * 14, ("小心", False), ("123456", True)),
            ("我叫陳小心，電話 91234567", [False, False, True, True, True] + [False] * 12, ("小心", True), None),
            ("電郵 小心88@example.com", [False, False, False] + [True] * 17, ("小心", True), None),
            ("https://evil.example/密碼重設", [False] * 20 + [True] * 5, ("密碼", True), None),
        ]
        for text, flags, (needle, want), digit_expect in cases:
            out = mh.clear_lure_chars(text, list(flags))
            pos = text.index(needle)
            self.assertEqual(any(out[pos : pos + len(needle)]), want, text)
            if digit_expect is not None:
                d_needle, d_want = digit_expect
                d_pos = text.index(d_needle)
                self.assertEqual(all(out[d_pos : d_pos + len(d_needle)]), d_want, text)

    def test_flags_from_window_offsets_unions_overlapping_windows(self):
        try:
            import pii_mask_head as mh
        except ImportError as exc:
            self.skipTest(f"pii_mask_head unavailable: {exc}")

        text = "abcd"
        # Window 0 flags 'd' (0.7 >= 0.5) while Window 1 scores 'd' below threshold (0.1 < 0.5);
        # unioning overlapping windows preserves the positive redaction.
        flags = mh.flags_from_window_offsets(
            text,
            window_offsets=[[(0, 1), (1, 2), (2, 3), (3, 4)], [(2, 3), (3, 4), (0, 0), (0, 0)]],
            window_probs=[[0.9, 0.9, 0.1, 0.7], [0.1, 0.1, 0.0, 0.0]],
            threshold=0.5,
        )
        self.assertEqual(flags, [True, True, False, True])

    def test_mask_coverage_truncated_catches_interior_gaps_and_allows_trailing_space(self):
        def tok(s, **_kw):
            return {"input_ids": SimpleNamespace(numel=lambda: len(s.strip()))}

        self.assertTrue(serve.mask_coverage_truncated("a" * 30, [(0, 5), (25, 30)], tokenizer=tok))
        self.assertFalse(serve.mask_coverage_truncated("hello   ", [(0, 5)], tokenizer=tok))

    def test_lone_surrogate_and_url_email_heuristics(self):
        surrogate_text = "a\ud83d91234567"
        spans = serve.find_mask_spans(surrogate_text)
        self.assertTrue(all(isinstance(s["start"], int) and s["start"] >= 0 for s in spans))
        utf16 = serve._to_utf16_spans(surrogate_text, [{"start": 2, "end": 10, "label": "phone"}])
        self.assertEqual(utf16, [{"start": 2, "end": 10, "label": "phone"}])

        userinfo = "https://alice:evil.com@evil.com/path"
        self.assertEqual(_covered(userinfo, serve._url_spans(userinfo)), "alice:evil.com/path")

        dotted_i = "https://İ.example/secret"
        dotted_covered = _covered(dotted_i, serve.find_mask_spans(dotted_i))
        self.assertIn("secret", dotted_covered)

        glued_short = "bit.ly/abc立即轉帳"
        self.assertEqual(_covered(glued_short, serve.find_mask_spans(glued_short)), "abc")

        fps_url = "fps: https://evil.example/pay"
        fps_spans = serve.find_mask_spans(fps_url)
        self.assertTrue(any(s["label"] == "url" for s in fps_spans))
        self.assertFalse(any(s["label"] == "payment_handle" and "https" in fps_url[s["start"]:s["end"]] for s in fps_spans))

        spaced_fps = "轉數快 1234 5678"
        self.assertEqual(_covered(spaced_fps, serve.find_mask_spans(spaced_fps)), "1234 5678")

    def test_http_rejects_invalid_utf8_and_chunked_encoding(self):
        import http.client
        from http.server import ThreadingHTTPServer
        import threading

        server = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            with patch.object(serve, "API_KEY", ""):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                bad_utf8 = b'{"messages":["\xff\xfe"]}'
                conn.request("POST", "/v1/mask", body=bad_utf8, headers={"Content-Type": "application/json"})
                res1 = conn.getresponse()
                res1.read()
                self.assertEqual(res1.status, 422)
                conn.close()

                conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn2.putrequest("POST", "/v1/mask")
                conn2.putheader("Transfer-Encoding", "chunked")
                conn2.endheaders(b"0\r\n\r\n")
                res2 = conn2.getresponse()
                res2.read()
                self.assertEqual(res2.status, 411)
                conn2.close()
        finally:
            server.shutdown()
            server.server_close()


class MaskTemperatureTests(unittest.TestCase):
    def test_resolve_mask_temperature_defaults_and_valid_values(self):
        self.assertEqual(serve.resolve_mask_temperature(None), 1.0)
        self.assertEqual(serve.resolve_mask_temperature({}), 1.0)
        self.assertEqual(
            serve.resolve_mask_temperature({"task": "pii_mask", "mask_threshold": 0.5}),
            1.0,
        )
        self.assertEqual(serve.resolve_mask_temperature({"temperature": None}), 1.0)
        self.assertEqual(serve.resolve_mask_temperature({"temperature": 1}), 1.0)
        self.assertIsInstance(serve.resolve_mask_temperature({"temperature": 1}), float)
        self.assertEqual(serve.resolve_mask_temperature({"temperature": 2.5}), 2.5)
        self.assertEqual(serve.resolve_mask_temperature({"temperature": 0.5}), 0.5)

    def test_resolve_mask_temperature_rejects_invalid_values(self):
        for bad in (
            0,
            0.0,
            -0.0,
            -1.0,
            True,
            False,
            "abc",
            "1.5",
            float("nan"),
            float("inf"),
            float("-inf"),
            [],
            {},
            10**400,
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    serve.resolve_mask_temperature({"temperature": bad})

    def test_temperature_scales_logits_consistently_on_torch_and_onnx_paths(self):
        import math

        try:
            import numpy as np
            import torch
        except ImportError as exc:
            self.skipTest(f"numpy or torch unavailable: {exc}")
        import pii_mask_head

        saved = _save_serve_globals()
        try:
            text = "電話91234567"
            raw_logit = 1.0
            threshold = 0.7
            # sigmoid(1.0) ~= 0.731 >= 0.7 (masked), sigmoid(1.0 / 2.0) ~= 0.622 < 0.7 (unmasked).
            expected_t1 = 1.0 / (1.0 + math.exp(-raw_logit))
            expected_t2 = 1.0 / (1.0 + math.exp(-(raw_logit / 2.0)))
            self.assertGreaterEqual(expected_t1, threshold)
            self.assertLess(expected_t2, threshold)

            # PyTorch path
            torch_runtime = tiny_mask_runtime(torch)
            torch_runtime["_MASK_THRESHOLD"] = threshold
            torch_seen_probs = []
            orig_torch_sigmoid = torch.sigmoid

            def capture_torch_sigmoid(values):
                out = orig_torch_sigmoid(values)
                torch_seen_probs.append(out.detach().cpu().numpy().copy())
                return out

            def const_torch_logits(_head, context_hidden, _option_hidden):
                return torch.full(
                    (context_hidden.shape[0], context_hidden.shape[1]),
                    raw_logit,
                    dtype=torch.float32,
                )

            with (
                patch.multiple(serve, **torch_runtime),
                patch.object(pii_mask_head, "mask_option_logits", side_effect=const_torch_logits),
                patch.object(torch, "sigmoid", side_effect=capture_torch_sigmoid),
            ):
                serve._MASK_TEMPERATURE = serve.resolve_mask_temperature({"task": "pii_mask"})
                torch_spans_t1 = serve.model_mask_spans_batch([text])
                serve._MASK_TEMPERATURE = serve.resolve_mask_temperature({"task": "pii_mask", "temperature": 2.0})
                torch_spans_t2 = serve.model_mask_spans_batch([text])

            # ONNX path
            class FakeSession:
                def run(self, _outputs, inputs):
                    ids = inputs["input_ids"]
                    hidden = np.zeros((*ids.shape, 8), dtype=np.float32)
                    return [hidden]

            arrays = {
                "context_norm_weight": np.ones(8, dtype=np.float32),
                "context_norm_bias": np.zeros(8, dtype=np.float32),
                "option_norm_weight": np.ones(8, dtype=np.float32),
                "option_norm_bias": np.zeros(8, dtype=np.float32),
                "query_weight": np.ones((4, 8), dtype=np.float32) * 0.1,
                "key_weight": np.ones((4, 8), dtype=np.float32) * 0.1,
            }
            onnx_head = serve._OnnxMaskHeadAdapter(arrays, 4)
            onnx_seen_probs = []
            orig_onnx_sigmoid = onnx_head.sigmoid

            def capture_onnx_sigmoid(values):
                out = orig_onnx_sigmoid(values)
                onnx_seen_probs.append(np.asarray(out, dtype=np.float32).copy())
                return out

            def const_onnx_logits(context_hidden, _option_hidden):
                return np.full(
                    (context_hidden.shape[0], context_hidden.shape[1]),
                    raw_logit,
                    dtype=np.float32,
                )

            onnx_runtime = {
                "_ENCODER": serve._OnnxEncoderAdapter(FakeSession()),
                "_TOKENIZER": _MockFastTokenizer(),
                "_DEVICE": "cpu",
                "_MASK_HEAD": onnx_head,
                "_MASK_CFG": {"context_tokens": 96},
                "_MASK_THRESHOLD": threshold,
                "_MASK_OPTION_CACHE": None,
            }
            with (
                patch.multiple(serve, **onnx_runtime),
                patch.object(onnx_head, "mask_option_logits_np", side_effect=const_onnx_logits),
                patch.object(onnx_head, "sigmoid", side_effect=capture_onnx_sigmoid),
            ):
                serve._MASK_TEMPERATURE = serve.resolve_mask_temperature({"task": "pii_mask"})
                onnx_spans_t1 = serve.model_mask_spans_batch([text])
                serve._MASK_TEMPERATURE = serve.resolve_mask_temperature({"task": "pii_mask", "temperature": 2.0})
                onnx_spans_t2 = serve.model_mask_spans_batch([text])

            self.assertTrue(torch_spans_t1[0])
            self.assertEqual(torch_spans_t2, [[]])
            self.assertEqual(onnx_spans_t1, torch_spans_t1)
            self.assertEqual(onnx_spans_t2, torch_spans_t2)

            np.testing.assert_allclose(torch_seen_probs[0], expected_t1, rtol=1e-6, atol=1e-6)
            np.testing.assert_allclose(onnx_seen_probs[0], expected_t1, rtol=1e-6, atol=1e-6)
            np.testing.assert_allclose(torch_seen_probs[1], expected_t2, rtol=1e-6, atol=1e-6)
            np.testing.assert_allclose(onnx_seen_probs[1], expected_t2, rtol=1e-6, atol=1e-6)
            np.testing.assert_array_equal(torch_seen_probs[0], onnx_seen_probs[0])
            np.testing.assert_array_equal(torch_seen_probs[1], onnx_seen_probs[1])
        finally:
            _restore_serve_globals(saved)

    def test_load_runtime_validates_temperature_logs_and_exposes_health(self):
        import io
        import threading
        import types
        from urllib.request import urlopen

        try:
            import torch
        except ImportError:
            self.skipTest("torch is not installed")
        _install_jevlike_stub()

        saved = _save_serve_globals()
        saved_transformers = sys.modules.get("transformers")
        saved_attention_head = sys.modules["jevlike.model"].AttentionHead

        class Head:
            def __init__(self, hidden, rank):
                self.hidden = hidden
                self.rank = rank

            def load_state_dict(self, state, strict=True):
                self.state = state

            def to(self, _device):
                return self

            def eval(self):
                return self

        calls = []

        class StubEncoder:
            config = type("Cfg", (), {"hidden_size": 8})()

            def to(self, _device):
                return self

            def eval(self):
                return self

        class StubAutoModel:
            @staticmethod
            def from_pretrained(name):
                calls.append(("model", name))
                return StubEncoder()

        class StubAutoTokenizer:
            @staticmethod
            def from_pretrained(name, use_fast=True):
                calls.append(("tokenizer", name))
                return object()

        transformers_stub = types.ModuleType("transformers")
        transformers_stub.AutoModel = StubAutoModel
        transformers_stub.AutoTokenizer = StubAutoTokenizer
        sys.modules["jevlike.model"].AttentionHead = Head
        sys.modules["transformers"] = transformers_stub

        try:
            with tempfile.TemporaryDirectory() as tmp:
                # 1. Invalid temperature fails fast before touching the encoder.
                bad = Path(tmp) / "bad-temp.pt"
                torch.save(
                    {
                        "config": {"task": "pii_mask", "rank": 4, "temperature": -2.0},
                        "state_dict": {"head.query.weight": 1},
                    },
                    bad,
                )
                with patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(bad), "JEVLIKE_BACKEND": "torch"}):
                    with self.assertRaises(ValueError):
                        serve.load_runtime()
                self.assertEqual(calls, [])

                # 2. Legacy hn1/hn2-style config without temperature defaults to 1.0.
                legacy = Path(tmp) / "legacy.pt"
                torch.save(
                    {
                        "config": {"task": "pii_mask", "rank": 4, "mask_threshold": 0.5, "context_tokens": 12},
                        "state_dict": {"head.query.weight": 1},
                    },
                    legacy,
                )
                buf = io.StringIO()
                with (
                    patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(legacy), "JEVLIKE_BACKEND": "torch"}),
                    patch.object(sys, "stdout", buf),
                ):
                    serve.load_runtime()
                self.assertEqual(serve._MASK_TEMPERATURE, 1.0)
                self.assertIn("temperature=1.0", buf.getvalue())

                # 3. Valid custom temperature is loaded, logged, and exposed on /health.
                cal = Path(tmp) / "cal.pt"
                torch.save(
                    {
                        "config": {
                            "task": "pii_mask",
                            "rank": 4,
                            "mask_threshold": 0.45,
                            "temperature": 1.75,
                            "context_tokens": 12,
                        },
                        "state_dict": {"head.query.weight": 1},
                    },
                    cal,
                )
                buf2 = io.StringIO()
                with (
                    patch.dict(os.environ, {"JEVLIKE_MASK_CKPT": str(cal), "JEVLIKE_BACKEND": "torch"}),
                    patch.object(sys, "stdout", buf2),
                ):
                    serve.load_runtime()
                self.assertEqual(serve._MASK_TEMPERATURE, 1.75)
                self.assertIn("temperature=1.75", buf2.getvalue())

                server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
                port = server.server_address[1]
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    with urlopen(f"http://127.0.0.1:{port}/health") as res:
                        body = json.loads(res.read().decode())
                    self.assertEqual(res.status, 200)
                    self.assertTrue(body["ok"])
                    self.assertEqual(body["pii_mask_threshold"], 0.45)
                    self.assertEqual(body["mask_temperature"], 1.75)
                finally:
                    server.shutdown()
                    server.server_close()
        finally:
            sys.modules["jevlike.model"].AttentionHead = saved_attention_head
            if saved_transformers is None:
                sys.modules.pop("transformers", None)
            else:
                sys.modules["transformers"] = saved_transformers
            _restore_serve_globals(saved)

    def test_onnx_runtime_loads_temperature_and_rejects_invalid_cached_temperature(self):
        import io

        try:
            import numpy  # noqa: F401
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import torch
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc_dir, ckpt = _save_tiny_bert_and_checkpoint(
                    root / "model",
                    hidden_size=16,
                    rank=4,
                    context_tokens=12,
                    mask_threshold=0.5,
                    seed=41,
                )
                payload = torch.load(ckpt, map_location="cpu", weights_only=True)
                payload["config"]["temperature"] = 2.0
                torch.save(payload, ckpt)
                cache = root / "onnx-cache"
                rows = ["電話91234567", "普通訊息" * 5 + "電話91234567"]

                env = {
                    "JEVLIKE_MASK_CKPT": str(ckpt),
                    "JEVLIKE_ENCODER": str(enc_dir),
                    "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                    "JEVLIKE_DEVICE": "cpu",
                }
                buf_torch = io.StringIO()
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="torch")), patch.object(sys, "stdout", buf_torch):
                    serve.load_runtime()
                    self.assertEqual(serve._MASK_TEMPERATURE, 2.0)
                    torch_spans = serve.model_mask_spans_batch(rows)
                self.assertIn("temperature=2.0", buf_torch.getvalue())

                buf_onnx = io.StringIO()
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="onnx")), patch.object(sys, "stdout", buf_onnx):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "onnx")
                    self.assertEqual(serve._MASK_TEMPERATURE, 2.0)
                    onnx_spans = serve.model_mask_spans_batch(rows)
                self.assertIn("temperature=2.0", buf_onnx.getvalue())
                self.assertEqual(onnx_spans, torch_spans)

                # Invalid temperature in cached ONNX head metadata fails closed.
                _head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                meta = json.loads(head_json.read_text(encoding="utf-8"))
                meta["config"]["temperature"] = 0
                head_json.write_text(json.dumps(meta), encoding="utf-8")
                with patch.dict(os.environ, dict(env, JEVLIKE_BACKEND="onnx")):
                    with self.assertRaises(ValueError):
                        serve.load_runtime()
        finally:
            _restore_serve_globals(saved)

    def test_load_onnx_runtime_reads_and_validates_temperature_with_mock_ort(self):
        import types

        try:
            import numpy as np
        except ImportError as exc:
            self.skipTest(f"numpy unavailable: {exc}")

        class FakeOutput:
            shape = ("batch", "seq", 8)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                pass

            def get_outputs(self):
                return [FakeOutput()]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession

        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                cache = root / "onnx-cache"
                encoder_id = "stub/encoder"
                enc_dir = serve._encoder_cache_dir(cache, encoder_id)
                enc_dir.mkdir(parents=True, exist_ok=True)
                (enc_dir / "encoder.onnx").write_bytes(b"onnx")
                (enc_dir / "encoder.onnx.data").write_bytes(b"data")
                (enc_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
                (enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "encoder_id": encoder_id,
                            "hidden_size": 8,
                            "pad_token_id": 0,
                            "padding_side": "right",
                        }
                    ),
                    encoding="utf-8",
                )
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                np.savez(
                    head_npz,
                    context_norm_weight=np.ones(8, dtype=np.float32),
                    context_norm_bias=np.zeros(8, dtype=np.float32),
                    option_norm_weight=np.ones(8, dtype=np.float32),
                    option_norm_bias=np.zeros(8, dtype=np.float32),
                    query_weight=np.ones((4, 8), dtype=np.float32),
                    key_weight=np.ones((4, 8), dtype=np.float32),
                )

                def write_meta(cfg):
                    head_json.write_text(
                        json.dumps(
                            {
                                "format_version": 1,
                                "rank": 4,
                                "hidden_size": 8,
                                "config": cfg,
                            }
                        ),
                        encoding="utf-8",
                    )

                with (
                    patch.dict(os.environ, {"JEVLIKE_ONNX_CACHE_DIR": str(cache), "JEVLIKE_ENCODER": encoder_id}),
                    patch.object(serve, "_onnx_encoder_cache_valid", return_value=True),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=object()),
                ):
                    write_meta({"task": "pii_mask", "rank": 4, "mask_threshold": 0.5})
                    self.assertEqual(serve._load_onnx_runtime(ckpt, 1)["temperature"], 1.0)

                    write_meta({"task": "pii_mask", "rank": 4, "mask_threshold": 0.5, "temperature": 2.25})
                    self.assertEqual(serve._load_onnx_runtime(ckpt, 1)["temperature"], 2.25)

                    write_meta({"task": "pii_mask", "rank": 4, "mask_threshold": 0.5, "temperature": -1.0})
                    with self.assertRaises(ValueError):
                        serve._load_onnx_runtime(ckpt, 1)
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort


class TypedBioLinearHeadTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("numpy is not installed")

    def test_last_and_concat_layer_norm_math(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead

        def layer_norm(value):
            mean = value.mean(axis=-1, keepdims=True)
            centered = value - mean
            variance = np.mean(centered * centered, axis=-1, keepdims=True)
            return centered / np.sqrt(variance + 1e-5)

        rng = np.random.default_rng(5)
        hidden = 4
        layers = 2
        labels = ["O", "B-X", "I-X"]
        raw = rng.normal(size=(2, layers * hidden)).astype(np.float32)
        weight_last = rng.normal(size=(3, hidden)).astype(np.float32)
        weight_concat = rng.normal(size=(3, layers * hidden)).astype(np.float32)
        bias = rng.normal(size=(3,)).astype(np.float32)

        head_last = TypedBioLinearHead(
            weight_last,
            bias,
            labels,
            feature_mode="last",
            feature_layers=layers,
            hidden_dim=hidden,
        )
        expected_last = (layer_norm(raw[:, -hidden:]) @ weight_last.T + bias).astype(np.float32)
        np.testing.assert_allclose(head_last.logits(raw), expected_last, rtol=1e-5, atol=1e-5)
        np.testing.assert_allclose(
            head_last.logits(raw[:, -hidden:]), expected_last, rtol=1e-5, atol=1e-5
        )
        self.assertEqual(head_last.hidden_dim, hidden)
        self.assertEqual(head_last.input_dim, hidden)

        head_concat = TypedBioLinearHead(
            weight_concat,
            bias,
            labels,
            feature_mode="concat",
            feature_layers=layers,
            hidden_dim=hidden,
        )
        reshaped = raw.reshape(2, layers, hidden)
        expected_concat = (
            layer_norm(reshaped).reshape(2, layers * hidden) @ weight_concat.T + bias
        ).astype(np.float32)
        np.testing.assert_allclose(
            head_concat.logits(raw), expected_concat, rtol=1e-5, atol=1e-5
        )
        self.assertEqual(head_concat.input_dim, layers * hidden)
        self.assertEqual(head_concat.hidden_dim, hidden)

    def test_scalar_and_per_class_temperature(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead

        labels = ["O", "B-X", "I-X"]
        weights = np.zeros((3, 1), dtype=np.float32)
        bias = np.zeros((3,), dtype=np.float32)
        logits = np.array([[2.0, -1.0, 0.0], [0.0, 3.0, -2.0]], dtype=np.float32)

        scalar = TypedBioLinearHead(
            weights,
            bias,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=2.0,
        )
        self.assertEqual(scalar.temperature, 2.0)
        np.testing.assert_allclose(scalar.apply_temperature(logits), logits / 2.0, rtol=1e-6)
        shifted = logits / 2.0
        expected_probs = 1.0 - np.exp(shifted[:, 0]) / np.exp(shifted).sum(axis=1)
        np.testing.assert_allclose(scalar.pii_probs(logits), expected_probs, rtol=1e-5)

        per_class = TypedBioLinearHead(
            weights,
            bias,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=[1.0, 2.0, 4.0],
        )
        self.assertEqual(per_class.temperature, [1.0, 2.0, 4.0])
        expected = logits / np.array([1.0, 2.0, 4.0], dtype=np.float32)
        np.testing.assert_allclose(per_class.apply_temperature(logits), expected, rtol=1e-6)
        np.testing.assert_array_equal(per_class.temperature_vector, np.array([1.0, 2.0, 4.0]))

        probing = np.array([[0.0, 3.0, 0.0]], dtype=np.float32)
        cold = TypedBioLinearHead(
            weights,
            bias,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=1.0,
            threshold=0.8,
        )
        hot = TypedBioLinearHead(
            weights,
            bias,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=10.0,
            threshold=0.8,
        )
        self.assertEqual(cold.viterbi_decode_row(probing), [1])
        self.assertEqual(hot.viterbi_decode_row(probing), [0])

        for bad in (0.0, -1.0, [1.0, 2.0], [1.0, 0.0, 2.0], [1.0, True, 2.0], float("nan")):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    TypedBioLinearHead(
                        weights,
                        bias,
                        labels,
                        feature_mode="last",
                        feature_layers=1,
                        hidden_dim=1,
                        temperature=bad,
                    )

    def test_i_start_disallowed_force_o_below_and_labels(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead, viterbi_decode_row

        labels = ["O", "B-X", "I-X"]
        self.assertEqual(viterbi_decode_row(np.array([[0.0, 4.0, 5.0]]), 0.0, labels), [1])
        self.assertEqual(viterbi_decode_row(np.array([[0.0, 4.0, 5.0]]), 1.5, labels), [0])

        boundary = np.array([[0.0, float(np.log(4.0)), 0.0]], dtype=np.float32)
        self.assertEqual(viterbi_decode_row(boundary, 0.79, labels), [1])
        self.assertEqual(viterbi_decode_row(boundary, 0.82, labels), [1])
        self.assertEqual(viterbi_decode_row(boundary, 0.84, labels), [0])

        strongly_o = np.array([[10.0, 0.0, 0.0]], dtype=np.float32)
        self.assertEqual(viterbi_decode_row(strongly_o, 0.0, labels), [0])

        reordered = ["B-X", "I-X", "O"]
        self.assertEqual(
            viterbi_decode_row(np.array([[3.0, 0.0, 0.0]]), 0.5, reordered), [0]
        )
        self.assertEqual(
            viterbi_decode_row(np.array([[3.0, 0.0, 0.0]]), 0.99, reordered), [2]
        )

        head = TypedBioLinearHead(
            np.zeros((3, 1), dtype=np.float32),
            np.zeros((3,), dtype=np.float32),
            reordered,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
        )
        self.assertEqual(head.o_index, 2)
        self.assertGreater(float(head.pii_probs(np.array([[3.0, 0.0, 0.0]]))[0]), 0.9)
        self.assertEqual(head.viterbi_decode_row(np.array([[3.0, 0.0, 0.0]]), 0.5), [0])
        self.assertEqual(head.viterbi_decode_row(np.array([[3.0, 0.0, 0.0]]), 0.99), [2])

    def test_extracts_linear_keys_and_rejects_bad_configs(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead, typed_bio_state_from_checkpoint

        weight = np.ones((3, 8), dtype=np.float32)
        bias = np.zeros((3,), dtype=np.float32)
        state = {"encoder.weight": np.ones((1,)), "linear.weight": weight, "linear.bias": bias}
        extracted = typed_bio_state_from_checkpoint(state)
        self.assertEqual(set(extracted), {"linear.weight", "linear.bias"})
        head = TypedBioLinearHead.from_state_dict(
            state,
            {
                "head_type": "typed_bio_linear_viterbi",
                "feature_mode": "concat",
                "feature_layers": 2,
                "input_dim": 8,
                "labels": ["O", "B-X", "I-X"],
                "normalization": "nfkc_zw_ws",
                "temperature": [1.0, 2.0, 3.0],
                "mask_threshold": 0.05,
                "threshold_semantics": "force_o_below",
            },
        )
        self.assertEqual(head.hidden_dim, 4)
        self.assertEqual(head.feature_mode, "concat")
        with self.assertRaises(ValueError):
            TypedBioLinearHead(
                weight,
                bias,
                ["O", "B-X", "I-X"],
                feature_mode="concat",
                feature_layers=2,
                hidden_dim=8,
            )
        with self.assertRaises(ValueError):
            TypedBioLinearHead(
                weight,
                bias,
                ["O", "B-X", "I-X"],
                feature_mode="concat",
                feature_layers=2,
                threshold_semantics="prob_threshold",
            )
        with self.assertRaises(ValueError):
            TypedBioLinearHead(
                weight,
                bias,
                ["O", "B-X", "I-X"],
                feature_mode="concat",
                feature_layers=2,
                normalization="bogus",
            )


class PiiMaskNormTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("numpy is not installed")

    def test_normalize_mapping_nfkc_zw_ws_and_surrogates(self):
        from pii_mask_norm import (
            ZERO_WIDTH_CHARS,
            normalize_text_with_map,
            sanitize_surrogates,
        )

        self.assertEqual(
            ZERO_WIDTH_CHARS,
            frozenset({"\u200b", "\u200c", "\u200d", "\ufeff", "\u2060"}),
        )
        self.assertEqual(sanitize_surrogates("a\ud800b"), "a\ufffdb")
        self.assertEqual(sanitize_surrogates(""), "")
        normalized, mapping = normalize_text_with_map(
            "Ａ\u200b\u200b1\t \u3000x\ufeff", "nfkc_zw_ws"
        )
        self.assertEqual(normalized, "A1 x")
        self.assertEqual(mapping, [(0, 1), (3, 4), (4, 7), (7, 8)])
        self.assertEqual(normalize_text_with_map("ab", "none"), ("ab", [(0, 1), (1, 2)]))
        with self.assertRaises(ValueError):
            normalize_text_with_map("ab", "unknown")

    def test_bridge_zero_width_flags_and_utf16_spans(self):
        from pii_mask_norm import bridge_zero_width_flags, to_utf16_spans

        bridged = bridge_zero_width_flags("a\u200b\u200cb", [True, False, False, True])
        self.assertEqual(bridged, [True, True, True, True])
        untouched = bridge_zero_width_flags("a\u200b\u200cb", [False, False, False, True])
        self.assertEqual(untouched, [False, False, False, True])

        text = "😀電話ab"
        spans = [
            {"start": 1, "end": 3, "label": "phone"},
            (3, 5),
            (0, 1),
            {"start": 5, "end": 5, "label": "empty"},
        ]
        self.assertEqual(
            to_utf16_spans(text, spans),
            [
                {"start": 2, "end": 4, "label": "phone"},
                (4, 6),
                (0, 2),
            ],
        )
        self.assertEqual(serve._to_utf16_spans(text, spans[:1]), to_utf16_spans(text, spans[:1]))

    def test_decode_bio_per_window_maps_zero_width_and_utf16_emoji_offsets(self):
        import numpy as np

        from pii_mask_head import decode_bio_row_per_window
        from pii_mask_norm import normalize_text_with_map, to_utf16_spans

        original = "😀a\u200bb"
        normalized, norm_map = normalize_text_with_map(original, "nfkc_zw_ws")
        self.assertEqual(normalized, "😀ab")
        offsets = [(0, 1), (1, 2), (2, 3)]
        logits = np.array(
            [[10.0, 0.0, 0.0], [-2.0, 10.0, 0.0], [-2.0, 0.0, 10.0]],
            dtype=np.float32,
        )
        spans = decode_bio_row_per_window(
            original,
            offsets,
            logits,
            0.1,
            labels=["O", "B-X", "I-X"],
            special=[False, False, False],
            norm_map=norm_map,
            norm_len=len(normalized),
        )
        self.assertEqual(spans, [{"start": 1, "end": 4, "label": "model"}])
        utf16 = to_utf16_spans(original, spans)
        self.assertEqual([(span["start"], span["end"]) for span in utf16], [(2, 5)])
        self.assertEqual(serve._to_utf16_spans(original, spans), utf16)

    def test_sliding_window_decoding_is_per_window(self):
        import numpy as np

        from pii_mask_head import decode_bio_row_per_window

        labels = ["O", "B-X", "I-X"]
        text = "ab"
        offsets = [(0, 1), (1, 2)]
        logits = np.array([[0.0, 10.0, 0.0], [5.0, 0.0, 10.0]], dtype=np.float32)
        global_spans = decode_bio_row_per_window(text, offsets, logits, 0.1, labels=labels)
        self.assertEqual([(span["start"], span["end"]) for span in global_spans], [(0, 2)])
        window_spans = decode_bio_row_per_window(
            text,
            offsets,
            logits,
            0.1,
            labels=labels,
            window_starts=[0, 1, 2],
            special=[False, False],
        )
        self.assertEqual(window_spans, [])

    def test_normalize_emoji_and_cjk_whitespace_mode(self):
        from pii_mask_norm import (
            bridge_stripped_flags,
            bridge_zero_width_flags,
            is_stripped_noise_char,
            normalize_text_with_map,
        )

        original = "😀電話 9123👨‍👩‍👧‍👦4567❤️ 👍🏽 我 個 手 機"
        normalized, mapping = normalize_text_with_map(original, "nfkc_zw_ws_emoji")
        self.assertEqual(normalized, "電話 91234567 我個手機")
        starts = [span[0] for span in mapping]
        self.assertEqual(starts, sorted(starts))
        for start, end in mapping:
            self.assertTrue(0 <= start < end <= len(original))
        for raw in ("👨‍👩‍👧‍👦", "👍🏽", "❤️", "😀👍🎉"):
            self.assertEqual(
                normalize_text_with_map(raw, "nfkc_zw_ws_emoji"), ("", [])
            )
        self.assertEqual(
            normalize_text_with_map("😀電話9😀1", "nfkc_zw_ws_emoji"),
            ("電話91", [(1, 2), (2, 3), (3, 4), (5, 6)]),
        )
        self.assertEqual(
            normalize_text_with_map("我 個 手 機", "nfkc_zw_ws_emoji")[0],
            "我個手機",
        )
        self.assertEqual(
            normalize_text_with_map("你 好， 嗎 ？", "nfkc_zw_ws_emoji")[0],
            "你好,嗎?",
        )
        for text in ("hello world 123", "電話 9876 5432"):
            self.assertEqual(
                normalize_text_with_map(text, "nfkc_zw_ws_emoji")[0], text
            )
        self.assertEqual(
            normalize_text_with_map("😀a\u200bb", "nfkc_zw_ws")[0], "😀ab"
        )
        self.assertTrue(is_stripped_noise_char("\u200b"))
        self.assertTrue(is_stripped_noise_char("😀"))
        self.assertTrue(is_stripped_noise_char("\ufe0f"))
        self.assertFalse(is_stripped_noise_char("A"))
        self.assertEqual(
            bridge_stripped_flags(
                "9😀👍🏽1", [True, False, False, False, True], include_emoji=True
            ),
            [True, True, True, True, True],
        )
        self.assertEqual(
            bridge_stripped_flags("9😀1", [True, False, True]), [True, False, True]
        )
        self.assertEqual(
            bridge_zero_width_flags("a\u200b\u200cb", [True, False, False, True]),
            [True, True, True, True],
        )

    def test_normalize_preserves_spaces_around_ascii_punctuation(self):
        from pii_mask_norm import normalize_text_with_map

        for text in ("Hi! (there)", "See (a) (b)"):
            with self.subTest(text=text):
                normalized, mapping = normalize_text_with_map(
                    text, "nfkc_zw_ws_emoji"
                )
                self.assertEqual(normalized, text)
                self.assertEqual(
                    mapping, [(index, index + 1) for index in range(len(text))]
                )

    def test_decode_bridges_cjk_interior_whitespace_and_finalize_keeps_span(self):
        import numpy as np

        from pii_mask_head import decode_bio_row_per_window
        from pii_mask_norm import bridge_unmapped_flags, normalize_text_with_map

        original = "香 港 仔"
        self.assertEqual(
            bridge_unmapped_flags(
                original,
                [True, False, True, False, True],
                [(0, 1), (2, 3), (4, 5)],
            ),
            [True, True, True, True, True],
        )
        for original in ("香 港 仔", "陳 大文"):
            with self.subTest(original=original):
                normalized, norm_map = normalize_text_with_map(
                    original, "nfkc_zw_ws_emoji"
                )
                offsets = [(index, index + 1) for index in range(len(normalized))]
                logits = np.tile(
                    np.array([[-5.0, 5.0, -5.0]], dtype=np.float32),
                    (len(normalized), 1),
                )
                logits[1:] = np.array([-5.0, -5.0, 5.0], dtype=np.float32)
                spans = decode_bio_row_per_window(
                    original,
                    offsets,
                    logits,
                    0.1,
                    labels=["O", "B-X", "I-X"],
                    norm_map=norm_map,
                    norm_len=len(normalized),
                    norm_text=normalized,
                    normalization="nfkc_zw_ws_emoji",
                )
                self.assertEqual(
                    spans,
                    [{"start": 0, "end": len(original), "label": "model"}],
                )
                final_spans = serve._finalize_mask_spans(original, spans)
                self.assertEqual(
                    _covered(original, final_spans),
                    original,
                )
                self.assertEqual(
                    [(span["start"], span["end"]) for span in final_spans],
                    [(0, len(original))],
                )

    def test_emoji_normalization_roundtrips_utf16_spans_inside_and_before_pii(self):
        import numpy as np

        from pii_mask_head import decode_bio_row_per_window
        from pii_mask_norm import normalize_text_with_map, to_utf16_spans

        original = "😀電話9123😀4567"
        normalized, norm_map = normalize_text_with_map(original, "nfkc_zw_ws_emoji")
        self.assertEqual(normalized, "電話91234567")
        offsets = [(index, index + 1) for index in range(len(normalized))]
        logits = np.tile(
            np.array([[-5.0, 5.0, -5.0]], dtype=np.float32),
            (len(normalized), 1),
        )
        logits[1:] = np.array([-5.0, -5.0, 5.0], dtype=np.float32)
        spans = decode_bio_row_per_window(
            original,
            offsets,
            logits,
            0.1,
            labels=["O", "B-X", "I-X"],
            norm_map=norm_map,
            norm_len=len(normalized),
            norm_text=normalized,
            normalization="nfkc_zw_ws_emoji",
        )
        self.assertEqual(spans, [{"start": 1, "end": 12, "label": "model"}])
        utf16 = to_utf16_spans(original, spans)
        self.assertEqual(
            [(span["start"], span["end"]) for span in utf16], [(2, 14)]
        )
        data = original.encode("utf-16-le")
        self.assertEqual(
            data[2 * 2 : 2 * 14].decode("utf-16-le"), "電話9123😀4567"
        )

    def test_emoji_only_message_returns_empty_spans_without_truncation(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead

        safe_text, normalized, norm_map = serve._bio_normalize_text(
            "😀👍🎉", "nfkc_zw_ws_emoji"
        )
        self.assertEqual(safe_text, "😀👍🎉")
        self.assertEqual(normalized, "")
        self.assertEqual(norm_map, [])
        self.assertFalse(
            serve.mask_coverage_truncated(normalized, [], tokenizer=None)
        )
        head = TypedBioLinearHead(
            np.zeros((3, 4), dtype=np.float32),
            np.zeros((3,), dtype=np.float32),
            ["O", "B-X", "I-X"],
            normalization="nfkc_zw_ws_emoji",
        )

        class FailTokenizer:
            pad_token_id = 0

            def encode_windows(self, *_args, **_kwargs):
                raise AssertionError("empty normalized text must not be tokenized")

        with (
            patch.dict(os.environ, {"JEVLIKE_CONTEXT_TOKENS": ""}),
            patch.multiple(
                serve,
                _MASK_HEAD=head,
                _ENCODER=object(),
                _TOKENIZER=FailTokenizer(),
                _DEVICE="cpu",
                _MASK_CFG={},
                _MASK_THRESHOLD=0.1,
            ),
        ):
            self.assertEqual(
                serve._model_mask_spans_batch_bio_onnx(["😀👍🎉"]), [[]]
            )

    def test_center_logit_window_fusion_overrides_noisy_edges_and_keeps_true_ends(self):
        import numpy as np

        from pii_mask_head import decode_bio_row_per_window

        labels = ["O", "B-X", "I-X"]

        def window(offsets, classes):
            logits = []
            for cls in classes:
                row = [-5.0, -5.0, -5.0]
                row[cls] = 5.0
                logits.append(row)
            return offsets, np.asarray(logits, dtype=np.float32)

        text = "abcdefghijk"
        windows = [
            window(
                [(index, index + 1) for index in range(3)],
                [1, 2, 0],
            ),
            window(
                [(index, index + 1) for index in range(3, 9)],
                [1, 2, 0, 0, 0, 0],
            ),
            window(
                [(index, index + 1) for index in range(2, 11)],
                [0, 0, 0, 0, 0, 0, 0, 1, 2],
            ),
        ]
        offsets = []
        logits_parts = []
        boundaries = [0]
        for window_offsets, window_logits in windows:
            offsets.extend(window_offsets)
            logits_parts.append(window_logits)
            boundaries.append(boundaries[-1] + len(window_offsets))
        logits = np.concatenate(logits_parts, axis=0)
        union_spans = decode_bio_row_per_window(
            text,
            offsets,
            logits,
            0.1,
            labels=labels,
            window_starts=boundaries,
            special=[False] * len(offsets),
            window_fusion="union",
        )
        self.assertEqual(
            [(span["start"], span["end"]) for span in union_spans],
            [(0, 2), (3, 5), (9, 11)],
        )
        fused_spans = decode_bio_row_per_window(
            text,
            offsets,
            logits,
            0.1,
            labels=labels,
            window_starts=boundaries,
            special=[False] * len(offsets),
            window_fusion="center_logit",
        )
        self.assertEqual(
            [(span["start"], span["end"]) for span in fused_spans],
            [(0, 2), (9, 11)],
        )
        with self.assertRaises(ValueError):
            decode_bio_row_per_window(
                text,
                offsets,
                logits,
                0.1,
                labels=labels,
                window_fusion="unknown",
            )

    def test_window_fusion_and_normalization_config_and_env_overrides(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead

        weight = np.zeros((3, 4), dtype=np.float32)
        bias = np.zeros((3,), dtype=np.float32)
        labels = ["O", "B-X", "I-X"]
        state = {"linear.weight": weight, "linear.bias": bias}
        clear_env = {
            "JEVLIKE_MASK_NORMALIZATION": "",
            "JEVLIKE_WINDOW_FUSION": "",
        }
        with patch.dict(os.environ, clear_env):
            head = TypedBioLinearHead.from_state_dict(
                state,
                {
                    "labels": labels,
                    "normalization": "nfkc_zw_ws_emoji",
                    "window_fusion": "center_logit",
                },
            )
            self.assertEqual(head.normalization, "nfkc_zw_ws_emoji")
            self.assertEqual(head.window_fusion, "center_logit")
            default_head = TypedBioLinearHead.from_state_dict(
                state, {"labels": labels}
            )
            self.assertEqual(default_head.normalization, "none")
            self.assertEqual(default_head.window_fusion, "union")
            with patch.dict(
                os.environ,
                {
                    "JEVLIKE_MASK_NORMALIZATION": "nfkc_zw_ws",
                    "JEVLIKE_WINDOW_FUSION": "center_logit",
                },
            ):
                env_head = TypedBioLinearHead.from_state_dict(
                    state, {"labels": labels}
                )
                self.assertEqual(env_head.normalization, "nfkc_zw_ws")
                self.assertEqual(env_head.window_fusion, "center_logit")
            with self.assertRaises(ValueError):
                TypedBioLinearHead(weight, bias, labels, window_fusion="bogus")

    def test_serve_env_overrides_and_decode_plumbing(self):
        import numpy as np

        from pii_mask_head import TypedBioLinearHead

        class Head:
            normalization = "nfkc_zw_ws"
            window_fusion = "union"

        with patch.dict(
            os.environ,
            {
                "JEVLIKE_MASK_NORMALIZATION": "",
                "JEVLIKE_WINDOW_FUSION": "",
                "JEVLIKE_CONTEXT_TOKENS": "",
            },
        ):
            self.assertEqual(serve.resolve_bio_normalization(Head), "nfkc_zw_ws")
            self.assertEqual(serve.resolve_bio_window_fusion(Head), "union")
            saved_cfg = serve._MASK_CFG
            try:
                serve._MASK_CFG = {"context_tokens": 64}
                self.assertEqual(serve.resolve_mask_context_tokens(), 64)
            finally:
                serve._MASK_CFG = saved_cfg
            with patch.dict(
                os.environ,
                {
                    "JEVLIKE_MASK_NORMALIZATION": "nfkc_zw_ws_emoji",
                    "JEVLIKE_WINDOW_FUSION": "center_logit",
                    "JEVLIKE_CONTEXT_TOKENS": "32",
                },
            ):
                self.assertEqual(
                    serve.resolve_bio_normalization(Head), "nfkc_zw_ws_emoji"
                )
                self.assertEqual(
                    serve.resolve_bio_window_fusion(Head), "center_logit"
                )
                self.assertEqual(serve.resolve_mask_context_tokens(), 32)
            with patch.dict(
                os.environ,
                {
                    "JEVLIKE_MASK_NORMALIZATION": "bogus",
                    "JEVLIKE_WINDOW_FUSION": "bogus",
                },
            ):
                with self.assertRaises(ValueError):
                    serve.resolve_bio_normalization(Head)
                with self.assertRaises(ValueError):
                    serve.resolve_bio_window_fusion(Head)

        head = TypedBioLinearHead(
            np.zeros((3, 4), dtype=np.float32),
            np.zeros((3,), dtype=np.float32),
            ["O", "B-X", "I-X"],
            normalization="nfkc_zw_ws_emoji",
            window_fusion="center_logit",
        )
        captured = {}

        def fake_decode(*_args, **kwargs):
            captured.update(kwargs)
            return []

        with (
            patch.dict(
                os.environ,
                {
                    "JEVLIKE_MASK_NORMALIZATION": "",
                    "JEVLIKE_WINDOW_FUSION": "",
                },
            ),
            patch("pii_mask_head.decode_bio_row_per_window", side_effect=fake_decode),
        ):
            serve._decode_bio_prepared(
                [
                    {
                        "safe_text": "a😀b",
                        "normalized_text": "ab",
                        "norm_map": [(0, 1), (2, 3)],
                        "first_window": 0,
                        "window_count": 1,
                    }
                ],
                [{"offsets": [(0, 1), (1, 2)]}],
                [np.zeros((2, 3), dtype=np.float32)],
                head,
            )
        self.assertEqual(captured["normalization"], "nfkc_zw_ws_emoji")
        self.assertEqual(captured["window_fusion"], "center_logit")


def _save_tiny_bio_checkpoint(
    root: Path,
    *,
    hidden_size: int = 8,
    feature_layers: int = 2,
    feature_mode: str = "concat",
    temperature=1.0,
    context_tokens: int = 12,
    mask_threshold: float = 0.05,
    labels=("O", "B-X", "I-X"),
    seed: int = 13,
):
    import torch

    enc_dir, _attention_ckpt = _save_tiny_bert_and_checkpoint(
        root / "model",
        hidden_size=hidden_size,
        rank=2,
        context_tokens=context_tokens,
        seed=seed,
    )
    input_dim = hidden_size * feature_layers if feature_mode == "concat" else hidden_size
    generator = torch.Generator().manual_seed(seed)
    weight = torch.randn(len(labels), input_dim, generator=generator) * 0.2
    bias = torch.tensor([-2.0 if label == "O" else 2.0 for label in labels], dtype=torch.float32)
    config = {
        "task": "pii_mask",
        "head_type": "typed_bio_linear_viterbi",
        "feature_mode": feature_mode,
        "feature_layers": feature_layers,
        "layers": feature_layers,
        "input_dim": input_dim,
        "labels": list(labels),
        "normalization": "nfkc_zw_ws",
        "threshold_semantics": "force_o_below",
        "temperature": temperature,
        "mask_threshold": mask_threshold,
        "context_tokens": context_tokens,
        "per_window_decode": True,
        "hf_model": str(enc_dir),
    }
    ckpt = root / f"bio-{feature_mode}.pt"
    torch.save(
        {
            "task": "pii_mask",
            "head_type": "typed_bio_linear_viterbi",
            "config": config,
            "state_dict": {
                "linear.weight": weight,
                "linear.bias": bias,
            },
        },
        ckpt,
    )
    return enc_dir, ckpt


class TypedBioOnnxExportAndServeTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
            import torch  # noqa: F401
        except ImportError:
            self.skipTest("numpy or torch is not installed")

    def test_attention_head_detection_defaults_stay_unchanged(self):
        self.assertFalse(serve._is_typed_bio_config({"task": "pii_mask", "rank": 4}))
        self.assertEqual(
            serve._bio_encoder_feature_settings({"task": "pii_mask", "rank": 4}),
            ("last", 0),
        )
        self.assertFalse(serve._is_typed_bio_config({}))

    def test_export_head_typed_bio_metadata_roundtrip(self):
        import importlib.util

        import numpy as np
        import torch

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_bio_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            checkpoint = root / "bio.pt"
            weight = torch.arange(24, dtype=torch.float32).reshape(3, 8) / 100
            bias = torch.tensor([0.1, -0.2, 0.3], dtype=torch.float32)
            config = {
                "task": "pii_mask",
                "head_type": "typed_bio_linear_viterbi",
                "feature_mode": "concat",
                "feature_layers": 2,
                "layers": 2,
                "input_dim": 8,
                "labels": ["O", "B-X", "I-X"],
                "normalization": "nfkc_zw_ws",
                "threshold_semantics": "force_o_below",
                "temperature": [1.2, 0.8, 1.0],
                "mask_threshold": 0.05,
                "context_tokens": 12,
                "per_window_decode": True,
                "hf_model": "tiny/encoder",
            }
            torch.save(
                {
                    "task": "pii_mask",
                    "head_type": "typed_bio_linear_viterbi",
                    "config": config,
                    "state_dict": {"linear.weight": weight, "linear.bias": bias},
                },
                checkpoint,
            )
            _payload, loaded_config, head_state = exporter.validate_checkpoint(checkpoint)
            self.assertEqual(loaded_config["head_type"], "typed_bio_linear_viterbi")
            self.assertIn("linear.weight", head_state)
            cache = root / "cache"
            npz_path, json_path, exported = exporter.export_head(
                cache, checkpoint, loaded_config, head_state
            )
            self.assertTrue(exported)
            with np.load(npz_path) as arrays:
                self.assertEqual(set(arrays.files), {"weight", "bias"})
                np.testing.assert_array_equal(arrays["weight"], weight.numpy())
                np.testing.assert_array_equal(arrays["bias"], bias.numpy())
            meta = json.loads(json_path.read_text(encoding="utf-8"))
            self.assertEqual(meta["format_version"], 1)
            self.assertEqual(meta["head_type"], "typed_bio_linear_viterbi")
            self.assertEqual(meta["hidden_size"], 4)
            self.assertEqual(meta["input_dim"], 8)
            self.assertEqual(meta["feature_mode"], "concat")
            self.assertEqual(meta["feature_layers"], 2)
            self.assertEqual(meta["labels"], ["O", "B-X", "I-X"])
            self.assertEqual(meta["temperature"], [1.2, 0.8, 1.0])
            self.assertEqual(meta["threshold_semantics"], "force_o_below")
            self.assertEqual(meta["config"], loaded_config)
            _npz2, _json2, exported2 = exporter.export_head(
                cache, checkpoint, loaded_config, head_state
            )
            self.assertFalse(exported2)
            _npz3, _json3, exported3 = exporter.export_head(
                cache, checkpoint, loaded_config, head_state, force=True
            )
            self.assertTrue(exported3)

    def test_load_onnx_runtime_reads_typed_bio_metadata(self):
        import types

        import numpy as np

        class FakeOutput:
            def __init__(self, name):
                self.name = name
                self.shape = ("batch", "seq", 4)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                pass

            def get_outputs(self):
                return [
                    FakeOutput("hidden_state_0"),
                    FakeOutput("hidden_state_1"),
                ]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession

        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-checkpoint")
                cache = root / "onnx-cache"
                encoder_id = "stub/encoder"
                enc_dir = serve._encoder_cache_dir(cache, encoder_id)
                enc_dir.mkdir(parents=True, exist_ok=True)
                (enc_dir / "encoder.onnx").write_bytes(b"onnx")
                (enc_dir / "encoder.onnx.data").write_bytes(b"data")
                (enc_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
                (enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "encoder_id": encoder_id,
                            "hidden_size": 4,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "pad_token_id": 0,
                            "padding_side": "right",
                        }
                    ),
                    encoding="utf-8",
                )
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                np.savez(
                    head_npz,
                    weight=np.zeros((3, 8), dtype=np.float32),
                    bias=np.zeros((3,), dtype=np.float32),
                )
                config = {
                    "task": "pii_mask",
                    "head_type": "typed_bio_linear_viterbi",
                    "feature_mode": "concat",
                    "feature_layers": 2,
                    "input_dim": 8,
                    "labels": ["O", "B-X", "I-X"],
                    "normalization": "nfkc_zw_ws",
                    "threshold_semantics": "force_o_below",
                    "temperature": [1.2, 0.8, 1.0],
                    "mask_threshold": 0.05,
                    "context_tokens": 12,
                }
                head_json.write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "head_type": "typed_bio_linear_viterbi",
                            "hidden_size": 4,
                            "input_dim": 8,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "config": config,
                        }
                    ),
                    encoding="utf-8",
                )
                from pii_mask_head import TypedBioLinearHead

                with (
                    patch.dict(
                        os.environ,
                        {"JEVLIKE_ONNX_CACHE_DIR": str(cache), "JEVLIKE_ENCODER": encoder_id},
                    ),
                    patch.object(serve, "_onnx_encoder_cache_valid", return_value=True),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=object()),
                ):
                    runtime = serve._load_onnx_runtime(ckpt, 1)
                self.assertIsInstance(runtime["head"], TypedBioLinearHead)
                self.assertEqual(runtime["head"].feature_mode, "concat")
                self.assertEqual(runtime["head"].feature_layers, 2)
                self.assertEqual(runtime["head"].labels, ["O", "B-X", "I-X"])
                self.assertEqual(runtime["temperature"], [1.2, 0.8, 1.0])
                self.assertEqual(runtime["threshold"], 0.05)
                self.assertEqual(
                    runtime["encoder"].output_names,
                    ["hidden_state_0", "hidden_state_1"],
                )
                self.assertEqual(runtime["encoder"].feature_mode, "concat")
                self.assertEqual(
                    serve._bio_encoder_feature_settings(
                        {"head_type": "typed_bio_linear_viterbi", "layers": 2, "input_dim": 8},
                        enc_dir,
                    ),
                    ("concat", 2),
                )
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort

    def test_exported_typed_bio_onnx_matches_torch_for_last_and_concat(self):
        try:
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        from pii_mask_head import TypedBioLinearHead

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                rows = [
                    "電話91234567",
                    "",
                    "😀 驗證碼123456",
                    "普通訊息" * 5 + "電話91234567",
                    "a\u200bb",
                ]
                for feature_mode, temperature in (
                    ("concat", [1.1, 0.9, 1.0]),
                    ("last", 1.25),
                ):
                    with self.subTest(feature_mode=feature_mode):
                        enc_dir, ckpt = _save_tiny_bio_checkpoint(
                            root / feature_mode,
                            feature_mode=feature_mode,
                            temperature=temperature,
                        )
                        cache = root / f"cache-{feature_mode}"
                        base_env = {
                            "JEVLIKE_MASK_CKPT": str(ckpt),
                            "JEVLIKE_ENCODER": str(enc_dir),
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_DEVICE": "cpu",
                        }
                        with patch.dict(
                            os.environ, dict(base_env, JEVLIKE_BACKEND="torch")
                        ):
                            serve.load_runtime()
                            self.assertEqual(serve._BACKEND, "torch")
                            self.assertIsInstance(serve._MASK_HEAD, TypedBioLinearHead)
                            torch_spans = serve.model_mask_spans_batch(rows)
                            self.assertEqual(serve._MASK_TEMPERATURE, temperature)
                        with patch.dict(
                            os.environ, dict(base_env, JEVLIKE_BACKEND="onnx")
                        ):
                            serve.load_runtime()
                            self.assertEqual(serve._BACKEND, "onnx")
                            self.assertIsInstance(serve._MASK_HEAD, TypedBioLinearHead)
                            self.assertIsInstance(serve._ENCODER, serve._OnnxEncoderAdapter)
                            onnx_spans = serve.model_mask_spans_batch(rows)
                            single_spans = [serve.model_mask_spans(row) for row in rows]
                        self.assertEqual(onnx_spans, torch_spans)
                        self.assertEqual(single_spans, torch_spans)
                        self.assertEqual(onnx_spans[1], [])
                        self.assertTrue(any(onnx_spans))
                        if feature_mode == "concat":
                            meta = json.loads(
                                (serve._encoder_cache_dir(cache, str(enc_dir)) / "tokenizer_meta.json").read_text(
                                    encoding="utf-8"
                                )
                            )
                            self.assertEqual(meta["feature_mode"], "concat")
                            self.assertEqual(meta["feature_layers"], 2)
        finally:
            _restore_serve_globals(saved)

    def test_pullfrog_review_regressions(self):
        import numpy as np

        from pii_mask_head import (
            BIO_LABELS,
            TypedBioLinearHead,
            decode_bio_row_per_window,
            resolve_bio_feature_mode,
        )
        from pii_mask_norm import normalize_text_with_map

        classes = len(BIO_LABELS)
        hidden = 4
        layers = 2
        width = hidden * layers
        weight = np.zeros((classes, width), dtype=np.float32)
        bias = np.zeros((classes,), dtype=np.float32)
        state = {"linear.weight": weight, "linear.bias": bias}

        # 1. Shared feature-mode resolution across input_dim-only, hidden_dim-only, and "auto".
        for cfg in (
            {"layers": layers, "input_dim": width},
            {"layers": layers, "hidden_dim": hidden},
            {"layers": layers, "feature_mode": "auto"},
        ):
            self.assertEqual(
                resolve_bio_feature_mode(cfg, input_dim=width, hidden_dim=hidden),
                ("concat", layers, hidden),
            )
            head = TypedBioLinearHead.from_state_dict(state, cfg, hidden_dim=hidden)
            self.assertEqual(head.feature_mode, "concat")
            self.assertEqual(head.hidden_dim, hidden)
            self.assertEqual(head.feature_layers, layers)
        head_auto = TypedBioLinearHead(
            weight,
            bias,
            feature_mode="auto",
            feature_layers=layers,
            hidden_dim=hidden,
        )
        self.assertEqual(head_auto.feature_mode, "concat")
        with self.assertRaises(ValueError):
            resolve_bio_feature_mode({"feature_mode": "bogus"}, input_dim=width, hidden_dim=hidden)

        # 2. temperature: null defaults to 1.0 (matching AttentionHead).
        head_null_temp = TypedBioLinearHead.from_state_dict(
            state, {"layers": layers, "input_dim": width, "temperature": None}, hidden_dim=hidden
        )
        self.assertEqual(head_null_temp.temperature, 1.0)

        # 3. Lure clearing runs on normalized text so fullwidth / zero-width lures stay unmasked.
        for raw, norm_word in (("ＦＰＳ轉賬", "FPS"), ("驗\u200b證碼通知", "驗證碼")):
            norm_text, norm_map = normalize_text_with_map(raw, "nfkc_zw_ws")
            idx = norm_text.index(norm_word)
            offsets = [(idx, idx + len(norm_word))]
            logits = np.full((1, classes), -10.0, dtype=np.float32)
            logits[0, BIO_LABELS.index("B-OTP")] = 10.0
            spans = decode_bio_row_per_window(
                raw,
                offsets,
                logits,
                0.05,
                labels=BIO_LABELS,
                norm_map=norm_map,
                norm_len=len(norm_map),
                norm_text=norm_text,
            )
            self.assertEqual(spans, [], f"expected lure {raw!r} to be cleared")

        # 4. per_window_decode: false passes window_starts=None in _decode_bio_prepared.
        head_flat = TypedBioLinearHead(
            weight,
            bias,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=width,
            per_window_decode=False,
        )
        captured = {}

        def fake_decode(*args, **kwargs):
            captured["window_starts"] = kwargs.get("window_starts")
            captured["norm_text"] = kwargs.get("norm_text")
            return []

        saved = _save_serve_globals()
        try:
            serve._MASK_THRESHOLD = 0.05
            with patch("pii_mask_head.decode_bio_row_per_window", side_effect=fake_decode):
                serve._decode_bio_prepared(
                    [
                        {
                            "safe_text": "hello",
                            "normalized_text": "hello",
                            "norm_map": [(i, i + 1) for i in range(5)],
                            "first_window": 0,
                            "window_count": 2,
                        }
                    ],
                    [{"offsets": [(0, 2)]}, {"offsets": [(2, 5)]}],
                    [np.zeros((1, classes), dtype=np.float32), np.zeros((1, classes), dtype=np.float32)],
                    head_flat,
                )
        finally:
            _restore_serve_globals(saved)
        self.assertIsNone(captured["window_starts"])
        self.assertEqual(captured["norm_text"], "hello")

        # 5. ONNX cache mode helper uses head_meta fields when config omits input_dim/feature_mode.
        cfg_hidden_only = {"head_type": "typed_bio_linear_viterbi", "hidden_dim": hidden, "layers": layers}
        head_meta_concat = {
            "head_type": "typed_bio_linear_viterbi",
            "feature_mode": "concat",
            "feature_layers": layers,
            "input_dim": width,
            "hidden_size": hidden,
        }
        self.assertEqual(
            serve._bio_encoder_feature_settings(cfg_hidden_only, head_meta=head_meta_concat),
            ("concat", layers),
        )
        # Even without feature_mode in head_meta, input_dim + hidden_size resolves concat.
        head_meta_width_only = {
            "head_type": "typed_bio_linear_viterbi",
            "input_dim": width,
            "hidden_size": hidden,
        }
        self.assertEqual(
            serve._bio_encoder_feature_settings(cfg_hidden_only, head_meta=head_meta_width_only),
            ("concat", layers),
        )




def _torch_normalized_features(raw, layers: int, hidden: int, mode: str, eps: float = 1e-5):
    import torch
    import torch.nn.functional as F

    tensor = torch.as_tensor(raw, dtype=torch.float32)
    if mode == "last":
        return F.layer_norm(tensor[..., -hidden:], (hidden,), eps=eps)
    reshaped = tensor.reshape(*tensor.shape[:-1], layers, hidden)
    return F.layer_norm(reshaped, (hidden,), eps=eps).reshape(
        *tensor.shape[:-1], layers * hidden
    )


def _torch_conv_head_reference(features, head_state, mask=None, eps: float = 1e-5):
    import torch
    import torch.nn.functional as F

    x = torch.as_tensor(features, dtype=torch.float32)
    squeeze = x.ndim == 2
    mask_tensor = None if mask is None else torch.as_tensor(mask, dtype=torch.bool)
    if squeeze:
        x = x.unsqueeze(0)
        if mask_tensor is not None:
            mask_tensor = mask_tensor.unsqueeze(0)
    x = F.layer_norm(x, (x.shape[-1],), head_state["norm.weight"], head_state["norm.bias"], eps)
    hidden = F.gelu(F.linear(x, head_state["proj_in.weight"], head_state["proj_in.bias"]))
    if mask_tensor is not None:
        hidden = hidden * mask_tensor.to(hidden.dtype).unsqueeze(-1)
    conv_weight = head_state["conv.weight"]
    hidden_dim = int(conv_weight.shape[0])
    conv_out = F.conv1d(
        hidden.transpose(1, 2),
        conv_weight,
        head_state["conv.bias"],
        padding=int(conv_weight.shape[-1]) // 2,
        groups=hidden_dim,
    ).transpose(1, 2)
    hidden = hidden + conv_out
    if mask_tensor is not None:
        hidden = hidden * mask_tensor.to(hidden.dtype).unsqueeze(-1)
    logits = F.linear(hidden, head_state["proj_out.weight"], head_state["proj_out.bias"])
    return logits.squeeze(0) if squeeze else logits


def _save_tiny_bio_crf_checkpoint(
    root: Path,
    *,
    head_arch: str = "conv_mlp",
    hidden_size: int = 4,
    feature_layers: int = 2,
    feature_mode: str = "concat",
    head_hidden_dim: int = 5,
    kernel_size: int = 3,
    temperature=1.25,
    mask_threshold: float = 0.25,
    labels=("O", "B-X", "I-X"),
    seed: int = 29,
    lora_state: dict | None = None,
):
    import torch

    enc_dir, _attention_ckpt = _save_tiny_bert_and_checkpoint(
        root / "model",
        hidden_size=hidden_size,
        rank=2,
        context_tokens=12,
        seed=seed,
    )
    count = len(labels)
    input_dim = hidden_size * feature_layers if feature_mode == "concat" else hidden_size
    generator = torch.Generator().manual_seed(seed)
    state = {}
    if head_arch == "linear":
        weight = torch.randn(count, input_dim, generator=generator) * 0.2
        bias = torch.tensor(
            [-2.0 if label == "O" else 2.0 for label in labels], dtype=torch.float32
        )
        state.update({"head.linear.weight": weight, "head.linear.bias": bias})
    else:
        norm = torch.nn.LayerNorm(input_dim)
        proj_in = torch.nn.Linear(input_dim, head_hidden_dim)
        conv = torch.nn.Conv1d(
            head_hidden_dim,
            head_hidden_dim,
            kernel_size=kernel_size,
            padding=kernel_size // 2,
            groups=head_hidden_dim,
        )
        proj_out = torch.nn.Linear(head_hidden_dim, count)
        modules = [norm, proj_in, conv, proj_out]
        with torch.no_grad():
            for module in modules:
                for parameter in module.parameters():
                    if parameter.ndim == 0:
                        continue
                    sample = torch.randn(parameter.shape, generator=generator) * 0.2
                    parameter.copy_(sample)
        state.update(
            {
                "head.norm.weight": norm.weight.detach(),
                "head.norm.bias": norm.bias.detach(),
                "head.proj_in.weight": proj_in.weight.detach(),
                "head.proj_in.bias": proj_in.bias.detach(),
                "head.conv.weight": conv.weight.detach(),
                "head.conv.bias": conv.bias.detach(),
                "head.proj_out.weight": proj_out.weight.detach(),
                "head.proj_out.bias": proj_out.bias.detach(),
            }
        )
    allowed = torch.zeros(count, count, dtype=torch.bool)
    start_allowed = torch.ones(count, dtype=torch.bool)
    for prev_index, prev_label in enumerate(labels):
        for next_index, next_label in enumerate(labels):
            if next_label.startswith("I-"):
                span_type = next_label[2:]
                allowed[prev_index, next_index] = prev_label in (
                    f"B-{span_type}",
                    f"I-{span_type}",
                )
            else:
                allowed[prev_index, next_index] = True
    for index, label in enumerate(labels):
        if label.startswith("I-"):
            start_allowed[index] = False
    transitions = torch.randn(count, count, generator=generator) * 0.3
    start_transitions = torch.randn(count, generator=generator) * 0.3
    end_transitions = torch.randn(count, generator=generator) * 0.3
    state.update(
        {
            "crf.transitions": transitions,
            "crf.start_transitions": start_transitions,
            "crf.end_transitions": end_transitions,
            "crf.allowed_transitions": allowed,
            "crf.allowed_start": start_allowed,
        }
    )
    config = {
        "task": "pii_mask",
        "head_type": "bio_lora_crf",
        "head_arch": head_arch,
        "num_classes": count,
        "input_dim": input_dim,
        "head_hidden_dim": head_hidden_dim,
        "head_dropout": 0.1,
        "head_kernel_size": kernel_size,
        "head_layer_norm_eps": 1e-5,
        "feature_mode": feature_mode,
        "feature_layers": feature_layers,
        "feature_layer_norm_eps": 1e-5,
        "labels": list(labels),
        "normalization": "nfkc_zw_ws",
        "threshold_semantics": "force_o_below_crf_marginal",
        "temperature": temperature,
        "mask_threshold": mask_threshold,
        "illegal_score": -10000.0,
        "context_tokens": 12,
        "per_window_decode": True,
        "hf_model": str(enc_dir),
    }
    payload = {
        "format": "bio_lora_crf_v1",
        "task": "pii_mask",
        "head_type": "bio_lora_crf",
        "config": config,
        "state_dict": state,
    }
    if lora_state is not None:
        payload["lora_state"] = lora_state
    ckpt = root / f"bio-crf-{head_arch}.pt"
    torch.save(payload, ckpt)
    return enc_dir, ckpt


class TypedBioCrfHeadTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("numpy is not installed")

    def test_emission_head_linear_and_conv_mlp_parity_and_state_extraction(self):
        import numpy as np
        import torch

        from pii_mask_head import TypedBioCrfHead, bio_crf_state_from_checkpoint

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rng = np.random.default_rng(31)
            labels = ["O", "B-X", "I-X"]
            hidden_size = 4
            feature_layers = 2
            input_dim = hidden_size * feature_layers
            raw = rng.normal(size=(2, 5, input_dim)).astype(np.float32)
            mask = np.array([[1, 1, 1, 1, 1], [1, 1, 1, 0, 0]], dtype=bool)

            _enc_linear, linear_ckpt = _save_tiny_bio_crf_checkpoint(
                root / "linear", head_arch="linear", seed=41
            )
            linear_payload = torch.load(linear_ckpt, map_location="cpu", weights_only=True)
            linear_state = bio_crf_state_from_checkpoint(linear_payload)
            self.assertEqual(linear_state["arch"], "linear")
            linear_head = TypedBioCrfHead.from_torch_checkpoint(linear_ckpt)
            linear_hs = {
                key[len("head.") :]: value
                for key, value in linear_payload["state_dict"].items()
                if key.startswith("head.")
            }
            features = _torch_normalized_features(
                raw, feature_layers, hidden_size, "concat"
            )
            expected_linear = (
                features @ linear_hs["linear.weight"].T + linear_hs["linear.bias"]
            ).numpy()
            actual_linear = linear_head.logits(raw)
            self.assertLess(float(np.max(np.abs(actual_linear - expected_linear))), 1e-5)

            _enc_conv, conv_ckpt = _save_tiny_bio_crf_checkpoint(
                root / "conv", head_arch="conv_mlp", seed=43
            )
            conv_payload = torch.load(conv_ckpt, map_location="cpu", weights_only=True)
            conv_state = bio_crf_state_from_checkpoint(conv_payload)
            self.assertEqual(conv_state["arch"], "conv_mlp")
            self.assertEqual(conv_state["head_weights"]["conv_weight"].shape, (5, 3))
            conv_head = TypedBioCrfHead.from_torch_checkpoint(conv_ckpt)
            conv_hs = {
                key[len("head.") :]: value
                for key, value in conv_payload["state_dict"].items()
                if key.startswith("head.")
            }
            expected_conv = _torch_conv_head_reference(features, conv_hs).numpy()
            actual_conv = conv_head.logits(raw)
            self.assertLess(float(np.max(np.abs(actual_conv - expected_conv))), 1e-5)
            expected_masked = _torch_conv_head_reference(
                features, conv_hs, mask=mask
            ).numpy()
            actual_masked = conv_head.logits(raw, mask=mask)
            self.assertLess(
                float(np.max(np.abs(actual_masked - expected_masked))), 1e-5
            )
            self.assertEqual(conv_head.head_arch, "conv_mlp")
            self.assertEqual(conv_head.feature_mode, "concat")
            self.assertEqual(conv_head.feature_layers, feature_layers)
            self.assertEqual(conv_head.hidden_dim, hidden_size)
            self.assertEqual(conv_head.input_dim, input_dim)
            self.assertEqual(conv_head.labels, labels)
            self.assertEqual(conv_head.temperature, 1.25)
            self.assertEqual(conv_head.threshold, 0.25)
            exported = conv_head.export_numpy_state()
            self.assertEqual(exported["conv_weight"].shape, (5, 3))
            self.assertEqual(exported["norm_weight"].shape, (input_dim,))
            self.assertIn("transitions", exported)

    def test_learned_crf_viterbi_illegal_transitions_threshold_and_temperature(self):
        import numpy as np

        from pii_mask_head import (
            TypedBioCrfHead,
            bio_allowed_masks,
            crf_marginal_pii_probs,
            viterbi_decode_crf,
        )

        labels = ["O", "B-X", "I-X", "B-Y", "I-Y"]
        count = len(labels)
        allowed, start_allowed, o_index = bio_allowed_masks(labels)
        self.assertFalse(bool(start_allowed[2]))
        self.assertFalse(bool(allowed[0, 2]))

        transitions = np.zeros((count, count), dtype=np.float32)
        start = np.zeros(count, dtype=np.float32)
        end = np.zeros(count, dtype=np.float32)

        start_emissions = np.zeros((1, count), dtype=np.float32)
        start_emissions[0, 2] = 12.0
        decoded = viterbi_decode_crf(
            start_emissions,
            transitions,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        self.assertNotEqual(decoded[0], 2)
        self.assertEqual(decoded, [0])

        illegal_emissions = np.zeros((2, count), dtype=np.float32)
        illegal_emissions[0, 1] = 10.0
        illegal_emissions[1, 4] = 10.0
        illegal_transitions = transitions.copy()
        illegal_transitions[1, 4] = 100.0
        decoded_illegal = viterbi_decode_crf(
            illegal_emissions,
            illegal_transitions,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
            illegal_score=-10000.0,
        )
        self.assertNotEqual(decoded_illegal[1], 4)
        self.assertTrue(allowed[decoded_illegal[0], decoded_illegal[1]])

        emissions = np.zeros((3, count), dtype=np.float32)
        emissions[0, 1] = 10.0
        emissions[1, 0] = 5.0
        emissions[1, 2] = 5.0
        emissions[2, 0] = 5.0
        emissions[2, 2] = 5.0
        prefer_i = np.zeros((count, count), dtype=np.float32)
        prefer_i[1, 2] = 10.0
        prefer_i[2, 2] = 10.0
        prefer_o = np.zeros((count, count), dtype=np.float32)
        prefer_o[1, 0] = 10.0
        path_i = viterbi_decode_crf(
            emissions,
            prefer_i,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        path_o = viterbi_decode_crf(
            emissions,
            prefer_o,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        self.assertNotEqual(path_i, path_o)
        high = viterbi_decode_crf(
            emissions,
            prefer_i,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        low_temp = viterbi_decode_crf(
            emissions,
            prefer_i,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
            temperature=2.0,
        )
        scaled = viterbi_decode_crf(
            emissions / 2.0,
            prefer_i,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        self.assertEqual(low_temp, scaled)
        self.assertEqual(high, path_i)

        probing = np.zeros((1, count), dtype=np.float32)
        probing[0, 1] = 3.0
        p_pii = crf_marginal_pii_probs(
            probing,
            transitions,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            labels=labels,
            o_index=o_index,
        )
        self.assertGreater(float(p_pii[0]), 0.8)
        self.assertEqual(
            viterbi_decode_crf(
                probing,
                transitions,
                start,
                end,
                allowed_transitions=allowed,
                allowed_start=start_allowed,
                labels=labels,
                o_index=o_index,
                threshold=0.5,
            ),
            [1],
        )
        self.assertEqual(
            viterbi_decode_crf(
                probing,
                transitions,
                start,
                end,
                allowed_transitions=allowed,
                allowed_start=start_allowed,
                labels=labels,
                o_index=o_index,
                threshold=0.99,
            ),
            [0],
        )

        head_cold = TypedBioCrfHead(
            {"arch": "linear", "weight": np.zeros((count, 1)), "bias": np.zeros(count)},
            transitions,
            start,
            end,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=1.0,
            threshold=0.8,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
        )
        head_hot = TypedBioCrfHead(
            {"arch": "linear", "weight": np.zeros((count, 1)), "bias": np.zeros(count)},
            transitions,
            start,
            end,
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            temperature=10.0,
            threshold=0.8,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
        )
        self.assertEqual(head_cold.decode_row(probing), [1])
        self.assertEqual(head_hot.decode_row(probing), [0])
        self.assertEqual(
            head_cold.decode_row(probing, apply_temperature=False),
            head_cold.decode_scaled_row(probing),
        )

    def test_lora_merge_into_encoder_weights(self):
        import numpy as np
        import torch

        from pii_mask_head import apply_lora_state_to_encoder

        class ToyAttention(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.query = torch.nn.Linear(4, 4)

        class ToyLayer(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.attention = torch.nn.Module()
                self.attention.self = ToyAttention()

        class ToyEncoder(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.encoder = torch.nn.Module()
                self.encoder.layer = torch.nn.ModuleList([ToyLayer()])

        model = ToyEncoder()
        target = model.encoder.layer[0].attention.self.query
        with torch.no_grad():
            target.weight.copy_(torch.arange(16, dtype=torch.float32).reshape(4, 4) / 10)
        lora_a = np.array([[0.5, -0.5, 0.0, 0.25], [0.0, 0.5, 0.5, 0.0]], dtype=np.float32)
        lora_b = np.array(
            [[1.0, 0.0], [0.0, 1.0], [0.5, 0.5], [-0.5, 0.25]], dtype=np.float32
        )
        lora_state = {
            "encoder.layer.0.attention.self.query.lora_a": torch.from_numpy(lora_a),
            "encoder.layer.0.attention.self.query.lora_b": torch.from_numpy(lora_b),
        }
        base = target.weight.detach().numpy().copy()
        merged_count = apply_lora_state_to_encoder(
            model, lora_state, {"lora_rank": 2, "lora_alpha": 4.0}
        )
        self.assertEqual(merged_count, 1)
        expected = base + (lora_b @ lora_a) * 2.0
        np.testing.assert_allclose(target.weight.detach().numpy(), expected, atol=1e-6)
        with self.assertRaises(ValueError):
            apply_lora_state_to_encoder(
                model,
                {"encoder.layer.0.attention.self.query.lora_a": torch.from_numpy(lora_a)},
                {"lora_rank": 2, "lora_alpha": 4.0},
            )
        with self.assertRaises(ValueError):
            apply_lora_state_to_encoder(
                model,
                {"encoder.missing.lora_a": torch.from_numpy(lora_a)},
                {"lora_rank": 2, "lora_alpha": 4.0},
            )

    def test_crf_head_normalization_and_window_fusion_config_and_env_overrides(self):
        import torch

        from pii_mask_head import TypedBioCrfHead, bio_crf_state_from_checkpoint

        with tempfile.TemporaryDirectory() as tmp:
            _enc, ckpt = _save_tiny_bio_crf_checkpoint(
                Path(tmp) / "cfg", head_arch="conv_mlp", seed=71
            )
            payload = torch.load(ckpt, map_location="cpu", weights_only=True)
            state = bio_crf_state_from_checkpoint(payload)
            config = dict(
                state["config"],
                normalization="nfkc_zw_ws_emoji",
                window_fusion="center_logit",
            )
            clear_env = {"JEVLIKE_MASK_NORMALIZATION": "", "JEVLIKE_WINDOW_FUSION": ""}
            with patch.dict(os.environ, clear_env):
                head = TypedBioCrfHead.from_state_dict(state, config)
                self.assertEqual(head.normalization, "nfkc_zw_ws_emoji")
                self.assertEqual(head.window_fusion, "center_logit")
                self.assertEqual(
                    serve.resolve_bio_normalization(head), "nfkc_zw_ws_emoji"
                )
                self.assertEqual(
                    serve.resolve_bio_window_fusion(head), "center_logit"
                )
                with patch.dict(
                    os.environ,
                    {
                        "JEVLIKE_MASK_NORMALIZATION": "nfkc_zw_ws",
                        "JEVLIKE_WINDOW_FUSION": "union",
                        "JEVLIKE_CONTEXT_TOKENS": "24",
                    },
                ):
                    env_head = TypedBioCrfHead.from_state_dict(state, config)
                    self.assertEqual(env_head.normalization, "nfkc_zw_ws")
                    self.assertEqual(env_head.window_fusion, "union")
                    self.assertEqual(serve.resolve_mask_context_tokens(), 24)
            with self.assertRaises(ValueError):
                TypedBioCrfHead.from_state_dict(
                    state, {**config, "normalization": "bogus"}
                )
            with self.assertRaises(ValueError):
                TypedBioCrfHead.from_state_dict(
                    state, {**config, "window_fusion": "bogus"}
                )

    def test_conv_mlp_crf_emoji_center_logit_decode_and_finalize_spans(self):
        import numpy as np
        import torch

        from pii_mask_head import TypedBioCrfHead, bio_crf_state_from_checkpoint
        from pii_mask_norm import normalize_text_with_map

        with tempfile.TemporaryDirectory() as tmp:
            _enc, ckpt = _save_tiny_bio_crf_checkpoint(
                Path(tmp) / "e2e", head_arch="conv_mlp", seed=73
            )
            payload = torch.load(ckpt, map_location="cpu", weights_only=True)
            state = bio_crf_state_from_checkpoint(payload)
            config = dict(
                state["config"],
                normalization="nfkc_zw_ws_emoji",
                window_fusion="center_logit",
            )
            with patch.dict(
                os.environ,
                {"JEVLIKE_MASK_NORMALIZATION": "", "JEVLIKE_WINDOW_FUSION": ""},
            ):
                head = TypedBioCrfHead.from_state_dict(state, config)
            self.assertEqual(head.head_arch, "conv_mlp")
            original = "😀付 9788 2210 身份證 A123456(3)😀"
            normalized, norm_map = normalize_text_with_map(
                original, "nfkc_zw_ws_emoji"
            )
            self.assertEqual(normalized, "付 9788 2210 身份證 A123456(3)")
            target = "9788 221"
            start = normalized.index(target)
            end = start + len(target)
            logits = np.full((len(normalized), 3), -8.0, dtype=np.float32)
            logits[:, 0] = 8.0
            logits[start, :] = -8.0
            logits[start, 1] = 12.0
            logits[start + 1 : end, :] = -8.0
            logits[start + 1 : end, 2] = 12.0
            offsets = [(index, index + 1) for index in range(len(normalized))]
            boundaries = [0, len(normalized) // 2, len(normalized)]
            spans = head.decode_spans(
                original,
                offsets,
                logits,
                threshold=0.0,
                window_starts=boundaries,
                norm_map=norm_map,
                norm_len=len(normalized),
                norm_text=normalized,
            )
            self.assertEqual(
                [(original[s["start"] : s["end"]], s["label"]) for s in spans],
                [("9788 221", "model")],
            )
            final_spans = serve._finalize_mask_spans(original, spans)
            raw = original.encode("utf-16-le")
            self.assertEqual(
                [
                    (
                        raw[2 * s["start"] : 2 * s["end"]].decode("utf-16-le"),
                        s["label"],
                    )
                    for s in final_spans
                ],
                [("9788 2210", "model"), ("A123456(3)", "id")],
            )

    def test_threshold_semantics_force_o_below_differs_from_crf_marginal(self):
        import numpy as np

        from pii_mask_head import TypedBioCrfHead, bio_allowed_masks

        labels = ["O", "B-X", "I-X"]
        allowed, start_allowed, _o_index = bio_allowed_masks(labels)
        transitions = np.zeros((3, 3), dtype=np.float32)
        transitions[1, 2] = 5.0
        transitions[1, 1] = 5.0
        transitions[2, 2] = 5.0
        transitions[2, 1] = 5.0
        start = np.zeros(3, dtype=np.float32)
        end = np.zeros(3, dtype=np.float32)
        emissions = np.array(
            [[0.0, 10.0, 0.0], [0.0, -1.0, 0.0]], dtype=np.float32
        )
        weight = np.zeros((3, 1), dtype=np.float32)
        bias = np.zeros(3, dtype=np.float32)

        def make(semantics):
            return TypedBioCrfHead(
                {"arch": "linear", "weight": weight, "bias": bias},
                transitions,
                start,
                end,
                labels,
                feature_mode="last",
                feature_layers=1,
                hidden_dim=1,
                threshold=0.7,
                threshold_semantics=semantics,
                allowed_transitions=allowed,
                allowed_start=start_allowed,
            )

        self.assertEqual(
            make("force_o_below_crf_marginal").decode_scaled_row(emissions), [1, 2]
        )
        self.assertEqual(make("crf_marginal").decode_scaled_row(emissions), [1, 2])
        self.assertEqual(make("force_o_below").decode_scaled_row(emissions), [1, 0])
        with self.assertRaises(ValueError):
            make("bogus")

    def test_crf_decode_bridges_cjk_interior_whitespace_and_finalizes(self):
        import numpy as np

        from pii_mask_head import TypedBioCrfHead, bio_allowed_masks
        from pii_mask_norm import normalize_text_with_map

        labels = ["O", "B-X", "I-X"]
        allowed, start_allowed, _o_index = bio_allowed_masks(labels)
        head = TypedBioCrfHead(
            {
                "arch": "linear",
                "weight": np.zeros((3, 1), dtype=np.float32),
                "bias": np.zeros(3, dtype=np.float32),
            },
            np.zeros((3, 3), dtype=np.float32),
            np.zeros(3, dtype=np.float32),
            np.zeros(3, dtype=np.float32),
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=1,
            threshold=0.0,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
        )
        for original in ("香 港 仔", "陳 大文"):
            with self.subTest(original=original):
                normalized, norm_map = normalize_text_with_map(
                    original, "nfkc_zw_ws_emoji"
                )
                offsets = [(index, index + 1) for index in range(len(normalized))]
                logits = np.full((len(normalized), 3), -5.0, dtype=np.float32)
                logits[:, 1] = 5.0
                spans = head.decode_spans(
                    original,
                    offsets,
                    logits,
                    threshold=0.0,
                    norm_map=norm_map,
                    norm_len=len(normalized),
                    norm_text=normalized,
                    normalization="nfkc_zw_ws_emoji",
                )
                self.assertEqual(
                    spans,
                    [{"start": 0, "end": len(original), "label": "model"}],
                )
                final_spans = serve._finalize_mask_spans(original, spans)
                self.assertEqual(_covered(original, final_spans), original)
                self.assertEqual(
                    [(span["start"], span["end"]) for span in final_spans],
                    [(0, len(original))],
                )

    def test_from_state_dict_auto_feature_mode_reads_encoder_hidden_dim(self):
        import torch

        from pii_mask_head import (
            TypedBioCrfHead,
            bio_crf_state_from_checkpoint,
            resolve_bio_feature_mode,
        )

        with tempfile.TemporaryDirectory() as tmp:
            _enc_dir, ckpt = _save_tiny_bio_crf_checkpoint(
                Path(tmp) / "auto",
                head_arch="conv_mlp",
                hidden_size=4,
                feature_layers=2,
                head_hidden_dim=5,
                seed=79,
            )
            payload = torch.load(ckpt, map_location="cpu", weights_only=True)
            config = dict(payload["config"])
            config.pop("feature_mode", None)
            config["encoder_hidden_dim"] = 4
            payload["config"] = config
            state = bio_crf_state_from_checkpoint(payload)
            head = TypedBioCrfHead.from_state_dict(state)
            self.assertEqual(head.feature_mode, "concat")
            self.assertEqual(head.hidden_dim, 4)
            self.assertEqual(head.feature_layers, 2)
            self.assertEqual(head.input_dim, 8)
            self.assertEqual(head.head_hidden_dim, 5)
            with self.assertRaises(ValueError):
                TypedBioCrfHead.from_state_dict(state, hidden_dim=8)

            legacy_config = dict(config)
            legacy_config.pop("encoder_hidden_dim")
            legacy_config["hidden_dim"] = 4
            legacy_payload = dict(payload)
            legacy_payload["config"] = legacy_config
            legacy_state = bio_crf_state_from_checkpoint(legacy_payload)
            legacy_head = TypedBioCrfHead.from_state_dict(legacy_state)
            self.assertEqual(legacy_head.feature_mode, "concat")
            self.assertEqual(legacy_head.hidden_dim, 4)
            self.assertEqual(
                resolve_bio_feature_mode(
                    {"layers": 2, "encoder_hidden_dim": 4, "input_dim": 8}
                ),
                ("concat", 2, 4),
            )
            with self.assertRaises(ValueError):
                resolve_bio_feature_mode(
                    {
                        "layers": 2,
                        "encoder_hidden_dim": 4,
                        "hidden_dim": 8,
                        "input_dim": 8,
                    }
                )


class TypedBioCrfOnnxExportAndServeTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
            import torch  # noqa: F401
        except ImportError:
            self.skipTest("numpy or torch is not installed")

    def test_checkpoint_state_extraction_and_export_head_roundtrip(self):
        import importlib.util

        import numpy as np
        import torch

        from pii_mask_head import (
            BIO_CRF_HEAD_TYPE,
            TypedBioCrfHead,
            bio_crf_state_from_checkpoint,
        )

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_crf_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for head_arch in ("linear", "conv_mlp"):
                with self.subTest(head_arch=head_arch):
                    _enc, ckpt = _save_tiny_bio_crf_checkpoint(
                        root / head_arch, head_arch=head_arch, seed=37
                    )
                    payload = torch.load(ckpt, map_location="cpu", weights_only=True)
                    extracted = bio_crf_state_from_checkpoint(payload)
                    self.assertEqual(extracted["arch"], head_arch)
                    self.assertEqual(extracted["config"]["task"], "pii_mask")
                    self.assertEqual(extracted["transitions"].shape, (3, 3))
                    self.assertEqual(extracted["start_transitions"].shape, (3,))
                    self.assertEqual(extracted["end_transitions"].shape, (3,))
                    head = TypedBioCrfHead.from_state_dict(extracted)
                    self.assertEqual(head.head_arch, head_arch)
                    _p, loaded_config, head_state = exporter.validate_checkpoint(ckpt)
                    self.assertTrue(exporter._is_bio_crf_config(loaded_config))
                    cache = root / f"cache-{head_arch}"
                    npz_path, json_path, exported = exporter.export_head(
                        cache, ckpt, loaded_config, head_state
                    )
                    self.assertTrue(exported)
                    with np.load(npz_path) as arrays:
                        self.assertIn("transitions", arrays.files)
                        self.assertIn("start_transitions", arrays.files)
                        self.assertIn("end_transitions", arrays.files)
                        self.assertIn("allowed_transitions", arrays.files)
                        if head_arch == "linear":
                            self.assertIn("weight", arrays.files)
                            self.assertIn("bias", arrays.files)
                        else:
                            self.assertEqual(arrays["conv_weight"].shape, (5, 3))
                            self.assertIn("proj_in_weight", arrays.files)
                    meta = json.loads(json_path.read_text(encoding="utf-8"))
                    self.assertEqual(meta["format_version"], 1)
                    self.assertEqual(meta["head_type"], BIO_CRF_HEAD_TYPE)
                    self.assertEqual(meta["head_arch"], head_arch)
                    self.assertEqual(meta["labels"], ["O", "B-X", "I-X"])
                    self.assertEqual(meta["temperature"], 1.25)
                    self.assertEqual(meta["threshold"], 0.25)
                    self.assertEqual(meta["hidden_size"], 4)
                    self.assertEqual(meta["input_dim"], 8)
                    self.assertEqual(meta["feature_mode"], "concat")
                    self.assertEqual(meta["feature_layers"], 2)
                    self.assertEqual(meta["normalization"], head.normalization)
                    self.assertEqual(meta["window_fusion"], head.window_fusion)
                    _npz2, _json2, exported2 = exporter.export_head(
                        cache, ckpt, loaded_config, head_state
                    )
                    self.assertFalse(exported2)
                    _npz3, _json3, exported3 = exporter.export_head(
                        cache, ckpt, loaded_config, head_state, force=True
                    )
                    self.assertTrue(exported3)

    def test_load_onnx_runtime_reads_bio_crf_cache_without_torch(self):
        import builtins
        import types

        import numpy as np

        class FakeOutput:
            def __init__(self, name):
                self.name = name
                self.shape = ("batch", "seq", 4)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                self.session = True

            def get_outputs(self):
                return [
                    FakeOutput("hidden_state_0"),
                    FakeOutput("hidden_state_1"),
                ]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession

        from pii_mask_head import (
            BIO_CRF_HEAD_TYPE,
            TypedBioCrfHead,
            bio_allowed_masks,
        )

        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        real_import = builtins.__import__

        def no_torch_import(name, *args, **kwargs):
            if name.split(".", 1)[0] == "torch":
                raise AssertionError("ONNX path imported torch")
            return real_import(name, *args, **kwargs)

        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-crf-checkpoint")
                cache = root / "onnx-cache"
                encoder_id = "stub/encoder"
                enc_dir = serve._encoder_cache_dir(cache, encoder_id)
                enc_dir.mkdir(parents=True, exist_ok=True)
                (enc_dir / "encoder.onnx").write_bytes(b"onnx")
                (enc_dir / "encoder.onnx.data").write_bytes(b"data")
                (enc_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
                (enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "encoder_id": encoder_id,
                            "hidden_size": 4,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "pad_token_id": 0,
                            "padding_side": "right",
                        }
                    ),
                    encoding="utf-8",
                )
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                labels = ["O", "B-X", "I-X"]
                allowed, start_allowed, o_index = bio_allowed_masks(labels)
                np.savez(
                    head_npz,
                    weight=np.zeros((3, 8), dtype=np.float32),
                    bias=np.array([-2.0, 2.0, 2.0], dtype=np.float32),
                    transitions=np.zeros((3, 3), dtype=np.float32),
                    start_transitions=np.zeros((3,), dtype=np.float32),
                    end_transitions=np.zeros((3,), dtype=np.float32),
                    allowed_transitions=allowed.astype(np.uint8),
                    allowed_start=start_allowed.astype(np.uint8),
                    illegal_score=np.float32(-10000.0),
                    o_index=np.int64(o_index),
                )
                config = {
                    "task": "pii_mask",
                    "head_type": "bio_lora_crf",
                    "head_arch": "linear",
                    "feature_mode": "concat",
                    "feature_layers": 2,
                    "input_dim": 8,
                    "labels": labels,
                    "normalization": "nfkc_zw_ws",
                    "threshold_semantics": "force_o_below_crf_marginal",
                    "temperature": 1.2,
                    "mask_threshold": 0.05,
                    "context_tokens": 12,
                }
                head_json.write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "head_type": BIO_CRF_HEAD_TYPE,
                            "head_arch": "linear",
                            "hidden_size": 4,
                            "input_dim": 8,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "config": config,
                        }
                    ),
                    encoding="utf-8",
                )
                with (
                    patch.dict(
                        os.environ,
                        {"JEVLIKE_ONNX_CACHE_DIR": str(cache), "JEVLIKE_ENCODER": encoder_id},
                    ),
                    patch.object(serve, "_onnx_encoder_cache_valid", return_value=True),
                    patch.object(builtins, "__import__", side_effect=no_torch_import),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=object()),
                ):
                    runtime = serve._load_onnx_runtime(ckpt, 1)
                self.assertIsInstance(runtime["head"], TypedBioCrfHead)
                self.assertEqual(runtime["head"].head_arch, "linear")
                self.assertEqual(runtime["head"].feature_mode, "concat")
                self.assertEqual(runtime["head"].feature_layers, 2)
                self.assertEqual(runtime["head"].labels, labels)
                self.assertEqual(runtime["temperature"], 1.2)
                self.assertEqual(runtime["threshold"], 0.05)
                self.assertEqual(
                    runtime["encoder"].output_names,
                    ["hidden_state_0", "hidden_state_1"],
                )
                decode = runtime["head"].decode_row(
                    np.array([[0.0, 40.0, 0.0], [0.0, 0.0, 40.0]], dtype=np.float32)
                )
                self.assertEqual(decode, [1, 2])
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort

    def test_onnx_batch_path_decodes_bio_crf_spans_without_torch(self):
        import builtins

        import numpy as np

        from pii_mask_head import TypedBioCrfHead, bio_allowed_masks

        class FakeSession:
            def __init__(self):
                self.calls = 0

            def run(self, _outputs, inputs):
                self.calls += 1
                ids = inputs["input_ids"]
                hidden = ids.astype(np.float32)[..., None] + np.arange(8, dtype=np.float32)
                return [hidden]

        labels = ["O", "B-PHONE", "I-PHONE", "B-NAME", "I-NAME"]
        allowed, start_allowed, o_index = bio_allowed_masks(labels)
        weight = np.zeros((len(labels), 8), dtype=np.float32)
        bias = np.full((len(labels),), -10.0, dtype=np.float32)
        bias[o_index] = 0.0
        bias[labels.index("B-NAME")] = 40.0
        bias[labels.index("I-NAME")] = 40.0
        transitions = np.zeros((len(labels), len(labels)), dtype=np.float32)
        transitions[labels.index("B-NAME"), labels.index("I-NAME")] = 10.0
        head = TypedBioCrfHead(
            {"arch": "linear", "weight": weight, "bias": bias},
            transitions,
            np.zeros(len(labels), dtype=np.float32),
            np.zeros(len(labels), dtype=np.float32),
            labels,
            feature_mode="last",
            feature_layers=1,
            hidden_dim=8,
            threshold=0.0,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
        )
        session = FakeSession()
        tokenizer = _MockFastTokenizer()
        runtime = {
            "_ENCODER": serve._OnnxEncoderAdapter(session),
            "_TOKENIZER": tokenizer,
            "_DEVICE": "cpu",
            "_MASK_HEAD": head,
            "_MASK_CFG": {"context_tokens": 96},
            "_MASK_THRESHOLD": 0.0,
            "_MASK_OPTION_CACHE": None,
        }
        real_import = builtins.__import__

        def no_torch_import(name, *args, **kwargs):
            if name.split(".", 1)[0] == "torch":
                raise AssertionError("ONNX path imported torch")
            return real_import(name, *args, **kwargs)

        with (
            patch.multiple(serve, **runtime),
            patch.object(builtins, "__import__", side_effect=no_torch_import),
        ):
            rows = serve.mask_payload(["我叫阿明", ""])["messages"]
        self.assertTrue(any(rows[0]["spans"]))
        self.assertEqual(rows[1]["spans"], [])
        self.assertGreaterEqual(session.calls, 1)

    def test_conv_mlp_bio_crf_onnx_matches_torch_and_survives_window_batches(self):
        try:
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
            import tokenizers  # noqa: F401
            import transformers  # noqa: F401
            import jevlike.model  # noqa: F401
        except ImportError as exc:
            self.skipTest(f"ONNX/PyTorch dependencies unavailable: {exc}")

        from pii_mask_head import TypedBioCrfHead

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                rows = ["我叫阿明", "", "電話91234567", "你" * 110 + "阿明"]
                enc_dir, ckpt = _save_tiny_bio_crf_checkpoint(
                    root / "conv", head_arch="conv_mlp", seed=51
                )
                cache = root / "cache"
                base_env = {
                    "JEVLIKE_MASK_CKPT": str(ckpt),
                    "JEVLIKE_ENCODER": str(enc_dir),
                    "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                    "JEVLIKE_DEVICE": "cpu",
                }
                with patch.dict(os.environ, dict(base_env, JEVLIKE_BACKEND="torch")):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "torch")
                    self.assertIsInstance(serve._MASK_HEAD, TypedBioCrfHead)
                    self.assertEqual(serve._MASK_HEAD.head_arch, "conv_mlp")
                    torch_spans = serve.model_mask_spans_batch(rows)
                with patch.dict(os.environ, dict(base_env, JEVLIKE_BACKEND="onnx")):
                    serve.load_runtime()
                    self.assertEqual(serve._BACKEND, "onnx")
                    self.assertIsInstance(serve._MASK_HEAD, TypedBioCrfHead)
                    self.assertIsInstance(serve._ENCODER, serve._OnnxEncoderAdapter)
                    onnx_spans = serve.model_mask_spans_batch(rows)
                    single_spans = [serve.model_mask_spans(row) for row in rows]
                self.assertEqual(onnx_spans, torch_spans)
                self.assertEqual(single_spans, torch_spans)
                self.assertEqual(onnx_spans[1], [])
        finally:
            _restore_serve_globals(saved)

    def test_lora_checkpoint_export_route_isolates_encoder_cache(self):
        import importlib.util

        import torch

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_crf_lora_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lora_state = {
                "encoder.layer.0.attention.self.query.lora_a": torch.randn(2, 4) * 0.1,
                "encoder.layer.0.attention.self.query.lora_b": torch.randn(4, 2) * 0.1,
            }
            enc_dir, ckpt = _save_tiny_bio_crf_checkpoint(
                root / "lora",
                head_arch="linear",
                seed=67,
                lora_state=lora_state,
            )
            payload = torch.load(ckpt, map_location="cpu", weights_only=True)
            payload["config"].update(
                {
                    "lora_rank": 2,
                    "lora_alpha": 4.0,
                    "base_encoder": str(enc_dir),
                }
            )
            torch.save(payload, ckpt)
            fake_enc_dir = root / "fake-encoder"
            fake_enc_dir.mkdir()
            (fake_enc_dir / "tokenizer_meta.json").write_text(
                json.dumps({"format_version": 1, "hidden_size": 4}), encoding="utf-8"
            )
            captured = {}

            def fake_export_encoder(
                cache_dir,
                encoder_id,
                force,
                *,
                feature_mode,
                feature_layers,
                input_dim,
                source_encoder_id=None,
                lora_state=None,
                lora_config=None,
            ):
                captured.update(
                    {
                        "encoder_id": encoder_id,
                        "source_encoder_id": source_encoder_id,
                        "lora_state": lora_state,
                        "lora_config": lora_config,
                        "feature_layers": feature_layers,
                        "input_dim": input_dim,
                    }
                )
                return fake_enc_dir, True

            def fake_export_head(
                cache_dir,
                checkpoint,
                config,
                head_state,
                force=False,
                hidden_dim=None,
                encoder_cache_id=None,
            ):
                captured["head_encoder_cache_id"] = encoder_cache_id
                captured["head_hidden_dim"] = hidden_dim
                return root / "head.npz", root / "head.json", True

            with (
                patch.object(exporter, "export_encoder", side_effect=fake_export_encoder),
                patch.object(exporter, "export_head", side_effect=fake_export_head),
            ):
                summary = exporter.export_all(ckpt, root / "cache")
            self.assertEqual(summary["encoder_id"], str(enc_dir))
            self.assertIn("#lora:", captured["encoder_id"])
            self.assertEqual(summary["encoder_cache_id"], captured["encoder_id"])
            self.assertEqual(captured["source_encoder_id"], str(enc_dir))
            self.assertEqual(set(captured["lora_state"]), set(lora_state))
            self.assertEqual(captured["head_encoder_cache_id"], captured["encoder_id"])
            self.assertEqual(captured["head_hidden_dim"], 4)
            self.assertEqual(captured["feature_layers"], 2)
            self.assertEqual(captured["input_dim"], 8)

    def test_lora_cache_key_changes_with_lora_alpha(self):
        import importlib.util

        import torch

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_crf_lora_alpha_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lora_state = {
                "encoder.layer.0.attention.self.query.lora_a": torch.randn(2, 4) * 0.1,
                "encoder.layer.0.attention.self.query.lora_b": torch.randn(4, 2) * 0.1,
            }
            enc_dir, base_ckpt = _save_tiny_bio_crf_checkpoint(
                root / "lora",
                head_arch="linear",
                seed=91,
                lora_state=lora_state,
            )
            base_payload = torch.load(base_ckpt, map_location="cpu", weights_only=True)
            fake_enc_dir = root / "fake-encoder"
            fake_enc_dir.mkdir()
            (fake_enc_dir / "tokenizer_meta.json").write_text(
                json.dumps({"format_version": 1, "hidden_size": 4}),
                encoding="utf-8",
            )
            cache_ids = {}
            digests = {}
            for alpha in (4.0, 8.0):
                payload = dict(base_payload)
                config = dict(base_payload["config"])
                config.update(
                    {
                        "lora_rank": 2,
                        "lora_alpha": alpha,
                        "base_encoder": str(enc_dir),
                    }
                )
                payload["config"] = config
                ckpt = root / f"lora-alpha-{alpha}.pt"
                torch.save(payload, ckpt)
                captured = {}

                def fake_export_encoder(
                    cache_dir,
                    encoder_id,
                    force,
                    *,
                    feature_mode,
                    feature_layers,
                    input_dim,
                    source_encoder_id=None,
                    lora_state=None,
                    lora_config=None,
                    captured=captured,
                ):
                    captured["encoder_id"] = encoder_id
                    return fake_enc_dir, True

                def fake_export_head(
                    cache_dir,
                    checkpoint,
                    config,
                    head_state,
                    force=False,
                    hidden_dim=None,
                    encoder_cache_id=None,
                ):
                    return root / "head.npz", root / "head.json", True

                with (
                    patch.dict(
                        os.environ,
                        {"JEVLIKE_ENCODER": "", "JEVLIKE_HF_MODEL": ""},
                    ),
                    patch.object(
                        exporter, "export_encoder", side_effect=fake_export_encoder
                    ),
                    patch.object(
                        exporter, "export_head", side_effect=fake_export_head
                    ),
                ):
                    summary = exporter.export_all(ckpt, root / f"cache-{alpha}")
                cache_ids[alpha] = summary["encoder_cache_id"]
                digests[alpha] = exporter._lora_state_digest(
                    lora_state, {"lora_rank": 2, "lora_alpha": alpha}
                )
                self.assertEqual(summary["encoder_cache_id"], captured["encoder_id"])
            self.assertNotEqual(cache_ids[4.0], cache_ids[8.0])
            self.assertTrue(cache_ids[4.0].startswith(f"{enc_dir}#lora:"))
            self.assertTrue(cache_ids[8.0].startswith(f"{enc_dir}#lora:"))
            self.assertNotEqual(digests[4.0], digests[8.0])

    def test_prebuilt_lora_onnx_cache_loads_with_base_encoder_without_export(self):
        import builtins
        import types

        import numpy as np

        class FakeOutput:
            def __init__(self, name):
                self.name = name
                self.shape = ("batch", "seq", 4)

        class FakeSession:
            def __init__(self, *_args, **_kwargs):
                pass

            def get_outputs(self):
                return [FakeOutput("hidden_state_0"), FakeOutput("hidden_state_1")]

        class FakeSessionOptions:
            def add_session_config_entry(self, *_args):
                pass

        ort_stub = types.ModuleType("onnxruntime")
        ort_stub.SessionOptions = FakeSessionOptions
        ort_stub.GraphOptimizationLevel = types.SimpleNamespace(ORT_ENABLE_ALL=99)
        ort_stub.InferenceSession = FakeSession

        from pii_mask_head import bio_allowed_masks

        saved_ort = sys.modules.get("onnxruntime")
        sys.modules["onnxruntime"] = ort_stub
        real_import = builtins.__import__

        def no_torch_import(name, *args, **kwargs):
            if name.split(".", 1)[0] == "torch":
                raise AssertionError("ONNX path imported torch")
            return real_import(name, *args, **kwargs)

        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                base_encoder = str(root / "base-encoder")
                other_encoder = str(root / "hf-encoder")
                cache_id = f"{base_encoder}#lora:deadbeef12345678"
                ckpt = root / "head.pt"
                ckpt.write_bytes(b"fake-lora-crf-checkpoint")
                cache = root / "onnx-cache"
                enc_dir = serve._encoder_cache_dir(cache, cache_id)
                enc_dir.mkdir(parents=True, exist_ok=True)
                (enc_dir / "encoder.onnx").write_bytes(b"onnx")
                (enc_dir / "encoder.onnx.data").write_bytes(b"data")
                (enc_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
                (enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "encoder_id": cache_id,
                            "source_encoder_id": base_encoder,
                            "encoder_fingerprint": None,
                            "encoder_is_local": False,
                            "hidden_size": 4,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "pad_token_id": 0,
                            "padding_side": "right",
                            "lora_state_digest": "deadbeef12345678",
                        }
                    ),
                    encoding="utf-8",
                )
                head_npz, head_json = serve._head_cache_paths(cache, ckpt)
                head_npz.parent.mkdir(parents=True, exist_ok=True)
                labels = ["O", "B-X", "I-X"]
                allowed, start_allowed, o_index = bio_allowed_masks(labels)
                np.savez(
                    head_npz,
                    weight=np.zeros((3, 8), dtype=np.float32),
                    bias=np.array([-2.0, 2.0, 2.0], dtype=np.float32),
                    transitions=np.zeros((3, 3), dtype=np.float32),
                    start_transitions=np.zeros((3,), dtype=np.float32),
                    end_transitions=np.zeros((3,), dtype=np.float32),
                    allowed_transitions=allowed.astype(np.uint8),
                    allowed_start=start_allowed.astype(np.uint8),
                    illegal_score=np.float32(-10000.0),
                    o_index=np.int64(o_index),
                )
                config = {
                    "task": "pii_mask",
                    "head_type": "bio_lora_crf",
                    "head_arch": "linear",
                    "feature_mode": "concat",
                    "feature_layers": 2,
                    "input_dim": 8,
                    "encoder_hidden_dim": 4,
                    "labels": labels,
                    "normalization": "nfkc_zw_ws",
                    "threshold_semantics": "force_o_below_crf_marginal",
                    "temperature": 1.2,
                    "mask_threshold": 0.05,
                    "context_tokens": 12,
                    "base_encoder": base_encoder,
                    "hf_model": other_encoder,
                    "lora_rank": 2,
                    "lora_alpha": 4.0,
                }
                head_json.write_text(
                    json.dumps(
                        {
                            "format_version": 1,
                            "head_type": "bio_lora_crf_v1",
                            "head_arch": "linear",
                            "hidden_size": 4,
                            "encoder_hidden_dim": 4,
                            "input_dim": 8,
                            "feature_mode": "concat",
                            "feature_layers": 2,
                            "encoder_cache_id": cache_id,
                            "config": config,
                        }
                    ),
                    encoding="utf-8",
                )
                valid_calls = []

                def fake_valid(directory, encoder_id, **kwargs):
                    valid_calls.append(
                        {
                            "directory": Path(directory),
                            "encoder_id": encoder_id,
                            **kwargs,
                        }
                    )
                    return True

                with (
                    patch.dict(
                        os.environ,
                        {
                            "JEVLIKE_ONNX_CACHE_DIR": str(cache),
                            "JEVLIKE_ENCODER": "",
                            "JEVLIKE_HF_MODEL": "",
                        },
                    ),
                    patch.object(
                        serve, "_onnx_encoder_cache_valid", side_effect=fake_valid
                    ),
                    patch.object(
                        serve,
                        "_run_onnx_export",
                        side_effect=AssertionError(
                            "prebuilt LoRA cache must not export"
                        ),
                    ),
                    patch.object(builtins, "__import__", side_effect=no_torch_import),
                    patch.object(serve, "_FastTokenizerAdapter", return_value=object()),
                ):
                    runtime = serve._load_onnx_runtime(ckpt, 1)
            self.assertEqual(runtime["encoder_id"], base_encoder)
            self.assertEqual(runtime["head"].feature_mode, "concat")
            self.assertTrue(valid_calls)
            for call in valid_calls:
                self.assertEqual(call["encoder_id"], cache_id)
                self.assertEqual(call["source_encoder_id"], base_encoder)
                self.assertEqual(call["directory"], enc_dir)
            with patch.dict(
                os.environ,
                {"JEVLIKE_ENCODER": other_encoder, "JEVLIKE_HF_MODEL": ""},
            ):
                self.assertEqual(
                    serve._resolve_onnx_encoder_source(
                        config, {"encoder_cache_id": cache_id}
                    ),
                    other_encoder,
                )
        finally:
            if saved_ort is None:
                sys.modules.pop("onnxruntime", None)
            else:
                sys.modules["onnxruntime"] = saved_ort

    def test_torch_runtime_accepts_per_class_temperature_list_for_bio_crf(self):
        import numpy as np
        import torch

        from pii_mask_head import TypedBioCrfHead

        saved = _save_serve_globals()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                enc_dir, ckpt = _save_tiny_bio_crf_checkpoint(
                    root / "torch-temp",
                    head_arch="conv_mlp",
                    seed=93,
                    temperature=[1.0, 2.0, 4.0],
                )
                payload = torch.load(ckpt, map_location="cpu", weights_only=True)
                self.assertEqual(payload["config"]["temperature"], [1.0, 2.0, 4.0])
                env = {
                    "JEVLIKE_MASK_CKPT": str(ckpt),
                    "JEVLIKE_ENCODER": str(enc_dir),
                    "JEVLIKE_BACKEND": "torch",
                    "JEVLIKE_DEVICE": "cpu",
                }
                with patch.dict(os.environ, env):
                    serve.load_runtime()
                self.assertEqual(serve._BACKEND, "torch")
                self.assertIsInstance(serve._MASK_HEAD, TypedBioCrfHead)
                self.assertEqual(serve._MASK_HEAD.temperature, [1.0, 2.0, 4.0])
                np.testing.assert_allclose(
                    serve._MASK_HEAD.temperature_vector, [1.0, 2.0, 4.0]
                )
                self.assertEqual(serve._MASK_TEMPERATURE, [1.0, 2.0, 4.0])
        finally:
            _restore_serve_globals(saved)

    def test_export_all_auto_feature_mode_matches_encoder_and_head_cache(self):
        import importlib.util

        import torch

        from pii_mask_head import resolve_bio_feature_mode

        spec = importlib.util.spec_from_file_location(
            "export_pii_mask_onnx_crf_auto_mode_test",
            Path(__file__).resolve().parent / "scripts" / "export_pii_mask_onnx.py",
        )
        exporter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(exporter)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _enc_dir, ckpt = _save_tiny_bio_crf_checkpoint(
                root / "auto-export",
                head_arch="conv_mlp",
                hidden_size=4,
                feature_layers=2,
                seed=83,
            )
            payload = torch.load(ckpt, map_location="cpu", weights_only=True)
            config = dict(payload["config"])
            config.pop("feature_mode", None)
            config.pop("encoder_hidden_dim", None)
            config["input_dim"] = 8
            config["feature_layers"] = 2
            payload["config"] = config
            torch.save(payload, ckpt)
            fake_enc_dir = root / "fake-encoder"
            fake_enc_dir.mkdir()
            captured = {}

            def fake_export_encoder(
                cache_dir,
                encoder_id,
                force,
                *,
                feature_mode,
                feature_layers,
                input_dim,
                source_encoder_id=None,
                lora_state=None,
                lora_config=None,
            ):
                mode, layers, _hidden = resolve_bio_feature_mode(
                    {
                        "feature_mode": feature_mode,
                        "feature_layers": feature_layers,
                        "input_dim": input_dim,
                    },
                    input_dim=input_dim,
                    hidden_dim=4,
                )
                captured.update(
                    {
                        "feature_mode": feature_mode,
                        "resolved_mode": mode,
                        "feature_layers": layers,
                    }
                )
                meta = {
                    "format_version": 1,
                    "encoder_id": encoder_id,
                    "encoder_fingerprint": None,
                    "encoder_is_local": False,
                    "hidden_size": 4,
                    "pad_token_id": 0,
                    "padding_side": "right",
                }
                if mode == "concat":
                    meta["feature_mode"] = "concat"
                    meta["feature_layers"] = layers
                (fake_enc_dir / "tokenizer_meta.json").write_text(
                    json.dumps(meta), encoding="utf-8"
                )
                return fake_enc_dir, True

            with patch.object(
                exporter, "export_encoder", side_effect=fake_export_encoder
            ):
                summary = exporter.export_all(ckpt, root / "cache")
            self.assertEqual(captured["feature_mode"], "auto")
            self.assertEqual(captured["resolved_mode"], "concat")
            self.assertEqual(captured["feature_layers"], 2)
            encoder_meta = json.loads(
                (fake_enc_dir / "tokenizer_meta.json").read_text(encoding="utf-8")
            )
            head_meta = json.loads(
                Path(summary["head_json"]).read_text(encoding="utf-8")
            )
            self.assertEqual(encoder_meta.get("feature_mode"), "concat")
            self.assertEqual(head_meta["feature_mode"], "concat")
            self.assertEqual(head_meta["feature_layers"], 2)
            self.assertEqual(head_meta["hidden_size"], 4)
            self.assertEqual(head_meta["encoder_hidden_dim"], 4)

    def test_bio_lora_crf_conv_mlp_checkpoint_compatibility(self):
        import torch

        from pii_mask_head import (
            BIO_LABELS,
            TypedBioCrfHead,
            bio_allowed_masks,
            bio_crf_state_from_checkpoint,
        )

        labels = list(BIO_LABELS)
        count = len(labels)
        encoder_hidden = 768
        feature_layers = 4
        input_dim = encoder_hidden * feature_layers
        head_hidden = 8
        kernel_size = 3
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            checkpoint = root / "conv_crf_v2cache.pt"
            allowed, start_allowed, _o_index = bio_allowed_masks(labels)
            generator = torch.Generator().manual_seed(17)

            def randn(*shape, scale=0.02):
                return torch.randn(*shape, generator=generator) * scale

            state_dict = {
                "head.norm.weight": torch.ones(input_dim, dtype=torch.float32),
                "head.norm.bias": torch.zeros(input_dim, dtype=torch.float32),
                "head.proj_in.weight": randn(head_hidden, input_dim),
                "head.proj_in.bias": torch.zeros(head_hidden, dtype=torch.float32),
                "head.conv.weight": randn(head_hidden, 1, kernel_size),
                "head.conv.bias": torch.zeros(head_hidden, dtype=torch.float32),
                "head.proj_out.weight": randn(count, head_hidden),
                "head.proj_out.bias": torch.zeros(count, dtype=torch.float32),
                "crf.transitions": randn(count, count, scale=0.05),
                "crf.start_transitions": randn(count, scale=0.05),
                "crf.end_transitions": randn(count, scale=0.05),
                "crf.allowed_transitions": torch.as_tensor(allowed),
                "crf.allowed_start": torch.as_tensor(start_allowed),
            }
            config = {
                "task": "pii_mask",
                "head_type": "bio_lora_crf",
                "head_arch": "conv_mlp",
                "feature_mode": "concat",
                "feature_layers": feature_layers,
                "encoder_hidden_dim": encoder_hidden,
                "head_hidden_dim": head_hidden,
                "input_dim": input_dim,
                "head_kernel_size": kernel_size,
                "head_layer_norm_eps": 1e-5,
                "feature_layer_norm_eps": 1e-5,
                "labels": labels,
                "normalization": "nfkc_zw_ws",
                "threshold_semantics": "force_o_below_crf_marginal",
                "temperature": 2.1045,
                "mask_threshold": 0.25,
                "illegal_score": -10000.0,
                "context_tokens": 96,
                "per_window_decode": True,
            }
            torch.save(
                {
                    "format": "bio_lora_crf_v1",
                    "task": "pii_mask",
                    "head_type": "bio_lora_crf",
                    "config": config,
                    "state_dict": state_dict,
                },
                checkpoint,
            )
            payload = torch.load(checkpoint, map_location="cpu", weights_only=True)
            state = bio_crf_state_from_checkpoint(payload)
            head = TypedBioCrfHead.from_state_dict(state)
        self.assertEqual(head.head_arch, "conv_mlp")
        self.assertEqual(head.input_dim, 3072)
        self.assertEqual(head.hidden_dim, 768)
        self.assertEqual(head.feature_mode, "concat")
        self.assertEqual(head.feature_layers, 4)
        self.assertEqual(head.temperature, 2.1045)
        self.assertEqual(head.threshold, 0.25)
        self.assertEqual(head.labels[0], "O")
        rng = __import__("numpy").random.default_rng(3)
        raw = rng.normal(size=(1, 4, 3072)).astype("float32")
        logits = head.logits(raw)
        self.assertEqual(logits.shape, (1, 4, 23))
        self.assertTrue(bool(__import__("numpy").isfinite(logits).all()))
        self.assertEqual(len(head.decode_row(logits[0])), 4)



class PythonWorkerOptimizationParityTests(unittest.TestCase):
    def setUp(self):
        try:
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("numpy is not installed")

    def test_gelu_and_layernorm_inplace_helpers_are_bit_exact(self):
        import numpy as np

        from pii_mask_head import (
            _gelu_numpy,
            _gelu_numpy_inplace,
            _layernorm_numpy,
            _layernorm_numpy_inplace,
        )

        rng = np.random.default_rng(7)
        x = rng.normal(size=(3, 5, 17)) * 4.0
        original = x.copy()
        expected = _gelu_numpy(x)
        self.assertTrue(np.array_equal(x, original))
        actual = _gelu_numpy_inplace(x.astype(np.float64).copy())
        self.assertTrue(np.array_equal(expected, actual))
        edge = np.array(
            [-np.inf, -1.0, 0.0, 1.0, np.inf, np.nan], dtype=np.float64
        )
        with np.errstate(invalid="ignore"):
            self.assertTrue(
                np.array_equal(
                    _gelu_numpy(edge),
                    _gelu_numpy_inplace(edge.copy()),
                    equal_nan=True,
                )
            )

        weight = rng.normal(size=17)
        bias = rng.normal(size=17)
        expected_norm = _layernorm_numpy(x, weight, bias, 1e-5)
        actual_norm = _layernorm_numpy_inplace(
            x.astype(np.float64).copy(), weight, bias, 1e-5
        )
        self.assertTrue(np.array_equal(expected_norm, actual_norm))

    def test_gelu_helpers_support_scalar_and_zero_d_inputs(self):
        import math

        import numpy as np

        from pii_mask_head import _gelu_numpy, _gelu_numpy_inplace

        for value in (0.5, np.float64(-1.25), np.array(0.5)):
            expected = 0.5 * float(np.asarray(value)) * (
                1.0 + math.erf(float(np.asarray(value)) / math.sqrt(2.0))
            )
            with self.subTest(value=repr(value)):
                self.assertAlmostEqual(float(_gelu_numpy(value)), expected, places=12)
                self.assertAlmostEqual(
                    float(_gelu_numpy_inplace(value)), expected, places=12
                )

    def test_numpy_erf_fallback_is_vectorized_and_matches_math_erf(self):
        import builtins
        import math as math_module

        import numpy as np

        import pii_mask_head

        saved_erf = pii_mask_head._ERF_FUNC
        real_import = builtins.__import__

        def no_scipy_import(name, *args, **kwargs):
            if name == "scipy" or name.startswith("scipy."):
                raise ImportError("scipy unavailable for fallback test")
            return real_import(name, *args, **kwargs)

        try:
            pii_mask_head._ERF_FUNC = None
            with patch.object(builtins, "__import__", side_effect=no_scipy_import):
                erf_func = pii_mask_head._resolve_erf()
            self.assertIs(erf_func, pii_mask_head._erf_numpy)
            values = np.linspace(-10.0, 10.0, 20001, dtype=np.float64)
            expected = np.fromiter(
                (math_module.erf(float(value)) for value in values),
                dtype=np.float64,
                count=values.size,
            )
            actual = np.asarray(erf_func(values), dtype=np.float64)
            max_error = float(np.max(np.abs(actual - expected)))
            self.assertLess(max_error, 1e-14)

            edges = np.array(
                [-np.inf, -6.0, 0.0, 6.0, np.inf, np.nan], dtype=np.float64
            )
            edge_actual = np.asarray(erf_func(edges), dtype=np.float64)
            edge_expected = np.array(
                [math_module.erf(float(value)) for value in edges[:-1]] + [np.nan],
                dtype=np.float64,
            )
            with np.errstate(invalid="ignore"):
                self.assertTrue(
                    np.array_equal(edge_actual, edge_expected, equal_nan=True)
                )
            scalar = pii_mask_head._gelu_numpy(0.5)
            expected_scalar = 0.5 * 0.5 * (
                1.0 + math_module.erf(0.5 / math_module.sqrt(2.0))
            )
            self.assertAlmostEqual(float(scalar), expected_scalar, places=12)
        finally:
            pii_mask_head._ERF_FUNC = saved_erf

    def test_logsumexp_step_inplace_matches_reference_axes_and_nonfinite(self):
        import numpy as np

        from pii_mask_head import _logsumexp_numpy, _logsumexp_step_inplace

        rng = np.random.default_rng(11)
        base = rng.normal(size=(7, 7)) * 3.0
        for axis in (0, 1):
            expected = _logsumexp_numpy(base, axis=axis)
            buffer = base.copy()
            out = np.empty(7, dtype=np.float64)
            _logsumexp_step_inplace(buffer, axis, out)
            self.assertTrue(np.array_equal(expected, out))

            edge = base.copy()
            edge[0, 0] = np.nan
            edge[1, 2] = np.inf
            edge[2, 1] = -np.inf
            expected_edge = _logsumexp_numpy(edge, axis=axis)
            edge_buffer = edge.copy()
            edge_out = np.empty(7, dtype=np.float64)
            _logsumexp_step_inplace(edge_buffer, axis, edge_out)
            self.assertTrue(
                np.array_equal(expected_edge, edge_out, equal_nan=True)
            )

    def test_crf_head_cached_matrices_match_public_crf_bit_exact(self):
        import numpy as np

        from pii_mask_head import (
            TypedBioCrfHead,
            _effective_crf_matrices,
            bio_allowed_masks,
            crf_marginal_pii_probs,
            viterbi_decode_crf,
        )

        labels = ["O", "B-X", "I-X", "B-Y", "I-Y"]
        count = len(labels)
        allowed, start_allowed, o_index = bio_allowed_masks(labels)
        allowed = allowed.copy()
        allowed[1, 4] = True
        rng = np.random.default_rng(19)
        transitions = (rng.normal(size=(count, count)) * 0.4).astype(np.float32)
        start = (rng.normal(size=count) * 0.2).astype(np.float32)
        end = (rng.normal(size=count) * 0.2).astype(np.float32)
        weight = (rng.normal(size=(count, 2)) * 0.3).astype(np.float32)
        bias = (rng.normal(size=count) * 0.1).astype(np.float32)
        emissions = (rng.normal(size=(6, count)) * 2.0).astype(np.float32)

        def make_head(semantics):
            return TypedBioCrfHead(
                {"arch": "linear", "weight": weight, "bias": bias},
                transitions,
                start,
                end,
                labels,
                feature_mode="last",
                feature_layers=1,
                hidden_dim=2,
                threshold=0.45,
                threshold_semantics=semantics,
                allowed_transitions=allowed,
                allowed_start=start_allowed,
                illegal_score=-10000.0,
            )

        head = make_head("force_o_below_crf_marginal")
        expected_matrices = _effective_crf_matrices(
            count,
            transitions,
            start,
            end,
            allowed,
            start_allowed,
            -10000.0,
            labels,
        )
        self.assertTrue(
            np.array_equal(head._crf_transitions_eff, expected_matrices[0])
        )
        self.assertTrue(np.array_equal(head._crf_start_eff, expected_matrices[1]))
        self.assertTrue(np.array_equal(head._crf_end_eff, expected_matrices[2]))

        for semantics in (
            "force_o_below_crf_marginal",
            "crf_marginal",
            "force_o_below",
        ):
            head = make_head(semantics)
            snapshot = emissions.copy()
            actual = head.decode_scaled_row(emissions)
            self.assertTrue(np.array_equal(emissions, snapshot))
            if semantics == "force_o_below":
                values = np.asarray(emissions, dtype=np.float64)
                shifted = values - values.max(axis=1, keepdims=True)
                exp_values = np.exp(shifted)
                probabilities = exp_values / np.maximum(
                    exp_values.sum(axis=1, keepdims=True), 1e-300
                )
                p_pii_force = 1.0 - probabilities[:, o_index]
                expected = viterbi_decode_crf(
                    emissions,
                    transitions,
                    start,
                    end,
                    allowed_transitions=allowed,
                    allowed_start=start_allowed,
                    illegal_score=-10000.0,
                    force_o_mask=p_pii_force < 0.45,
                    o_index=o_index,
                    labels=labels,
                    temperature=1.0,
                    threshold=None,
                )
            else:
                expected = viterbi_decode_crf(
                    emissions,
                    transitions,
                    start,
                    end,
                    allowed_transitions=allowed,
                    allowed_start=start_allowed,
                    illegal_score=-10000.0,
                    o_index=o_index,
                    labels=labels,
                    temperature=1.0,
                    threshold=0.45,
                )
            self.assertEqual(actual, expected)

        public_probs = crf_marginal_pii_probs(
            emissions,
            transitions,
            start,
            end,
            allowed_transitions=allowed,
            allowed_start=start_allowed,
            illegal_score=-10000.0,
            labels=labels,
            o_index=o_index,
        )
        self.assertTrue(
            np.array_equal(
                head.pii_probs(emissions, apply_temperature=False),
                public_probs,
            )
        )
        batched = np.stack([emissions, emissions[::-1]], axis=0)
        batched_probs = head.pii_probs(batched, apply_temperature=False)
        self.assertTrue(
            np.array_equal(batched_probs[0], public_probs)
        )
        self.assertTrue(
            np.array_equal(
                batched_probs[1],
                crf_marginal_pii_probs(
                    emissions[::-1],
                    transitions,
                    start,
                    end,
                    allowed_transitions=allowed,
                    allowed_start=start_allowed,
                    illegal_score=-10000.0,
                    labels=labels,
                    o_index=o_index,
                ),
            )
        )

    def test_normalize_text_sanitized_helper_parity_and_single_sanitize(self):
        import pii_mask_norm
        from pii_mask_norm import (
            _normalize_text_with_map_sanitized,
            normalize_text_with_map,
            sanitize_surrogates,
        )

        texts = (
            "a\ud800b😀電話 ９１２３４５６７",
            "",
            "我 個 手 機\u200b係",
            "ｱｲｳ ＡＢＣ！",
        )
        for mode in ("none", "nfkc_zw_ws", "nfkc_zw_ws_emoji"):
            for text in texts:
                safe = sanitize_surrogates(text)
                expected = normalize_text_with_map(safe, mode)
                self.assertEqual(
                    _normalize_text_with_map_sanitized(safe, mode), expected
                )
                if mode != "none":
                    self.assertEqual(
                        normalize_text_with_map(text, mode), expected
                    )

        with patch.object(
            pii_mask_norm,
            "sanitize_surrogates",
            wraps=pii_mask_norm.sanitize_surrogates,
        ) as spy:
            safe_text, normalized, mapping = serve._bio_normalize_text(
                "電話\ud800😀", "nfkc_zw_ws_emoji"
            )
        self.assertEqual(spy.call_count, 1)
        self.assertEqual(safe_text, "電話\ufffd😀")
        self.assertEqual(
            (normalized, mapping),
            normalize_text_with_map(safe_text, "nfkc_zw_ws_emoji"),
        )

    def test_mask_span_folded_helpers_and_regexes_match_public_paths(self):
        from mask_spans import (
            _WIDTH_FOLD,
            _find_high_precision_spans_folded,
            _obfuscated_tld,
            _snap_atomic_span_boundaries_folded,
            find_high_precision_spans,
            snap_atomic_span_boundaries,
        )

        sample = "電話 ９１２３４５６７ 我係陳大文 生日1990年1月2日 郵件a＠b.com"
        folded = sample.translate(_WIDTH_FOLD)
        self.assertEqual(
            _find_high_precision_spans_folded(folded),
            find_high_precision_spans(sample),
        )
        model_spans = [{"start": 3, "end": 11, "label": "model"}]
        self.assertEqual(
            _snap_atomic_span_boundaries_folded(folded, model_spans),
            snap_atomic_span_boundaries(sample, model_spans),
        )
        self.assertEqual(
            _obfuscated_tld("a(AT)b[dot]example[DOT]com  "), "com"
        )
        self.assertEqual(_obfuscated_tld("ExampleCOM "), "examplecom")
        self.assertEqual(_obfuscated_tld("Example[dot]COM "), "com")

    def test_trim_malloc_only_after_multi_window_batches(self):
        with patch.object(serve, "_trim_malloc") as trim:
            serve._trim_malloc_after_batch(0)
            serve._trim_malloc_after_batch(1)
            serve._trim_malloc_after_batch(4)
            trim.assert_not_called()
            serve._trim_malloc_after_batch(5)
            trim.assert_called_once_with()

    def test_http11_keepalive_and_daemon_threads(self):
        import http.client
        import threading

        self.assertTrue(serve.ThreadingHTTPServer.daemon_threads)
        self.assertEqual(serve.Handler.protocol_version, "HTTP/1.1")
        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            for _ in range(2):
                conn.request("GET", "/health")
                response = conn.getresponse()
                body = json.loads(response.read().decode("utf-8"))
                self.assertEqual(response.status, 200)
                self.assertEqual(response.version, 11)
                self.assertFalse(body["ok"])
            conn.close()
        finally:
            server.shutdown()
            server.server_close()



class StartupConfigValidationTests(unittest.TestCase):
    def test_resolve_port_accepts_blank_and_valid_values_and_rejects_bad_ones(self):
        with patch.dict(os.environ, {"JEVLIKE_PORT": ""}):
            self.assertEqual(serve.resolve_port(), serve.DEFAULT_PORT)
        with patch.dict(os.environ, {"JEVLIKE_PORT": " 9001 "}):
            self.assertEqual(serve.resolve_port(), 9001)
        for raw in ("not-a-port", "0", "-1", "65536", "1.5"):
            with self.subTest(raw=raw), patch.dict(os.environ, {"JEVLIKE_PORT": raw}):
                with self.assertRaises(ValueError) as ctx:
                    serve.resolve_port()
                self.assertIn("JEVLIKE_PORT", str(ctx.exception))
                self.assertIn("65535", str(ctx.exception))

    def test_resolve_max_body_accepts_blank_and_positive_values_and_rejects_bad_ones(self):
        with patch.dict(os.environ, {"JEVLIKE_MAX_BODY": ""}):
            self.assertEqual(serve.resolve_max_body(), serve.DEFAULT_MAX_BODY)
        with patch.dict(os.environ, {"JEVLIKE_MAX_BODY": " 1234 "}):
            self.assertEqual(serve.resolve_max_body(), 1234)
        for raw in ("not-a-number", "0", "-1", "12.5"):
            with self.subTest(raw=raw), patch.dict(os.environ, {"JEVLIKE_MAX_BODY": raw}):
                with self.assertRaises(ValueError) as ctx:
                    serve.resolve_max_body()
                self.assertIn("JEVLIKE_MAX_BODY", str(ctx.exception))

    def test_resolve_max_concurrent_requests_accepts_blank_and_positive_and_rejects_bad(self):
        with patch.dict(os.environ, {"JEVLIKE_MAX_CONCURRENT_REQUESTS": ""}):
            self.assertEqual(
                serve.resolve_max_concurrent_requests(),
                serve.DEFAULT_MAX_CONCURRENT_REQUESTS,
            )
        with patch.dict(os.environ, {"JEVLIKE_MAX_CONCURRENT_REQUESTS": " 3 "}):
            self.assertEqual(serve.resolve_max_concurrent_requests(), 3)
        for raw in ("not-a-number", "0", "-1", "12.5"):
            with self.subTest(raw=raw), patch.dict(
                os.environ, {"JEVLIKE_MAX_CONCURRENT_REQUESTS": raw}
            ):
                with self.assertRaises(ValueError) as ctx:
                    serve.resolve_max_concurrent_requests()
                self.assertIn("JEVLIKE_MAX_CONCURRENT_REQUESTS", str(ctx.exception))

    def test_validate_mask_env_config_accepts_blank_and_known_modes(self):
        with patch.dict(
            os.environ,
            {
                "JEVLIKE_CONTEXT_TOKENS": "",
                "JEVLIKE_MASK_NORMALIZATION": "",
                "JEVLIKE_WINDOW_FUSION": "",
            },
        ):
            serve.validate_mask_env_config()
        for normalization in sorted(serve._BIO_NORMALIZATION_MODES):
            for fusion in sorted(serve._BIO_WINDOW_FUSION_MODES):
                with patch.dict(
                    os.environ,
                    {
                        "JEVLIKE_CONTEXT_TOKENS": "",
                        "JEVLIKE_MASK_NORMALIZATION": normalization,
                        "JEVLIKE_WINDOW_FUSION": fusion,
                    },
                ):
                    serve.validate_mask_env_config()

    def test_validate_mask_env_config_accepts_valid_context_tokens(self):
        for raw in ("", "8", "32", "96", "512", " 64 "):
            with self.subTest(raw=raw), patch.dict(
                os.environ,
                {
                    "JEVLIKE_CONTEXT_TOKENS": raw,
                    "JEVLIKE_MASK_NORMALIZATION": "",
                    "JEVLIKE_WINDOW_FUSION": "",
                },
            ):
                serve.validate_mask_env_config()
                if raw.strip():
                    self.assertEqual(serve.resolve_mask_context_tokens(), int(raw))

    def test_validate_mask_env_config_rejects_invalid_context_tokens(self):
        for raw in ("abc", "0", "-1", "7", "12.5", "513", "999999"):
            with self.subTest(raw=raw), patch.dict(
                os.environ,
                {
                    "JEVLIKE_CONTEXT_TOKENS": raw,
                    "JEVLIKE_MASK_NORMALIZATION": "",
                    "JEVLIKE_WINDOW_FUSION": "",
                },
            ):
                with self.assertRaises(ValueError) as ctx:
                    serve.validate_mask_env_config()
                self.assertIn("JEVLIKE_CONTEXT_TOKENS", str(ctx.exception))
                self.assertIn(raw, str(ctx.exception))
                with self.assertRaises(ValueError) as resolve_ctx:
                    serve.resolve_mask_context_tokens()
                self.assertIn("JEVLIKE_CONTEXT_TOKENS", str(resolve_ctx.exception))

    def test_validate_mask_env_config_rejects_unknown_modes(self):
        for key in ("JEVLIKE_MASK_NORMALIZATION", "JEVLIKE_WINDOW_FUSION"):
            with self.subTest(key=key), patch.dict(
                os.environ,
                {
                    "JEVLIKE_CONTEXT_TOKENS": "",
                    "JEVLIKE_MASK_NORMALIZATION": "",
                    "JEVLIKE_WINDOW_FUSION": "",
                    key: "bogus",
                },
            ):
                with self.assertRaises(ValueError) as ctx:
                    serve.validate_mask_env_config()
                self.assertIn(key, str(ctx.exception))
                self.assertIn("bogus", str(ctx.exception))

    def test_main_rejects_bad_safety_env_before_loading_runtime(self):
        import io
        import sys

        base_env = {
            "JEVLIKE_PORT": "",
            "JEVLIKE_MAX_BODY": "",
            "JEVLIKE_MAX_CONCURRENT_REQUESTS": "",
            "JEVLIKE_CONTEXT_TOKENS": "",
            "JEVLIKE_MASK_NORMALIZATION": "",
            "JEVLIKE_WINDOW_FUSION": "",
        }
        cases = [
            ("JEVLIKE_PORT", "not-a-port"),
            ("JEVLIKE_PORT", "0"),
            ("JEVLIKE_PORT", "65536"),
            ("JEVLIKE_MAX_BODY", "not-a-number"),
            ("JEVLIKE_MAX_BODY", "0"),
            ("JEVLIKE_MAX_CONCURRENT_REQUESTS", "not-a-number"),
            ("JEVLIKE_MAX_CONCURRENT_REQUESTS", "0"),
            ("JEVLIKE_CONTEXT_TOKENS", "abc"),
            ("JEVLIKE_CONTEXT_TOKENS", "0"),
            ("JEVLIKE_CONTEXT_TOKENS", "7"),
            ("JEVLIKE_CONTEXT_TOKENS", "513"),
            ("JEVLIKE_MASK_NORMALIZATION", "bogus"),
            ("JEVLIKE_WINDOW_FUSION", "bogus"),
        ]
        for var, value in cases:
            stderr_buf = io.StringIO()
            with (
                self.subTest(var=var, value=value),
                patch.dict(os.environ, {**base_env, var: value}),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "load_runtime") as mock_load,
                patch.object(serve, "ThreadingHTTPServer") as mock_server,
                patch.object(sys, "stderr", stderr_buf),
            ):
                with self.assertRaises(SystemExit) as ctx:
                    serve.main()
                self.assertEqual(ctx.exception.code, 1)
                mock_load.assert_not_called()
                mock_server.assert_not_called()
                output = stderr_buf.getvalue()
                self.assertIn("[ERROR]", output)
                self.assertIn(var, output)
                self.assertIn("必須", output)

    def test_cli_reports_clear_config_error_for_bad_port(self):
        import subprocess
        import sys

        env = os.environ.copy()
        case_env = {
            "JEVLIKE_PORT": "not-a-port",
            "JEVLIKE_MAX_BODY": "",
            "JEVLIKE_MAX_CONCURRENT_REQUESTS": "",
            "JEVLIKE_CONTEXT_TOKENS": "",
            "JEVLIKE_MASK_NORMALIZATION": "",
            "JEVLIKE_WINDOW_FUSION": "",
        }
        for key in list(env):
            if key in (
                "JEVLIKE_PORT",
                "JEVLIKE_MAX_BODY",
                "JEVLIKE_MAX_CONCURRENT_REQUESTS",
                "JEVLIKE_CONTEXT_TOKENS",
                "JEVLIKE_MASK_NORMALIZATION",
                "JEVLIKE_WINDOW_FUSION",
            ):
                env.pop(key, None)
        env.update(case_env)
        proc = subprocess.run(
            [sys.executable, str(serve.ROOT / "jevlike_serve.py")],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("JEVLIKE_PORT", proc.stderr)
        self.assertIn("must be an integer", proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)


class WorkerHardeningTests(unittest.TestCase):
    def _start_server(self):
        import threading

        server = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, port

    def _stop_server(self, server):
        server.shutdown()
        server.server_close()

    def _exchange(self, port, request):
        import socket

        with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
            sock.sendall(request)
            chunks = []
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                chunks.append(chunk)
        return b"".join(chunks)

    def _parse_response(self, raw):
        head, _, body = raw.partition(b"\r\n\r\n")
        lines = head.split(b"\r\n")
        status = int(lines[0].split(b" ", 2)[1])
        headers = {}
        for line in lines[1:]:
            name, _, value = line.partition(b":")
            headers[name.decode().strip().lower()] = value.decode().strip()
        return status, headers, body

    def _request(self, port, method, path, *, headers=None, body=b""):
        lines = [f"{method} {path} HTTP/1.1", "Connection: close"]
        merged = {"Host": f"127.0.0.1:{port}", **(headers or {})}
        for name, value in merged.items():
            lines.append(f"{name}: {value}")
        if body:
            lines.append(f"Content-Length: {len(body)}")
        raw = ("\r\n".join(lines) + "\r\n\r\n").encode() + body
        return self._parse_response(self._exchange(port, raw))

    def test_rejects_bad_host_browser_origin_and_non_json_content_type(self):
        server, port = self._start_server()
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "_ENCODER", None),
                patch.object(serve, "_MASK_HEAD", None),
            ):
                status, _, _ = self._request(
                    port, "GET", "/health", headers={"Host": "127.0.0.1"}
                )
                self.assertEqual(status, 200)
                status, _, _ = self._request(
                    port, "GET", "/health", headers={"Host": "evil.example"}
                )
                self.assertEqual(status, 403)
                status, _, _ = self._request(
                    port,
                    "GET",
                    "/health",
                    headers={"Origin": "https://evil.example"},
                )
                self.assertEqual(status, 403)
                status, _, _ = self._request(
                    port,
                    "GET",
                    "/health",
                    headers={"Origin": f"http://127.0.0.1:{port}"},
                )
                self.assertEqual(status, 200)
                body = b'{"messages":["hi"]}'
                json_headers = {"Content-Type": "application/json"}
                status, _, _ = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={**json_headers, "Origin": "https://evil.example"},
                    body=body,
                )
                self.assertEqual(status, 403)
                status, _, _ = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={**json_headers, "Host": "evil.example"},
                    body=body,
                )
                self.assertEqual(status, 403)
                status, _, _ = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={"Content-Type": "text/plain"},
                    body=body,
                )
                self.assertEqual(status, 415)
                status, _, _ = self._request(port, "POST", "/v1/mask", body=body)
                self.assertEqual(status, 415)
        finally:
            self._stop_server(server)

    def test_allows_docker_bridge_host_header_but_rejects_evil_host(self):
        server, port = self._start_server()
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "_ENCODER", None),
                patch.object(serve, "_MASK_HEAD", None),
            ):
                status, _, body = self._request(
                    port,
                    "GET",
                    "/health",
                    headers={"Host": "host.docker.internal:8766"},
                )
                self.assertEqual(status, 200)
                self.assertFalse(json.loads(body)["ok"])
                status, _, _ = self._request(
                    port, "GET", "/health", headers={"Host": "evil.com"}
                )
                self.assertEqual(status, 403)
        finally:
            self._stop_server(server)

    def test_shutdown_drain_waits_for_in_flight_request(self):
        import threading
        import time

        server, port = self._start_server()
        started = threading.Event()
        release = threading.Event()
        result = {}

        def slow_mask(messages):
            started.set()
            self.assertTrue(release.wait(5))
            return {
                "ok": True,
                "model": "jevlike",
                "method": "jevlike_pii_head",
                "messages": [{"spans": []} for _ in messages],
            }

        def request():
            result["response"] = self._request(
                port,
                "POST",
                "/v1/mask",
                headers={"Content-Type": "application/json"},
                body=b'{"messages":["hi"]}',
            )

        def drain():
            result["drained"] = serve._ACTIVE_REQUESTS.wait_idle(5)
            result["drained_event"].set()

        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "mask_payload", side_effect=slow_mask),
            ):
                result["drained_event"] = threading.Event()
                request_thread = threading.Thread(target=request, daemon=True)
                request_thread.start()
                self.assertTrue(started.wait(5))
                server.shutdown()
                drain_thread = threading.Thread(target=drain, daemon=True)
                drain_thread.start()
                time.sleep(0.1)
                self.assertFalse(result["drained_event"].is_set())
                release.set()
                request_thread.join(5)
                drain_thread.join(5)
                self.assertTrue(result["drained_event"].is_set())
                self.assertTrue(result["drained"])
                self.assertEqual(result["response"][0], 200)
        finally:
            release.set()
            self._stop_server(server)

    def test_health_redacts_paths_for_unauthenticated_and_shows_full_when_authenticated(self):
        server, port = self._start_server()
        try:
            secret_path = Path("/secret/private/model-checkpoint.pt")
            with (
                patch.object(serve, "_ENCODER", object()),
                patch.object(serve, "_TOKENIZER", object()),
                patch.object(serve, "_MASK_HEAD", object()),
                patch.object(serve, "_MASK_PATH", secret_path),
                patch.object(serve, "_ENCODER_ID", "secret/encoder-id"),
                patch.object(serve, "_DEVICE", "cpu"),
                patch.object(serve, "_BACKEND", "onnx"),
                patch.object(serve, "_MASK_CFG", {"context_tokens": 96}),
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
            ):
                status, _, body = self._request(port, "GET", "/health")
                self.assertEqual(status, 200)
                payload = json.loads(body)
                self.assertTrue(payload["ok"])
                self.assertTrue(payload["pii_mask"])
                self.assertNotIn("pii_mask_checkpoint", payload)
                self.assertNotIn("encoder", payload)
                self.assertNotIn(b"/secret/private", body)
                self.assertNotIn(b"secret/encoder-id", body)

            with (
                patch.object(serve, "_ENCODER", object()),
                patch.object(serve, "_TOKENIZER", object()),
                patch.object(serve, "_MASK_HEAD", object()),
                patch.object(serve, "_MASK_PATH", secret_path),
                patch.object(serve, "_ENCODER_ID", "secret/encoder-id"),
                patch.object(serve, "_DEVICE", "cpu"),
                patch.object(serve, "_BACKEND", "onnx"),
                patch.object(serve, "_MASK_CFG", {"context_tokens": 96}),
                patch.object(serve, "API_KEY", "secret"),
                patch.object(serve, "HOST", "127.0.0.1"),
            ):
                status, _, body = self._request(port, "GET", "/health")
                self.assertEqual(status, 200)
                self.assertNotIn(b"/secret/private", body)
                status, _, body = self._request(
                    port,
                    "GET",
                    "/health",
                    headers={"Authorization": "Bearer secret"},
                )
                self.assertEqual(status, 200)
                payload = json.loads(body)
                self.assertEqual(payload["pii_mask_checkpoint"], str(secret_path))
                self.assertEqual(payload["encoder"], "secret/encoder-id")
                self.assertEqual(payload["backend"], "onnx")
        finally:
            self._stop_server(server)

    def test_returns_503_with_retry_after_when_semaphore_saturated(self):
        import threading

        server, port = self._start_server()
        started = threading.Event()
        release = threading.Event()

        def slow_mask(messages):
            started.set()
            self.assertTrue(release.wait(5))
            return {
                "ok": True,
                "model": "jevlike",
                "method": "jevlike_pii_head",
                "messages": [{"spans": []} for _ in messages],
            }

        first_result = {}
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "_MASK_SEMAPHORE", threading.BoundedSemaphore(1)),
                patch.object(serve, "mask_payload", side_effect=slow_mask),
            ):
                def first_request():
                    status, _headers, body = self._request(
                        port,
                        "POST",
                        "/v1/mask",
                        headers={"Content-Type": "application/json"},
                        body=b'{"messages":["hi"]}',
                    )
                    first_result["status"] = status
                    first_result["body"] = body

                thread = threading.Thread(target=first_request, daemon=True)
                thread.start()
                self.assertTrue(started.wait(5))
                status, headers, body = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={"Content-Type": "application/json"},
                    body=b'{"messages":["hi"]}',
                )
                self.assertEqual(status, 503)
                self.assertEqual(headers.get("retry-after"), "2")
                self.assertEqual(json.loads(body), {"error": "mask worker busy"})
                release.set()
                thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(first_result["status"], 200)
        finally:
            release.set()
            self._stop_server(server)

    def test_invalid_body_is_rejected_before_semaphore_acquire(self):
        import threading

        server, port = self._start_server()
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "_MASK_SEMAPHORE", threading.BoundedSemaphore(0)),
            ):
                status, _, body = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={"Content-Type": "application/json"},
                    body=b"not-json",
                )
                self.assertEqual(status, 422)
                self.assertEqual(json.loads(body), {"error": "invalid json"})
                status, headers, body = self._request(
                    port,
                    "POST",
                    "/v1/mask",
                    headers={"Content-Type": "application/json"},
                    body=b'{"messages":["hi"]}',
                )
                self.assertEqual(status, 503)
                self.assertEqual(headers.get("retry-after"), "2")
                self.assertEqual(json.loads(body), {"error": "mask worker busy"})
        finally:
            self._stop_server(server)

    def test_slow_request_body_does_not_hold_mask_semaphore(self):
        import socket
        import threading
        import time

        server, port = self._start_server()
        slow_body = b'{"messages":["hi"]}'
        prefix = b'{"messages":["h'
        try:
            with (
                patch.object(serve, "API_KEY", ""),
                patch.object(serve, "HOST", "127.0.0.1"),
                patch.object(serve, "_MASK_SEMAPHORE", threading.BoundedSemaphore(1)),
                patch.object(
                    serve,
                    "mask_payload",
                    return_value={
                        "ok": True,
                        "model": "jevlike",
                        "method": "jevlike_pii_head",
                        "messages": [{"spans": []}],
                    },
                ),
            ):
                with socket.create_connection(("127.0.0.1", port), timeout=5) as slow_sock:
                    header = (
                        "POST /v1/mask HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        "Content-Type: application/json\r\n"
                        f"Content-Length: {len(slow_body)}\r\n"
                        "Connection: close\r\n"
                        "\r\n"
                    ).encode()
                    slow_sock.sendall(header + prefix)
                    deadline = time.monotonic() + 2.0
                    while (
                        serve._ACTIVE_REQUESTS.active < 1
                        and time.monotonic() < deadline
                    ):
                        time.sleep(0.01)
                    time.sleep(0.2)

                    status, _, _ = self._request(
                        port,
                        "POST",
                        "/v1/mask",
                        headers={"Content-Type": "application/json"},
                        body=b'{"messages":["second"]}',
                    )
                    self.assertEqual(status, 200)

                    slow_sock.sendall(slow_body[len(prefix) :])
                    chunks = []
                    while True:
                        chunk = slow_sock.recv(4096)
                        if not chunk:
                            break
                        chunks.append(chunk)
                    status, _, _ = self._parse_response(b"".join(chunks))
                    self.assertEqual(status, 200)
        finally:
            self._stop_server(server)

    def test_shutdown_handlers_call_server_shutdown_in_helper_thread(self):
        import threading
        import time

        called = threading.Event()
        threads = []

        class FakeServer:
            def shutdown(self):
                threads.append(threading.current_thread().name)
                called.set()

        installed = {}

        def fake_signal(sig, handler):
            installed[sig] = handler
            return lambda *_args: None

        with patch.object(serve.signal, "signal", side_effect=fake_signal):
            restore = serve._install_shutdown_handlers(FakeServer())
            installed[serve.signal.SIGTERM](serve.signal.SIGTERM, None)
            self.assertTrue(called.wait(2))
            self.assertEqual(len(threads), 1)
            self.assertNotEqual(threads[0], threading.current_thread().name)
            installed[serve.signal.SIGINT](serve.signal.SIGINT, None)
            time.sleep(0.05)
            self.assertEqual(len(threads), 1)
            restore()


if __name__ == "__main__":
    unittest.main()
