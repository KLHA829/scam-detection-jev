"""Text normalisation helpers with offset maps for the PII mask runtime.

Mirrors the lab's ``nfkc_zw_ws`` folding, zero-width gap bridging, and UTF-16
span conversion while keeping an exact map back to original code-point offsets.
"""
from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left
from functools import lru_cache

_SURROGATE = re.compile(r"[\ud800-\udfff]")
_NON_BMP = re.compile(r"[\U00010000-\U0010ffff]")
_ZERO_WIDTH = {"\u200b", "\u200c", "\u200d", "\ufeff", "\u2060"}
ZERO_WIDTH_CHARS = frozenset(_ZERO_WIDTH)

_EMOJI_NOISE_SINGLETONS = frozenset({0x20E3, 0x3030, 0x303D, 0x3297, 0x3299})
_CJK_PUNCTUATION = frozenset(
    "，。、！？：；（）「」『』《》【】〈〉〔〕〖〗…—·～〜"
)
_NORMALIZATION_MODES = frozenset({"none", "nfkc_zw_ws", "nfkc_zw_ws_emoji"})


def sanitize_surrogates(text: str) -> str:
    """Replace lone UTF-16 surrogates 1:1 with U+FFFD (runtime semantics)."""
    if not text:
        return ""
    if _SURROGATE.search(text) is None:
        return text
    return _SURROGATE.sub("\ufffd", text)


def _is_emoji_noise_codepoint(codepoint: int) -> bool:
    return (
        0x1F000 <= codepoint <= 0x1FAFF
        or 0x2300 <= codepoint <= 0x23FF
        or 0x2600 <= codepoint <= 0x27BF
        or 0x2B00 <= codepoint <= 0x2BFF
        or codepoint in _EMOJI_NOISE_SINGLETONS
        or 0xFE00 <= codepoint <= 0xFE0F
    )


@lru_cache(maxsize=4096)
def _char_fold_info(char: str) -> tuple[bool, str]:
    if not char:
        return False, ""
    codepoint = ord(char)
    return (
        _is_emoji_noise_codepoint(codepoint),
        unicodedata.normalize("NFKC", char),
    )


def _is_emoji_noise_char(char: str) -> bool:
    if not char:
        return False
    return _char_fold_info(char)[0]


def is_stripped_noise_char(char: str) -> bool:
    """True for characters stripped by the reversible noise normalization modes."""
    if not char:
        return False
    if char in _ZERO_WIDTH:
        return True
    return _is_emoji_noise_char(char)


def _is_cjk_boundary_char(char: str) -> bool:
    if not char:
        return False
    if char in _CJK_PUNCTUATION:
        return True
    codepoint = ord(char)
    return (
        0x3000 <= codepoint <= 0x303F  # CJK symbols and punctuation
        or 0x3040 <= codepoint <= 0x30FF  # kana
        or 0x3400 <= codepoint <= 0x4DBF
        or 0x4E00 <= codepoint <= 0x9FFF
        or 0xF900 <= codepoint <= 0xFAFF
        or 0xFF00 <= codepoint <= 0xFFEF
        or 0x20000 <= codepoint <= 0x2A6DF
    )


def _drop_cjk_inner_whitespace(
    chars: list[str],
    mapping: list[tuple[int, int]],
    original: str,
) -> tuple[list[str], list[tuple[int, int]]]:
    def boundary(position: int) -> bool:
        char = chars[position]
        if char.isspace():
            return False
        if _is_cjk_boundary_char(char):
            return True
        orig_start, _orig_end = mapping[position]
        return 0 <= orig_start < len(original) and _is_cjk_boundary_char(
            original[orig_start]
        )

    out_chars: list[str] = []
    out_map: list[tuple[int, int]] = []
    for position, char in enumerate(chars):
        if (
            char == " "
            and position > 0
            and position + 1 < len(chars)
            and boundary(position - 1)
            and boundary(position + 1)
        ):
            continue
        out_chars.append(char)
        out_map.append(mapping[position])
    return out_chars, out_map


