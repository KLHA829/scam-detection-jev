#!/usr/bin/env python3
"""Class-wide invariant tests for Rank 4 (Python mask_spans.py half).

Reads test/support/url-parity-fixtures.json — the same fixture used by
lib/url-parity-invariants.test.js — so mask_spans.py stays in parity with
lib/core/url-extract.js and test/support/mask-spans-stub.js.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from mask_spans import find_mask_spans

_FIXTURES_PATH = Path(__file__).resolve().parent / "test" / "support" / "url-parity-fixtures.json"
_FIXTURES = json.loads(_FIXTURES_PATH.read_text(encoding="utf-8"))


def _apply_spans(text: str, spans: list[dict]) -> str:
    out = text
    for span in sorted(spans, key=lambda item: item["start"], reverse=True):
        repl = span.get("replacement") or "XXX"
        out = out[: span["start"]] + repl + out[span["end"] :]
    return out


class UrlParityInvariantsTests(unittest.TestCase):
    def test_every_extracted_url_with_path_query_or_userinfo_is_masked(self):
        for tc in _FIXTURES["maskingCases"]:
            text = tc["text"]
            name = tc["name"]
            spans = find_mask_spans(text)
            with self.subTest(case=name):
                self.assertTrue(
                    any(span.get("label") == "url" for span in spans),
                    f"mask_spans.py produced no url span for {name}: {spans}",
                )
                forbid = tc.get("forbidAccountSpanOn")
                if forbid:
                    bad = [
                        span
                        for span in spans
                        if span.get("label") == "account"
                        and forbid in text[span["start"] : span["end"]].lower()
                    ]
                    self.assertEqual(
                        bad,
                        [],
                        f"mask_spans.py misclassified scheme as account for {name}: {bad}",
                    )

                masked = _apply_spans(text, spans)
                for secret in tc["mustMask"]:
                    self.assertNotIn(
                        secret,
                        masked,
                        f"mask_spans.py leaked {secret!r} in {name}: {masked!r}",
                    )
                for kept in tc.get("mustKeep", []):
                    self.assertIn(
                        kept,
                        masked,
                        f"mask_spans.py dropped {kept!r} in {name}: {masked!r}",
                    )

    def test_punycode_and_unicode_urls_both_mask_path(self):
        for pair in _FIXTURES["punycodeUnicodePairs"]:
            for key in ("punycodeUrl", "unicodeUrl"):
                text = pair[key]
                with self.subTest(url=text):
                    spans = find_mask_spans(text)
                    self.assertTrue(any(span.get("label") == "url" for span in spans))
                    self.assertNotIn("secret-token", _apply_spans(text, spans))

    def test_malformed_ipv6_url_does_not_raise(self):
        text = "睇 https://[bad/secret-token"
        spans = find_mask_spans(text)
        self.assertTrue(any(span.get("label") == "url" for span in spans))
        self.assertNotIn("secret-token", _apply_spans(text, spans))

    def test_trailing_defanged_scheme_does_not_raise(self):
        for text in _FIXTURES["trailingDefangCases"]:
            with self.subTest(text=text):
                spans = find_mask_spans(text)
                self.assertFalse(any(span.get("label") == "url" for span in spans))


if __name__ == "__main__":
    unittest.main()
