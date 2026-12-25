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


_FORMAT_CHAR_RE = re.compile(r"[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]")


def _nfkc_for_url_scan(text: str) -> tuple[str, list[int], list[int]]:
    """NFKC-fold full-width URL characters while preserving full-width parens as delimiters.

    Also strips zero-width/bidi format characters and folds common defanged forms
    (hxxp/hxxps, [.]) while mapping every output character back to its raw span.
    """
    chunks: list[list] = []
    for idx, ch in enumerate(text):
        if _FORMAT_CHAR_RE.fullmatch(ch):
            continue
        folded = ch if ch in ("\uff08", "\uff09") else unicodedata.normalize("NFKC", ch)
        if chunks and ch not in ("\uff08", "\uff09") and chunks[-1][2] not in ("\uff08", "\uff09"):
            combined = unicodedata.normalize("NFKC", chunks[-1][2] + ch)
            if combined != chunks[-1][3] + folded:
                chunks[-1][1] = idx + 1
                chunks[-1][2] += ch
                chunks[-1][3] = combined
                continue
        chunks.append([idx, idx + 1, ch, folded])
    chars: list[str] = []
    map_start: list[int] = []
    map_end: list[int] = []
    for start, end, _raw, folded in chunks:
        for folded_char in folded:
            chars.append(folded_char)
            map_start.append(start)
            map_end.append(end)
    raw_norm = "".join(chars)
    for i in range(len(chars) - 4):
        if (
            chars[i].lower() == "h"
            and chars[i + 1].lower() == "x"
            and chars[i + 2].lower() == "x"
            and chars[i + 3].lower() == "p"
            and (
                raw_norm[i + 4] == ":"
                or (
                    raw_norm[i + 4] in ("s", "S")
                    and i + 5 < len(raw_norm)
                    and raw_norm[i + 5] == ":"
                )
            )
        ):
            chars[i : i + 4] = ["h", "t", "t", "p"]
    out_chars: list[str] = []
    out_start: list[int] = []
    out_end: list[int] = []
    i = 0
    while i < len(chars):
        if chars[i] == "[" and i + 2 < len(chars) and chars[i + 1] == "." and chars[i + 2] == "]":
            out_chars.append(".")
            out_start.append(map_start[i])
            out_end.append(map_end[i + 2])
            i += 3
            continue
        out_chars.append(chars[i])
        out_start.append(map_start[i])
        out_end.append(map_end[i])
        i += 1
    return "".join(out_chars), out_start, out_end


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
_ORDER_COVERED_RE = re.compile(r"[0-9\s-]+")


def _drop_order_reference_spans(text: str, spans: list[dict]) -> list[dict]:
    """Order/reference numbers are contextual identifiers, not OTPs or phones."""
    filtered = []
    for span in spans:
        covered = text[span["start"] : span["end"]]
        prefix = text[max(0, span["start"] - 24) : span["start"]]
        if _ORDER_COVERED_RE.fullmatch(covered) and _ORDER_CONTEXT_RE.search(prefix):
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


# Live additions require both a field cue and a bounded value. In particular,
# the training helper's bare OTP/phone rules would swallow order references.
_FIELD_SEP = r"(?:\s*[係系是為为])?(?:\s*[:=])?\s*"
_PARTICLE = r"[嘅的呀啊啦㗎喎]"

