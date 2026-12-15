"""Offline regex PII span finder and UTF-16 span helpers.

`find_mask_spans` is the training-label/stub copy of the PII head's targets
(see `test/support/mask-spans-stub.js`). The live `/v1/mask` path in
`jevlike_serve.py` uses the model head; these helpers only post-process spans.
"""

from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left

_SURNAME = (
    "陳李黃張劉周吳鄭王何梁馬羅蔡楊許謝郭洪曾邱廖賴徐朱葉沈韓馮鄧曹彭鍾蔣蕭潘譚汪陸蘇盧唐孫魏方石余姚戴宋范杜丁傅江夏高林胡袁于董程呂阮莊簡連康雷畢翁游伍古屈甄聶湯岑霍龍莫嚴龔區丘韋麥尹駱黎尤"
)
_ORG_TAIL = "會|公司|中心|銀行|部門|職員|客戶|集團|機構|協會|基金|學校|醫院|警署|政府"
_COMPOUND = "歐陽|司馬|上官|諸葛|令狐|皇甫|慕容|司徒|軒轅"
_ROLE = "經理|主任|董事|總監|監事|專員|助理|顧問|律師|醫生|老師|警官|隊長|組長|文員|店長|小姐|先生|太太"
_NAME_TOKEN = (
    f"(?:(?:{_COMPOUND})[\\u4e00-\\u9fff]{{1,2}}"
    f"|[{_SURNAME}](?!{_ORG_TAIL})(?!{_ROLE})[\\u4e00-\\u9fff]{{1,2}}"
    f"|阿[\\u4e00-\\u9fff])"
)
_NAME_RE = re.compile(
    "(我[係是]|本人)"
    "(?!防騙|防骗|反詐|反诈|銀行|银行|警察|公安|官方|協調|协调|客服|職員|职员|新聞|新闻|政府|入境|海關|海关|順豐|顺丰|whatsapp)"
    f"({_NAME_TOKEN})"
)
# ASCII edges, matching JavaScript \b. Digit atoms are [0-9], matching
# JavaScript \d. re.ASCII stays off so \s and \S stay wide.
_W_BEFORE = r"(?<![A-Za-z0-9_])"
_W_AFTER = r"(?![A-Za-z0-9_])"
_MASK_RULES: tuple[tuple[str, re.Pattern[str], int], ...] = (
    (
        "email",
        re.compile(
            _W_BEFORE + r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}" + _W_AFTER,
            re.I,
        ),
        False,
    ),
    (
        "id",
        re.compile(
            _W_BEFORE + r"[A-Z]{1,2}[0-9]{6}\s*\(?[0-9A]\)?" + _W_AFTER,
            re.I,
        ),
        False,
    ),
    ("id", re.compile(_W_BEFORE + r"[0-9]{17}[0-9Xx]" + _W_AFTER), False),
    (
        "phone",
        re.compile(r"(?:\+|00)?852[\s-]*[45679][0-9]{3}[\s-]?[0-9]{4}" + _W_AFTER),
        False,
    ),
    ("phone", re.compile(r"(?<![0-9])[45679][0-9]{3}[\s-]?[0-9]{4}(?![0-9])"), False),
    ("phone", re.compile(r"(?<![0-9])(?:\+?[0-9][0-9\s-]{7,20}[0-9])(?![0-9])"), False),
    ("account", re.compile(r"(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])"), False),
    (
        "account",
        re.compile(
            r"(?:戶口|户口|帳號|账号|帳戶|账户|卡號|卡号|a/c(?:\s*no\.?)?|account(?:\s*(?:no\.?|number))?)"
            r"\s*[:：#]?\s*([0-9\s-]{6,24})",
            re.I,
        ),
        1,
    ),
    (
        "account",
        re.compile(
            rf"(?:{_W_BEFORE}payme{_W_AFTER}|轉數快|转数快|{_W_BEFORE}fps{_W_AFTER})"
            r"(?:\s*(?:id|號碼|号码|戶口|户口|帳號|账号))?\s*[:：#]?\s*(?!https?:[/\\]+)([A-Z0-9_+-][A-Z0-9._+-]{3,31}|[0-9]{4}\s+[0-9]{4})",
            re.I,
        ),
        1,
    ),
)
_OTP_NEAR = re.compile(
    rf"(?:驗證碼|验证码|一次性密碼|一次性密码|密碼|密码|{_W_BEFORE}code{_W_AFTER}|{_W_BEFORE}otp{_W_AFTER})"
    r"[^0-9]{0,16}([0-9]{4,8})(?![0-9])",
    re.I,
)
_OTP_BARE = re.compile(r"(?<![0-9])[0-9]{6,8}(?![0-9])")
_SCHEME_PREFIX_RE = re.compile(r"^https?:[/\\]+", re.I)
_URL_RE = re.compile(r"https?:[/\\]+[^\s<>\"'）)】]+", re.I)
_WWW_RE = re.compile(_W_BEFORE + r"www[.。｡][^\s<>\"'）)】]+", re.I)
_SHORT_RE = re.compile(
    _W_BEFORE
    + r"((?:wa[.。｡]me|t[.。｡]me|bit[.。｡]ly|tinyurl[.。｡]com)[/\\])([A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+)",
    re.I,
)