def _normalize_text_with_map_sanitized(
    safe: str, mode: str
) -> tuple[str, list[tuple[int, int]]]:
    if mode == "none":
        return safe, [(index, index + 1) for index in range(len(safe))]
    if mode not in _NORMALIZATION_MODES:
        raise ValueError(f"unknown normalization mode: {mode}")
    strip_emoji = mode == "nfkc_zw_ws_emoji"
    chars: list[str] = []
    mapping: list[tuple[int, int]] = []
    in_whitespace_run = False
    for index, char in enumerate(safe):
        if char in _ZERO_WIDTH:
            continue
        is_noise, folded = _char_fold_info(char)
        if strip_emoji and is_noise:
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
        if not folded:
            continue
        if strip_emoji:
            if len(folded) == 1:
                if _is_emoji_noise_char(folded):
                    continue
            else:
                folded = "".join(
                    folded_char
                    for folded_char in folded
                    if not _is_emoji_noise_char(folded_char)
                )
                if not folded:
                    continue
        for folded_char in folded:
            chars.append(folded_char)
            mapping.append((index, index + 1))
    if strip_emoji:
        chars, mapping = _drop_cjk_inner_whitespace(chars, mapping, safe)
    return "".join(chars), mapping


def normalize_text_with_map(
    text: str, mode: str = "nfkc_zw_ws"
) -> tuple[str, list[tuple[int, int]]]:
    """Return normalised text and per-normalised-char original span maps.

    ``orig_map[k] = (orig_start, orig_end)`` gives the original code-point span
    that emitted normalised character ``k``. Offsets are non-decreasing.
    """
    if mode == "none":
        return text, [(index, index + 1) for index in range(len(text))]
    if mode not in _NORMALIZATION_MODES:
        raise ValueError(f"unknown normalization mode: {mode}")
    return _normalize_text_with_map_sanitized(sanitize_surrogates(text), mode)


def bridge_stripped_flags(
    text: str, flags: list[bool], *, include_emoji: bool = False
) -> list[bool]:
    """Flag stripped noise chars that sit between two flagged chars."""

    def noise(char: str) -> bool:
        if char in ZERO_WIDTH_CHARS:
            return True
        return include_emoji and _is_emoji_noise_char(char)

    limit = min(len(text), len(flags))
    index = 1
    while index < limit:
        if flags[index] or not noise(text[index]):
            index += 1
            continue
        gap_end = index
        while gap_end < limit and not flags[gap_end] and noise(text[gap_end]):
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


def bridge_zero_width_flags(text: str, flags: list[bool]) -> list[bool]:
    """Flag stripped zero-width characters that sit between two flagged chars."""
    return bridge_stripped_flags(text, flags, include_emoji=False)


def bridge_unmapped_flags(
    text: str,
    flags: list[bool],
    norm_map: list[tuple[int, int]],
) -> list[bool]:
    """Flag original positions omitted from ``norm_map`` between two flagged chars.

    ``norm_map`` covers every original character that survives normalization.
    Omitted positions are stripped noise: zero-width chars, decorative emoji, and
    CJK-interior whitespace dropped by the emoji normalization mode. Bridge each
    contiguous run of omitted positions whose neighbours are both flagged.
    """
    limit = min(len(text), len(flags))
    mapped = [False] * limit
    for orig_start, orig_end in norm_map:
        start = max(0, int(orig_start))
        end = min(limit, int(orig_end))
        for position in range(start, end):
            mapped[position] = True
    unmapped = [position < limit and not mapped[position] for position in range(limit)]
    index = 0
    while index < limit:
        if not unmapped[index] or flags[index]:
            index += 1
            continue
        gap_end = index
        while gap_end < limit and unmapped[gap_end] and not flags[gap_end]:
            gap_end += 1
        if (
            gap_end < limit
            and flags[gap_end]
            and index > 0
            and flags[index - 1]
        ):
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