# Keep the year together with the date even if the head only saw the day.
_YEAR = r"(?:[1一][9九]|[2二][0零〇])[\d零〇一二三四五六七八九]{2}"
_DATE_NUMBER = r"(?:\d{1,2}|[一二三四五六七八九十廿]{1,3})"
_MONTH_DAY = rf"{_DATE_NUMBER}\s*月(?:\s*(?:{_DATE_NUMBER}|初[一二三四五六七八九十])(?:\s*[日號号])?)?"
_MONTH_EN = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?"
    r"|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
)
_DAY_EN = r"\d{1,2}(?:st|nd|rd|th)?"
_BIRTH_VALUE = (
    rf"{_YEAR}\s*年(?:\s*{_MONTH_DAY})?|{_MONTH_DAY}"
    rf"|{_DAY_EN} +{_MONTH_EN} +{_YEAR}|{_MONTH_EN} +{_DAY_EN}(?:, +|，\s*| +){_YEAR}"
    rf"|{_YEAR}[-./]\d{{1,2}}[-./]\d{{1,2}}|\d{{1,2}}[-./]\d{{1,2}}[-./](?:{_YEAR}|\d{{2}})"
    rf"|{_YEAR}[-/]\d{{1,2}}|\d{{1,2}}/\d{{1,2}}"
    rf"|{_YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|{_YEAR}"
)
_BIRTH_FIELD = re.compile(
    rf"(?:生日|(?:(?<!\w)|[我他她佢]|本人)生[於于]|出[生世](?:日期?|年月日?|年份?|於|于)?"
    rf"|{_W_BEFORE}(?:d\.?o\.?b\.?|birth(?:day| ?date| year)|(?:date|year) of birth)(?: is)?"
    rf"|(?:^|{_W_BEFORE}(?:i|s?he) was )born(?: in| on)?)"
    rf"{_FIELD_SEP}({_BIRTH_VALUE})"
    r"(?![\dA-Za-z/-]|[.,]\d|\s*(?:(?:[港美歐欧澳日]|人民)?[元蚊圓圆幣币]|HKD|USD|RMB|CNY|[$%]))",
    re.I | re.M,
)
_BORN_AFTER = re.compile(
    rf"{_W_BEFORE}({_BIRTH_VALUE})\s*(?:出[生世]|生)(?!\s*[:=])(?=$|\W|{_PARTICLE}|[於于喺在])", re.I
)

# A surname and an end boundary keep a longer organisation or title intact.
_NAME_FIELD = (
    r"(?:我叫做?|(?<!公司)(?<![機机][構构])"
    r"(?:姓名|名字|全名|中文名|英文名|(?:本人|我[嘅個的]?)名)(?:叫做?)?)"
)
_CHINESE_NAME = re.compile(
    rf"(?:{_NAME_FIELD}|收件人|收[貨货]人|[聯联][絡络]人|我[係是]|本人叫?){_FIELD_SEP}"
    r"(?!阿[爸媽妈哥姐弟妹爺爷婆公姨叔嬸婶仔女])"
    rf"((?:{_COMPOUND}|欧阳|司马|[{_SURNAME}趙赵鄺冼陈黄张刘吴郑马罗杨许谢叶冯邓钟萧谭陆苏卢孙龙韓韩蔣蒋呂吕韋韦嚴严鄒邹歐欧])"
    rf"(?!{_ORG_TAIL}|{_ROLE}|银行|经理|职员|[議议][員员會会]|氏|師傅|女士|[記记長长](?=$|\W))"
    r"[\u3400-\u9fff]{1,2}?|阿[\u3400-\u9fff])"
    rf"(?=$|\W|先生|女士|小姐|太太|{_PARTICLE}|我?(?:生日|出[生世]|電話|住址|地址|住喺))"
)
_LATIN_WORD = (
    r"(?!(?i:bank|company|co|corp(?:oration)?|inc|ltd|limited|group|holdings?|trading|school|university|hospital"
    r"|police|services?|centre|center|department|association|foundation)\b)"
    r"(?:[A-Z][a-z]{1,24}|[A-Z]{2,24})(?:[-'’][A-Za-z]{1,16})?"
)
_LATIN_NAME = re.compile(
    rf"(?:{_NAME_FIELD}|(?i:{_W_BEFORE}my (?:full )?name is|^(?:full )?name[ \t]*:)){_FIELD_SEP}"
    rf"({_LATIN_WORD}(?:[ \t]+{_LATIN_WORD}){{0,3}})(?=[ \t]*(?:$|[.,;!?。，；！？(\n]))",
    re.M,
)