def _spans_from_regex(
    text: str,
    pattern: re.Pattern[str],
    label: str,
    group: int = 0,
) -> list[dict]:
    spans = []
    for match in pattern.finditer(text):
        if group:
            if match.group(group) is None:
                continue
            start, end = match.start(group), match.end(group)
        else:
            start, end = match.start(), match.end()
        if end > start:
            spans.append({"start": start, "end": end, "label": label})
    return spans


def _otp_spans(text: str) -> list[dict]:
    return _spans_from_regex(text, _OTP_NEAR, "otp", 1) + _spans_from_regex(
        text, _OTP_BARE, "otp", 0
    )


def _nfkc_for_url_scan(text: str) -> tuple[str, list[int], list[int]]:
    """NFKC-fold full-width URL characters while preserving full-width parens as delimiters."""
    chunks: list[list] = []
    for idx, ch in enumerate(text):
        folded = ch if ch in ("\uff08", "\uff09") else unicodedata.normalize("NFKC", ch)
        if chunks and ch not in ("\uff08", "\uff09") and chunks[-1][2] not in ("\uff08", "\uff09"):
            combined = unicodedata.normalize("NFKC", chunks[-1][2] + ch)
            if combined != chunks[-1][3] + folded:
                chunks[-1][1] = idx + 1
                chunks[-1][2] += ch
                chunks[-1][3] = combined
                continue
        chunks.append([idx, idx + 1, ch, folded])
    out_parts: list[str] = []
    map_start: list[int] = []
    map_end: list[int] = []
    for start, end, _raw, folded in chunks:
        out_parts.append(folded)
        for _ in folded:
            map_start.append(start)
            map_end.append(end)
    return "".join(out_parts), map_start, map_end


def _normalize_for_urlparse(raw: str) -> str:
    scheme_match = _SCHEME_PREFIX_RE.match(raw)
    if scheme_match:
        scheme = raw[: raw.index(":")].lower()
        rest = raw[scheme_match.end() :]
    else:
        scheme = "https"
        rest = raw
    return f"{scheme}://{rest.replace(chr(92), '/')}"


def _url_authority_bounds(raw: str) -> tuple[int, int, int, int] | None:
    scheme_match = _SCHEME_PREFIX_RE.match(raw)
    user_at = scheme_match.end() if scheme_match else 0
    path_at = len(raw)
    for delim in ("/", "\\", "?", "#"):
        idx = raw.find(delim, user_at)
        if idx >= 0 and idx < path_at:
            path_at = idx
    authority = raw[user_at:path_at]
    if not authority:
        return None
    at_rel = authority.rfind("@")
    at = user_at + at_rel if at_rel >= 0 else -1
    host_start = at + 1 if at >= 0 else user_at
    if host_start >= path_at:
        return None
    return user_at, at, host_start, path_at


