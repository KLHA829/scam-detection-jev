"""Text normalisation helpers with offset maps for the PII mask runtime.

Mirrors the lab's ``nfkc_zw_ws`` folding, zero-width gap bridging, and UTF-16
span conversion while keeping an exact map back to original code-point offsets.
"""
from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left

_SURROGATE = re.compile(r"[\ud800-\udfff]")
_NON_BMP = re.compile(r"[\U00010000-\U0010ffff]")
_ZERO_WIDTH = {"\u200b", "\u200c", "\u200d", "\ufeff", "\u2060"}
ZERO_WIDTH_CHARS = frozenset(_ZERO_WIDTH)


def sanitize_surrogates(text: str) -> str:
    """Replace lone UTF-16 surrogates 1:1 with U+FFFD (runtime semantics)."""
    if not text:
        return ""
    return _SURROGATE.sub("\ufffd", text)


def normalize_text_with_map(
    text: str, mode: str = "nfkc_zw_ws"
) -> tuple[str, list[tuple[int, int]]]:
    """Return normalised text and per-normalised-char original span maps.

    ``orig_map[k] = (orig_start, orig_end)`` gives the original code-point span
    that emitted normalised character ``k``. Offsets are non-decreasing.
    """
    if mode == "none":
        return text, [(index, index + 1) for index in range(len(text))]
    if mode != "nfkc_zw_ws":
        raise ValueError(f"unknown normalization mode: {mode}")

    safe = sanitize_surrogates(text)
    chars: list[str] = []
    mapping: list[tuple[int, int]] = []
    in_whitespace_run = False
    for index, char in enumerate(safe):
        if char in _ZERO_WIDTH:
            continue
        if char.isspace():
            if in_whitespace_run and mapping:
                run_start, _run_end = mapping[-1]
                mapping[-1] = (run_start, index + 1)
            else:
                chars.append(" ")
                mapping.append((index, index + 1))
                in_whitespace_run = True
            continue
        in_whitespace_run = False
        folded = unicodedata.normalize("NFKC", char)
        if not folded:
            continue
        for folded_char in folded:
            chars.append(folded_char)
            mapping.append((index, index + 1))
    return "".join(chars), mapping


def bridge_zero_width_flags(text: str, flags: list[bool]) -> list[bool]:
    """Flag stripped zero-width characters that sit between two flagged chars."""
    limit = min(len(text), len(flags))
    index = 1
    while index < limit:
        if flags[index] or text[index] not in ZERO_WIDTH_CHARS:
            index += 1
            continue
        gap_end = index
        while gap_end < limit and not flags[gap_end] and text[gap_end] in ZERO_WIDTH_CHARS:
            gap_end += 1
        if gap_end < limit and flags[gap_end] and flags[index - 1]:
            for position in range(index, gap_end):
                flags[position] = True
            index = gap_end
        elif gap_end == index:
            index += 1
        else:
            index = gap_end
    return flags


def to_utf16_spans(text: str, spans):
    """Convert Python code-point spans to UTF-16 code-unit spans.

    Dict spans are returned as dicts (preserving extra fields); tuple spans stay
    tuples.
    """
    if not spans:
        return []
    extra_units = [match.start() for match in _NON_BMP.finditer(text)]
    limit = len(text)
    converted = []
    for span in spans:
        if isinstance(span, dict):
            start = span.get("start")
            end = span.get("end")
            if not isinstance(start, int) or not isinstance(end, int):
                continue
            if start < 0 or end > limit or end <= start:
                continue
            item = dict(span)
            item["start"] = start + bisect_left(extra_units, start)
            item["end"] = end + bisect_left(extra_units, end)
            converted.append(item)
        else:
            start = int(span[0])
            end = int(span[1])
            if start < 0 or end > limit or end <= start:
                continue
            converted.append(
                (
                    start + bisect_left(extra_units, start),
                    end + bisect_left(extra_units, end),
                )
            )
    return converted