# Require a numbered street or a unit. A district or building name alone is ambiguous.
_ADDRESS_FIELD = (
    r"(?:住址|地址|[我家]住[喺在]?|屋企[喺在係是]|(?<![記记])住[喺在]|(?<!\w)住"
    rf"|{_W_BEFORE}(?i:address(?: is)?|I live at))"
)
_BUILDING_NUMBER = r"(?:\d{1,5}[A-Za-z]?|[零一二三四五六七八九十百廿兩两]{1,6})"
_UNIT = rf"(?:第\s*)?(?:{_BUILDING_NUMBER}|[A-Za-z甲乙丙丁])\s*(?:座|幢|棟|栋|樓|楼|層|层|室|單位|单元|/[Ff])"
_PLACE = r"[\u3400-\u9fff][\u3400-\u9fff \t]{0,24}"
_STREET = (
    rf"{_PLACE}(?:街|路|道[東东西南北中]?|巷|里|圍|围|徑|径|段|村|邨)\s*"
    rf"{_BUILDING_NUMBER}(?:[-至]{_BUILDING_NUMBER})?\s*[號号](?![碼码])"
)
_ADDRESS = re.compile(
    rf"{_ADDRESS_FIELD}{_FIELD_SEP}"
    rf"((?:{_STREET}(?:[,，]?\s*{_PLACE}(?:大廈|大厦|中心|樓|楼|閣|阁|苑|園|园))?"
    rf"|{_PLACE}\s*{_UNIT})(?:[,，]?\s*{_UNIT}){{0,4}}(?:\s*地下)?)"
)
_LATIN_ADDRESS = re.compile(
    rf"{_ADDRESS_FIELD}{_FIELD_SEP}"
    r"((?:(?:flat|unit) [a-z\d]{1,5}(?:,\s+|，\s*|\s+))?(?:\d{1,3}/f(?:,\s+|，\s*|\s+))?"
    r"\d{1,5}[a-z]?(?:[ \t]+[a-z][a-z'’-]{0,24}){1,4}[ \t]+"
    r"(?:street|st|road|rd|lane|avenue|ave|drive|way)\b(?: (?:central|east|west|north|south))?)",
    re.I,
)
_FIELD_RULES = (
    ("birth", _BIRTH_FIELD),
    ("birth", _BORN_AFTER),
    ("name", _CHINESE_NAME),
    ("name", _LATIN_NAME),
    ("address", _ADDRESS),
    ("address", _LATIN_ADDRESS),
)

# --- Deterministic high-precision verifiers (live additions) -----------------
_HKID_RE = re.compile(
    r"^[ \t]*([A-Za-z]{1,2})[ \t]*([0-9]{6})[ \t]*(?:\([ \t]*([0-9A-Za-z])[ \t]*\)|([0-9A-Za-z]))[ \t]*$"
)


def is_valid_hkid(raw: str) -> bool:
    """Validate a Hong Kong Identity Card number with its weighted mod-11 check digit."""
    if not isinstance(raw, str):
        return False
    match = _HKID_RE.fullmatch(raw)
    if not match:
        return False
    letters, digits = match.group(1).upper(), match.group(2)
    check = match.group(3) or match.group(4)
    if check is None:
        return False
    check = check.upper()
    if check == "A":
        check_value = 10
    elif check.isdigit():
        check_value = int(check)
    else:
        return False
    if len(letters) == 1:
        total = 36 * 9 + (ord(letters[0]) - 55) * 8
    else:
        total = (ord(letters[0]) - 55) * 9 + (ord(letters[1]) - 55) * 8
    for digit, weight in zip(digits, (7, 6, 5, 4, 3, 2), strict=True):
        total += int(digit) * weight
    total += check_value
    return total % 11 == 0


def is_valid_luhn_card(raw: str) -> bool:
    """Validate a 13-19 digit payment card number with the Luhn checksum."""
    if not isinstance(raw, str):
        return False
    body = raw.strip()
    if not body or body[0] == "+":
        return False
    if not re.fullmatch(r"[0-9](?:[0-9 -]*[0-9])?", body):
        return False
    if re.search(r"[ -]{2,}", body):
        return False
    digits = body.replace(" ", "").replace("-", "")
    if not 13 <= len(digits) <= 19:
        return False
    if digits[0] not in "23456":
        return False
    if len(set(digits)) == 1:
        return False
    total = 0
    for index, char in enumerate(reversed(digits)):
        value = int(char)
        if index % 2 == 1:
            value *= 2
            if value > 9:
                value -= 9
        total += value
    return total % 10 == 0