def _url_spans(text: str) -> list[dict]:
    from urllib.parse import urlparse

    norm, map_start, map_end = _nfkc_for_url_scan(text)
    if not norm:
        return []

    def _map_span(start: int, end: int, replacement: str | None = None) -> dict:
        item: dict = {
            "start": map_start[start],
            "end": map_end[end - 1],
            "label": "url",
        }
        if replacement is not None:
            item["replacement"] = replacement
        return item

    spans = []
    for pattern in (_URL_RE, _WWW_RE):
        for match in pattern.finditer(norm):
            raw = match.group(0)
            try:
                hostname = urlparse(_normalize_for_urlparse(raw)).hostname
            except ValueError:
                hostname = None
            bounds = _url_authority_bounds(raw) if hostname else None
            if bounds is None:
                spans.append(_map_span(match.start(), match.end()))
                continue
            user_at, at, _host_start, path_at = bounds
            if at > user_at:
                spans.append(_map_span(match.start() + user_at, match.start() + at))
            if path_at < len(raw):
                spans.append(_map_span(match.start() + path_at, match.end(), replacement=" XXX"))
    for match in _SHORT_RE.finditer(norm):
        prefix, secret = match.group(1), match.group(2)
        if secret:
            start = match.start() + len(prefix)
            spans.append(_map_span(start, start + len(secret)))
    return spans


def _name_spans(text: str) -> list[dict]:
    spans = []
    for match in _NAME_RE.finditer(text):
        name = match.group(2) or ""
        prefix = match.group(1) or ""
        if name:
            start = match.start() + len(prefix)
            spans.append({"start": start, "end": start + len(name), "label": "name"})
    return spans


def merge_mask_spans(spans: list[dict]) -> list[dict]:
    ordered = sorted(
        (
            span
            for span in spans
            if isinstance(span, dict)
            and isinstance(span.get("start"), int)
            and isinstance(span.get("end"), int)
            and span["end"] > span["start"]
        ),
        key=lambda span: (span["start"], -(span["end"] - span["start"])),
    )
    merged: list[dict] = []
    for span in ordered:
        if merged and span["start"] < merged[-1]["end"]:
            if span["end"] > merged[-1]["end"]:
                merged[-1]["end"] = span["end"]
            continue
        item = {
            "start": span["start"],
            "end": span["end"],
            "label": span.get("label") or "pii",
        }
        if span.get("replacement"):
            item["replacement"] = span["replacement"]
        merged.append(item)
    return merged


_ORDER_CONTEXT_RE = re.compile(
    r"(?:訂單(?:編號)?|單號|預約(?:編號)?|參考編號|order(?:\s*(?:no\.?|number))?|booking|reference)"
    r"\s*[:：#]?\s*$",
    re.I,
)


def _drop_order_reference_spans(text: str, spans: list[dict]) -> list[dict]:
    """Order/reference numbers are contextual identifiers, not OTPs or phones."""
    filtered = []
    for span in spans:
        covered = text[span["start"] : span["end"]]
        prefix = text[max(0, span["start"] - 24) : span["start"]]
        if re.fullmatch(r"[0-9\s-]+", covered) and _ORDER_CONTEXT_RE.search(prefix):
            continue
        filtered.append(span)
    return filtered


def find_mask_spans(text: str) -> list[dict]:
    """Training-label ranges. Live /v1/mask does not call this."""
    body = "" if text is None else str(text)
    if not body:
        return []
    spans: list[dict] = []
    for label, pattern, group in _MASK_RULES:
        spans.extend(_spans_from_regex(body, pattern, label, group))
    spans.extend(_otp_spans(body))
    spans.extend(_url_spans(body))
    spans.extend(_name_spans(body))
    return merge_mask_spans(_drop_order_reference_spans(body, spans))


_SURROGATE = re.compile(r"[\ud800-\udfff]")
_NON_BMP = re.compile(r"[\U00010000-\U0010ffff]")


def _sanitize_surrogates(text: str) -> str:
    if not text:
        return ""
    # Replace lone UTF-16 surrogates 1:1 with U+FFFD so code-unit length stays identical.
    return _SURROGATE.sub("\ufffd", text)


def _to_utf16_spans(text: str, spans: list[dict]) -> list[dict]:
    """Python indexes are code points. The bot slices UTF-16 code units."""
    if not spans:
        return []
    # Only non-BMP code points add an extra unit. Lone surrogates still count as one.
    extra_units = [match.start() for match in _NON_BMP.finditer(text)]
    converted = []
    limit = len(text)
    for span in spans:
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
    return converted