_REAL_TLDS = frozenset(
    {
        "com", "net", "org", "edu", "gov", "mil", "int", "info", "biz", "name",
        "pro", "mobi", "asia", "tel", "travel", "jobs", "cat", "coop", "aero",
        "museum", "post", "xxx", "hk", "cn", "tw", "mo", "uk", "us", "ca", "au",
        "nz", "sg", "my", "jp", "kr", "in", "id", "ph", "th", "vn", "de", "fr",
        "it", "es", "nl", "be", "ch", "at", "se", "no", "dk", "fi", "ie", "pt",
        "pl", "ru", "ua", "tr", "il", "ae", "sa", "za", "br", "mx", "ar", "cl",
        "io", "co", "me", "tv", "ai", "app", "dev", "xyz", "online", "site",
        "top", "club", "shop", "store", "email", "tech", "cloud", "link",
        "live", "life", "world", "today", "news", "bank", "cc",
    }
)

_HKID_CANDIDATE_RE = re.compile(
    _W_BEFORE
    + r"[A-Z]{1,2}[0-9]{6}[ \t]*(?:\([ \t]*[0-9A][ \t]*\)|[0-9A])"
    + _W_AFTER,
    re.I,
)

_EMAIL_STRICT_RE = re.compile(
    _W_BEFORE
    + r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}"
    + _W_AFTER,
)

_OBF_AT = r"[ \t]*(?:\([ \t]*at[ \t]*\)|\[[ \t]*at[ \t]*\]|\{[ \t]*at[ \t]*\})[ \t]*"
_OBF_DOT = r"[ \t]*(?:\([ \t]*dot[ \t]*\)|\[[ \t]*dot[ \t]*\]|\{[ \t]*dot[ \t]*\}|\.)[ \t]*"
_OBFUSCATED_EMAIL_RE = re.compile(
    _W_BEFORE
    + r"[A-Za-z0-9._%+-]+"
    + _OBF_AT
    + r"[A-Za-z0-9-]+(?:"
    + _OBF_DOT
    + r"[A-Za-z0-9-]+)*"
    + _OBF_DOT
    + r"[A-Za-z]{2,}"
    + _W_AFTER,
    re.I,
)

_HANDLE_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])@[A-Za-z0-9_]{1,}(?:\.[A-Za-z0-9_]+)*"
)

_HK_INTL_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9_+])\+852[ \t-]*(?:[2-9][0-9]{3}[ \t-]?[0-9]{4})(?![A-Za-z0-9_])"
)
_CN_INTL_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9_+])\+86[ \t-]*(?:"
    r"1[3-9][0-9](?:[ \t-]?[0-9]{4}){2}"
    r"|[1-9][0-9]{1,2}[ \t-]?[0-9]{3,4}[ \t-]?[0-9]{4}"
    r")(?![A-Za-z0-9_])"
)
_GENERIC_INTL_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9_+])\+(?!(?:852|86))[1-9][0-9]{0,2}"
    r"(?:(?:[ \t-]+[0-9]{1,4}){1,6}|[0-9]{4,12})"
    r"(?![0-9-]|[ \t]+[0-9]|[A-Za-z0-9_])",
)

_PHONE_CUE = (
    r"(?:手提電話|手機號碼|手機|手提|聯絡電話|聯絡|聯繫電話|聯繫|電話"
    r"|whatsapp|wechat|微信)"
)
_PHONE_CUE_RE = re.compile(
    _PHONE_CUE
    + r"[^0-9\n。！？!?；;，,]{1,20}?"
    + r"([2-9](?:[ \t-]*[0-9]){7})"
    + r"(?![ \t-]*[0-9])",
    re.I,
)

_ACCOUNT_CUE = (
    r"(?:中銀戶口|銀行戶口|戶口|户口|帳號|账号|帳戶|账户|卡號|卡号"
    r"|轉數快|转数快|[Ff][Pp][Ss]|[Pp]ay[Mm]e|a/c(?:[ \t]*no\.?)?"
    r"|account(?:[ \t]*(?:no\.?|number))?)"
)
_ACCOUNT_FILLER = (
    r"(?:[ \t]*(?:[:：=]|[轉转]數快|[Ff][Pp][Ss]|[Pp]ay[Mm]e|號碼|号码|ID|id)){0,3}[ \t]*"
)
_ACCOUNT_CUE_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    + _ACCOUNT_CUE
    + r"(?![A-Za-z0-9])"
    + _ACCOUNT_FILLER
    + r"([0-9]+(?:[ \t-]+[0-9]+)*)"
    + r"(?![0-9-]|[ \t]+[0-9])",
    re.I,
)

_OTP_CUE = (
    r"(?:驗證碼|验证码|一次性密碼|一次性密码|短訊密碼|短信密码|認證碼|认证码"
    r"|動態密碼|动态密码|安全碼|安全码|交易密碼|交易密码|登入密碼|登录密码"
    r"|密碼|密码"
    r"|"
    + _W_BEFORE
    + r"(?:otp|passcode|verification\s+code|security\s+code|login\s+code"
    r"|auth(?:entication)?\s+code|one[- ]time\s+(?:pass(?:code|word)|code)"
    r"|2fa(?:\s+code)?|sms\s+code)"
    + _W_AFTER
    + r")"
)
_OTP_CUE_RE = re.compile(
    _OTP_CUE
    + r"[^0-9\n。！？!?；;，,]{0,16}?"
    + r"(?<![0-9])([0-9]+(?:[ \t-][0-9]+){0,2})(?![0-9-])",
    re.I,
)
_OTP_UNIT_AFTER_RE = re.compile(
    r"[ \t]*(?:年|月|日|元|蚊|圓|圆|幣|币|HKD|USD|RMB|CNY|\$|%)",
    re.I,
)

_CARD_CANDIDATE_RE = re.compile(
    r"(?<![A-Za-z0-9_+])(?:[0-9][ -]?){12,18}[0-9](?![0-9A-Za-z_])"
)
_CARD_REJECT_CONTEXT_RE = re.compile(
    r"(?:訂單(?:編號)?|單號|編號|取件碼|包裹(?:編號)?|快遞(?:編號)?|追蹤(?:編號)?"
    r"|參考編號|預約(?:編號)?|交易(?:編號)?|發票|收據"
    r"|order(?:[ \t]*(?:no\.?|number))?|booking|reference|parcel|tracking"
    r"|pickup[ \t]*code|invoice|receipt|transaction|ref)"
    r"[ \t]*[:：#]?[ \t]*$",
    re.I,
)


def _add_span(spans: list[dict], start: int, end: int, label: str) -> None:
    if end > start:
        spans.append({"start": start, "end": end, "label": label})


_OBF_DOT_SPLIT_RE = re.compile(
    r"[ \t]*(?:\([ \t]*dot[ \t]*\)|\[[ \t]*dot[ \t]*\]|\{[ \t]*dot[ \t]*\}|\.)[ \t]*",
    re.I,
)


def _obfuscated_tld(text: str) -> str:
    last_end = 0
    for match in _OBF_DOT_SPLIT_RE.finditer(text):
        last_end = match.end()
    return text[last_end:].strip().lower()


def _find_high_precision_spans_folded(folded: str) -> list[dict]:
    if not folded:
        return []
    spans: list[dict] = []

    for match in _HKID_CANDIDATE_RE.finditer(folded):
        if is_valid_hkid(match.group(0)):
            _add_span(spans, match.start(), match.end(), "id")

    for pattern in (_EMAIL_STRICT_RE, _OBFUSCATED_EMAIL_RE):
        for match in pattern.finditer(folded):
            if pattern is _OBFUSCATED_EMAIL_RE and _obfuscated_tld(match.group(0)) not in _REAL_TLDS:
                continue
            _add_span(spans, match.start(), match.end(), "email")

    for pattern in (_HK_INTL_PHONE_RE, _CN_INTL_PHONE_RE, _GENERIC_INTL_PHONE_RE):
        for match in pattern.finditer(folded):
            digits = re.sub(r"[^0-9]", "", match.group(0))
            if 8 <= len(digits) <= 15:
                _add_span(spans, match.start(), match.end(), "phone")

    for match in _PHONE_CUE_RE.finditer(folded):
        if match.group(1) is not None:
            if _NUMERIC_DATE_TOKEN_RE.fullmatch(match.group(1)):
                continue
            _add_span(spans, match.start(1), match.end(1), "phone")

    for match in _ACCOUNT_CUE_RE.finditer(folded):
        if match.group(1) is not None:
            digits = re.sub(r"[^0-9]", "", match.group(1))
            if 8 <= len(digits) <= 18:
                _add_span(spans, match.start(1), match.end(1), "account")

    for match in _OTP_CUE_RE.finditer(folded):
        raw_value = match.group(1)
        digits = re.sub(r"[^0-9]", "", raw_value)
        start, end = match.start(1), match.end(1)
        if not 4 <= len(digits) <= 8:
            continue
        if _OTP_UNIT_AFTER_RE.match(folded, end):
            continue
        if _NUMERIC_DATE_TOKEN_RE.fullmatch(raw_value) or _NUMERIC_DATE_TOKEN_RE.fullmatch(digits):
            continue
        if any(
            date.start() < end and start < date.end()
            for date in _NUMERIC_DATE_TOKEN_RE.finditer(folded)
        ):
            continue
        prefix = folded[max(0, start - 48) : start]
        if _CARD_REJECT_CONTEXT_RE.search(prefix) or _ORDER_CONTEXT_RE.search(prefix):
            continue
        _add_span(spans, start, end, "otp")

    for match in _CARD_CANDIDATE_RE.finditer(folded):
        if not is_valid_luhn_card(match.group(0)):
            continue
        start, end = match.span()
        if any(span["start"] <= start and end <= span["end"] for span in spans):
            continue
        prefix = folded[max(0, start - 48) : start]
        if _CARD_REJECT_CONTEXT_RE.search(prefix):
            continue
        _add_span(spans, start, end, "card")

    return merge_mask_spans(spans)


def find_high_precision_spans(text: str) -> list[dict]:
    """Find structurally unambiguous PII checked by math or explicit cues."""
    body = "" if text is None else str(text)
    if not body:
        return []
    return _find_high_precision_spans_folded(body.translate(_WIDTH_FOLD))


# --- Atomic boundary snapping ------------------------------------------------
_CN_DATE_TOKEN_RE = re.compile(rf"(?<!\d){_YEAR}\s*年(?:\s*{_MONTH_DAY})?")
_NUMERIC_DATE_TOKEN_RE = re.compile(
    r"(?<![\d.])(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2}))(?![\d.])"
)
_EN_DATE_TOKEN_RE = re.compile(
    rf"(?<![A-Za-z0-9])(?:{_DAY_EN}[ \t]+{_MONTH_EN}[ \t]+\d{{4}}"
    rf"|{_MONTH_EN}[ \t]+{_DAY_EN}(?:,[ \t]*|[ \t]*，[ \t]*|[ \t]+)\d{{4}})(?![A-Za-z0-9])",
    re.I,
)


def _token_spans(text: str, patterns) -> list[tuple[int, int]]:
    tokens = []
    for pattern in patterns:
        for match in pattern.finditer(text):
            tokens.append((match.start(), match.end()))
    return tokens


def _inside_any(span: dict, tokens: list[tuple[int, int]]) -> tuple[int, int] | None:
    start, end = span["start"], span["end"]
    best = None
    for token_start, token_end in tokens:
        if token_start <= start and end <= token_end and (start, end) != (token_start, token_end):
            if best is None or (token_end - token_start) < (best[1] - best[0]):
                best = (token_start, token_end)
    return best


def _expand_numeric_boundaries(text: str, start: int, end: int) -> tuple[int, int]:
    length = len(text)

    def is_digit(index: int) -> bool:
        return 0 <= index < length and "0" <= text[index] <= "9"

    def is_sep(index: int) -> bool:
        return 0 <= index < length and text[index] in (" ", "\t", "-")

    if start < end and is_digit(start):
        while start > 0:
            if is_digit(start - 1):
                start -= 1
            elif is_sep(start - 1) and is_digit(start - 2):
                start -= 1
            else:
                break
    if start < end and is_digit(end - 1):
        while end < length:
            if is_digit(end):
                end += 1
            elif is_sep(end) and is_digit(end + 1):
                end += 1
            else:
                break
    return start, end


def _apply_lure_guard(text: str, spans: list[dict]) -> list[dict]:
    if not spans:
        return []
    from pii_mask_head import clear_lure_chars

    flags = [False] * len(text)
    labels: list[str] = [""] * len(text)
    protected = [False] * len(text)
    for span in spans:
        start = max(0, int(span["start"]))
        end = min(len(text), int(span["end"]))
        label = span.get("label") or "pii"
        for index in range(start, end):
            flags[index] = True
            if not labels[index]:
                labels[index] = label
            if label in ("email", "url"):
                protected[index] = True
    clear_lure_chars(text, flags)
    for index, keep in enumerate(protected):
        if keep:
            flags[index] = True
    out: list[dict] = []
    index = 0
    while index < len(text):
        if flags[index]:
            end = index + 1
            while end < len(text) and flags[end]:
                end += 1
            out.append({"start": index, "end": end, "label": labels[index] or "pii"})
            index = end
        else:
            index += 1
    return out


def _snap_atomic_span_boundaries_folded(folded: str, spans: list[dict]) -> list[dict]:
    if not folded or not spans:
        return []
    email_tokens = _token_spans(folded, (_EMAIL_STRICT_RE, _OBFUSCATED_EMAIL_RE))
    date_tokens = _token_spans(folded, (_CN_DATE_TOKEN_RE, _NUMERIC_DATE_TOKEN_RE, _EN_DATE_TOKEN_RE))
    handle_tokens = _token_spans(folded, (_HANDLE_TOKEN_RE,))

    snapped: list[dict] = []
    for span in spans:
        if not isinstance(span, dict):
            continue
        start, end = span.get("start"), span.get("end")
        if not isinstance(start, int) or not isinstance(end, int):
            continue
        start = max(0, start)
        end = min(len(folded), end)
        if end <= start:
            continue
        item = dict(span)
        semantic = False
        for tokens in (email_tokens, date_tokens, handle_tokens):
            contained = _inside_any({"start": start, "end": end}, tokens)
            if contained is not None:
                start, end = contained
                semantic = True
                break
        if not semantic:
            start, end = _expand_numeric_boundaries(folded, start, end)
        item["start"], item["end"] = start, end
        snapped.append(item)
    snapped = merge_mask_spans(snapped)
    snapped = _apply_lure_guard(folded, snapped)
    return _drop_order_reference_spans(folded, snapped)


def snap_atomic_span_boundaries(text: str, spans: list[dict]) -> list[dict]:
    """Expand model spans clipping an atomic identifier/date/email token."""
    body = "" if text is None else str(text)
    if not body or not spans:
        return []
    folded = body.translate(_WIDTH_FOLD)
    return _snap_atomic_span_boundaries_folded(folded, spans)


# Fold full-width ASCII 1:1 so offsets stay valid; keep U+FF0C (，) as a clause
# delimiter so dates like "1952-09-08，18歲" do not trigger the decimal guard.
_WIDTH_FOLD = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F) if code != 0xFF0C}


def _finalize_mask_spans(text: str, model_spans: list[dict]) -> list[dict]:
    """Union explicit fields with successful head output before converting offsets."""
    folded = text.translate(_WIDTH_FOLD)
    spans = _snap_atomic_span_boundaries_folded(folded, model_spans or [])
    spans.extend(_find_high_precision_spans_folded(folded))
    extra = []
    for label, pattern in _FIELD_RULES:
        extra.extend(_spans_from_regex(folded, pattern, label, 1))
    spans.extend(extra)
    spans = merge_mask_spans(spans)
    spans = _drop_order_reference_spans(folded, spans)
    return _to_utf16_spans(text, spans)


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
