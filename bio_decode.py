"""BIO span/flag decoding, CRF/Viterbi helpers, and NumPy math."""
from __future__ import annotations

import math
import re
import sys

LURE_WORDS = (
    "驗證碼",
    "验证码",
    "轉帳",
    "转账",
    "轉賬",
    "密碼",
    "密码",
    "防騙",
    "防骗",
    "小心",
    "新聞",
    "新闻",
    "轉數快",
    "转数快",
    "FPS",
    "fps",
    "PayMe",
    "payme",
    "WhatsApp",
    "whatsapp",
    "OTP",
    "otp",
    "code",
    "CODE",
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
    "hsbc",
    "BOCHK",
    "bochk",
    "DBS",
    "dbs",
    "HKMA",
    "hkma",
    "AlipayHK",
    "alipayhk",
    "Octopus",
    "octopus",
    "Carousell",
    "carousell",
)

_LURE_STOP_BEFORE = set(",，。:：;；!！?？()（）\"'「」『』")
_NAME_PREFIX_CHARS = set(
    "陳李黃張劉周吳鄭王何梁馬羅蔡楊許謝郭洪曾邱廖賴徐朱葉沈韓馮鄧曹彭鍾蔣蕭潘譚汪陸蘇盧唐孫魏方石余姚戴宋范杜丁傅江夏高林胡袁于董程呂阮莊簡連康雷畢翁游伍古屈甄聶湯岑霍龍莫嚴龔區丘韋麥尹駱黎尤陽馬官葛狐甫容徒轅阿abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-"
)
_DOMAIN_DOT_RE = re.compile(r"[A-Za-z0-9-]\.[A-Za-z]{2,}")
_ASCII_WORD_EDGE_CHARS = frozenset("_-")

def _is_ascii_identifier_char(char: str) -> bool:
    return char.isascii() and char.isalnum()

def _ascii_word_edge_break(text: str, idx: int, end: int) -> bool:
    if idx > 0:
        left = text[idx - 1]
        if _is_ascii_identifier_char(left) or left in _ASCII_WORD_EDGE_CHARS:
            return True
        if left == "." and idx >= 2 and _is_ascii_identifier_char(text[idx - 2]):
            return True
    if end < len(text):
        right = text[end]
        if _is_ascii_identifier_char(right) or right in _ASCII_WORD_EDGE_CHARS:
            return True
        if right == "." and end + 1 < len(text) and _is_ascii_identifier_char(text[end + 1]):
            return True
    return False

def _enclosing_flagged_span(flags: list[bool], idx: int, end: int) -> tuple[int, int]:
    run_start = idx
    while run_start > 0 and flags[run_start - 1]:
        run_start -= 1
    run_end = end
    while run_end < len(flags) and flags[run_end]:
        run_end += 1
    return run_start, run_end

def clear_lure_chars(text: str, flags: list[bool]) -> list[bool]:
    """A mask head must not hide the words the later model uses as evidence,
    nor unmask lure substrings embedded inside a flagged PII entity (name/email/URL).
    """
    for word in LURE_WORDS:
        start = 0
        while True:
            idx = text.find(word, start)
            if idx < 0:
                break
            end = idx + len(word)
            run_start, run_end = _enclosing_flagged_span(flags, idx, end)
            span_slice = text[run_start:run_end]
            inside_url_or_email = (
                "@" in span_slice
                or "/" in span_slice
                or _DOMAIN_DOT_RE.search(span_slice) is not None
            )
            ascii_boundary_break = word.isascii() and _ascii_word_edge_break(
                text, idx, end
            )
            preceded_by_name_char = (
                idx > 0
                and flags[idx - 1]
                and (
                    text[idx - 1] in _NAME_PREFIX_CHARS
                    or (
                        idx >= 2
                        and flags[idx - 2]
                        and text[idx - 2] in _NAME_PREFIX_CHARS
                        and not text[idx - 1].isspace()
                        and not text[idx - 1].isdigit()
                        and text[idx - 1] not in _LURE_STOP_BEFORE
                    )
                )
            )
            if (
                not inside_url_or_email
                and not preceded_by_name_char
                and not ascii_boundary_break
            ):
                for pos in range(idx, end):
                    if pos < len(flags) and not text[pos].isdigit():
                        flags[pos] = False
            start = end
    return flags

def spans_from_flags(text: str, flags: list[bool], label: str = "model") -> list[dict]:
    spans = []
    index = 0
    length = len(text)
    while index < length:
        if index < len(flags) and flags[index] and not text[index].isspace():
            end = index + 1
            while end < length and end < len(flags) and flags[end]:
                end += 1
            stop = end
            while stop > index and text[stop - 1].isspace():
                stop -= 1
            # Supported PII atoms are multi-character; isolated one-character flags are token-boundary noise.
            if stop - index > 1:
                spans.append({"start": index, "end": stop, "label": label})
            index = end
        else:
            index += 1
    return spans

def flags_from_offsets(text: str, offsets, probs, threshold: float) -> list[bool]:
    flags = [False] * len(text)
    for span, prob in zip(offsets, probs, strict=True):
        if prob < threshold:
            continue
        start, end = int(span[0]), int(span[1])
        if end <= start:
            continue
        for pos in range(max(0, start), min(len(text), end)):
            flags[pos] = True
    clear_lure_chars(text, flags)
    return flags

def flags_from_window_offsets(
    text: str,
    window_offsets,
    window_probs,
    threshold: float,
) -> list[bool]:
    """Combine overlapping window token probabilities by union (any window flagging masks the character)."""
    flat_offsets = [span for win in window_offsets for span in win]
    flat_probs = [prob for win in window_probs for prob in win]
    return flags_from_offsets(text, flat_offsets, flat_probs, threshold)

TYPED_BIO_HEAD_TYPE = "typed_bio_linear_viterbi"
BIO_CRF_HEAD_TYPE = "bio_lora_crf_v1"
BIO_CRF_HEAD_ALIASES = frozenset({"bio_lora_crf_v1", "bio_lora_crf"})
DEFAULT_CRF_ILLEGAL_SCORE = -1e4
CRF_FORCE_O_SCORE = -1e9
HEAD_LAYER_NORM_EPS = 1e-5
BIO_LABELS = (
    "O",
    "B-PHONE",
    "I-PHONE",
    "B-NAME",
    "I-NAME",
    "B-OTP",
    "I-OTP",
    "B-ID",
    "I-ID",
    "B-DOB",
    "I-DOB",
    "B-ADDR",
    "I-ADDR",
    "B-CARD",
    "I-CARD",
    "B-ACCT",
    "I-ACCT",
    "B-EMAIL",
    "I-EMAIL",
    "B-SOCIAL",
    "I-SOCIAL",
    "B-URL",
    "I-URL",
)

def _to_numpy_array(value):
    import numpy as np
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "cpu"):
        value = value.cpu()
    if hasattr(value, "numpy"):
        value = value.numpy()
    return np.asarray(value, dtype=np.float32)

_FLOAT64_CACHE_MAX_BYTES = 1_000_000

def _cached_float64_attr(owner, source_name: str, cache_name: str):
    import numpy as np
    cached = getattr(owner, cache_name, None)
    if cached is not None:
        return cached
    converted = np.asarray(getattr(owner, source_name), dtype=np.float64)
    if converted.nbytes < _FLOAT64_CACHE_MAX_BYTES:
        setattr(owner, cache_name, converted)
    return converted

def _resolve_bio_temperature(temperature, classes: int):
    import math
    import numbers
    import numpy as np
    def one(value):
        if isinstance(value, bool) or not isinstance(value, numbers.Real):
            raise ValueError(
                f"invalid mask temperature: {temperature!r} "
                "(expected positive finite number or per-class list)"
            )
        number = float(value)
        if not math.isfinite(number) or number <= 0.0:
            raise ValueError(
                f"invalid mask temperature: {temperature!r} "
                "(expected positive finite number or per-class list)"
            )
        return number
    if isinstance(temperature, (bool, numbers.Real)):
        scalar = one(temperature)
        return scalar, np.full(classes, scalar, dtype=np.float32)
    if hasattr(temperature, "ndim") and int(temperature.ndim) == 0 and hasattr(temperature, "item"):
        scalar = one(temperature.item())
        return scalar, np.full(classes, scalar, dtype=np.float32)
    try:
        values = list(temperature)
    except TypeError as exc:
        raise ValueError(
            f"invalid mask temperature: {temperature!r} "
            "(expected positive finite number or per-class list)"
        ) from exc
    if len(values) != classes:
        raise ValueError(
            f"per-class temperature length {len(values)} does not match {classes} classes"
        )
    parsed = [one(value) for value in values]
    return parsed, np.asarray(parsed, dtype=np.float32)

def _o_index(labels) -> int:
    try:
        return list(labels).index("O")
    except ValueError:
        return 0

def _bio_transitions(labels):
    o_idx = _o_index(labels)
    label_to_idx = {label: index for index, label in enumerate(labels)}
    i_prev: dict[int, tuple[int, int]] = {}
    for index, label in enumerate(labels):
        if label.startswith("I-"):
            span_type = label[2:]
            i_prev[index] = (
                label_to_idx.get(f"B-{span_type}", o_idx),
                label_to_idx.get(f"I-{span_type}", index),
            )
    return o_idx, i_prev

def is_bio_crf_head_type(value) -> bool:
    if value is None:
        return False
    return str(value).strip() in BIO_CRF_HEAD_ALIASES

def bio_allowed_masks(labels=None):
    import numpy as np
    label_list = [str(label) for label in (BIO_LABELS if labels is None else labels)]
    count = len(label_list)
    o_index = label_list.index("O") if "O" in label_list else 0
    allowed = np.zeros((count, count), dtype=bool)
    start_allowed = np.ones(count, dtype=bool)
    for prev_index, prev_label in enumerate(label_list):
        for next_index, next_label in enumerate(label_list):
            if next_label.startswith("I-"):
                span_type = next_label[2:]
                allowed[prev_index, next_index] = prev_label in (
                    f"B-{span_type}",
                    f"I-{span_type}",
                )
            else:
                allowed[prev_index, next_index] = True
    for index, label in enumerate(label_list):
        if label.startswith("I-"):
            start_allowed[index] = False
    return allowed, start_allowed, o_index

def _logsumexp_numpy(values, axis: int):
    import numpy as np
    values = np.asarray(values, dtype=np.float64)
    max_value = np.max(values, axis=axis, keepdims=True)
    max_value = np.where(np.isfinite(max_value), max_value, 0.0)
    shifted = values - max_value
    total = np.sum(np.exp(shifted), axis=axis, keepdims=True)
    return np.squeeze(max_value + np.log(np.maximum(total, 1e-300)), axis=axis)

def _effective_crf_matrices(
    count: int,
    transitions,
    start_transitions,
    end_transitions,
    allowed_transitions,
    allowed_start,
    illegal_score: float,
    labels,
):
    import numpy as np
    need_default_allowed = allowed_transitions is None
    need_default_start = allowed_start is None
    default_o = 0
    default_allowed = None
    default_start = None
    if labels is not None:
        label_list = [str(label) for label in labels]
        if len(label_list) != count:
            if need_default_allowed or need_default_start:
                default_allowed = np.ones((count, count), dtype=bool)
                default_start = np.ones(count, dtype=bool)
        else:
            if "O" in label_list:
                default_o = label_list.index("O")
            if need_default_allowed or need_default_start:
                default_allowed, default_start, _ = bio_allowed_masks(label_list)
    elif need_default_allowed or need_default_start:
        if count == len(BIO_LABELS):
            default_allowed, default_start, _ = bio_allowed_masks(BIO_LABELS)
        else:
            default_allowed = np.ones((count, count), dtype=bool)
            default_start = np.ones(count, dtype=bool)
    if allowed_transitions is None:
        allowed_transitions = default_allowed
    else:
        allowed_transitions = np.asarray(allowed_transitions, dtype=bool)
    if allowed_start is None:
        allowed_start = default_start
    else:
        allowed_start = np.asarray(allowed_start, dtype=bool)
    trans = np.asarray(transitions, dtype=np.float64)
    start = np.asarray(start_transitions, dtype=np.float64)
    end = np.asarray(end_transitions, dtype=np.float64)
    trans_eff = np.where(allowed_transitions, trans, float(illegal_score))
    start_eff = np.where(allowed_start, start, float(illegal_score))
    return trans_eff, start_eff, end, allowed_transitions, allowed_start, default_o

def _logsumexp_step_inplace(buffer, axis: int, out):
    import numpy as np
    max_value = np.max(buffer, axis=axis, keepdims=True)
    max_value = np.where(np.isfinite(max_value), max_value, 0.0)
    np.subtract(buffer, max_value, out=buffer)
    np.exp(buffer, out=buffer)
    total = np.sum(buffer, axis=axis, keepdims=True)
    np.maximum(total, 1e-300, out=total)
    np.log(total, out=total)
    np.add(max_value, total, out=total)
    np.copyto(out, np.squeeze(total, axis=axis))

def _prepare_crf_emissions(emissions, force_o_mask, o_index: int):
    import numpy as np
    em = np.asarray(emissions, dtype=np.float64)
    if em.ndim != 2:
        raise ValueError("emissions must be 2-D [tokens, classes]")
    if force_o_mask is not None:
        forced_mask = np.asarray(force_o_mask, dtype=bool)
        if forced_mask.shape[0] != em.shape[0]:
            raise ValueError("force_o_mask length does not match emissions")
        if forced_mask.any():
            em = em.copy()
            rows = np.nonzero(forced_mask)[0]
            o_values = em[rows, o_index].copy()
            em[rows, :] = CRF_FORCE_O_SCORE
            em[rows, o_index] = o_values
    return em

def _crf_marginals_from_matrices(em, trans_eff, start_eff, end):
    import numpy as np
    length, count = em.shape
    if length == 0:
        return np.zeros((0, count), dtype=np.float64)
    log_alpha = np.zeros((length, count), dtype=np.float64)
    np.add(start_eff, em[0], out=log_alpha[0])
    step = np.empty((count, count), dtype=np.float64)
    for position in range(1, length):
        np.add(log_alpha[position - 1][:, None], trans_eff, out=step)
        _logsumexp_step_inplace(step, 0, log_alpha[position])
        np.add(log_alpha[position], em[position], out=log_alpha[position])
    log_z = float(_logsumexp_numpy(log_alpha[-1] + end, axis=0))
    log_beta = np.zeros((length, count), dtype=np.float64)
    log_beta[length - 1] = end
    suffix = np.empty(count, dtype=np.float64)
    for position in range(length - 2, -1, -1):
        np.add(em[position + 1], log_beta[position + 1], out=suffix)
        np.add(trans_eff, suffix[None, :], out=step)
        _logsumexp_step_inplace(step, 1, log_beta[position])
    np.add(log_alpha, log_beta, out=log_alpha)
    np.subtract(log_alpha, log_z, out=log_alpha)
    np.exp(log_alpha, out=log_alpha)
    probs = log_alpha
    row_sums = np.maximum(probs.sum(axis=1, keepdims=True), 1e-300)
    probs /= row_sums
    return probs

def _crf_marginal_pii_from_matrices(em, trans_eff, start_eff, end, o_index: int):
    import numpy as np
    marginals = _crf_marginals_from_matrices(em, trans_eff, start_eff, end)
    if marginals.shape[0] == 0:
        return np.zeros(0, dtype=np.float32)
    return (1.0 - marginals[:, o_index]).astype(np.float32)

def _viterbi_decode_emissions(em, trans_eff, start_eff, end) -> list[int]:
    import numpy as np
    length, count = em.shape
    dp = start_eff + em[0]
    back = np.zeros((length, count), dtype=np.int64)
    columns = np.arange(count)
    candidates = np.empty((count, count), dtype=np.float64)
    for position in range(1, length):
        np.add(dp[:, None], trans_eff, out=candidates)
        best_prev = np.argmax(candidates, axis=0)
        back[position] = best_prev
        best_scores = candidates[best_prev, columns]
        np.add(best_scores, em[position], out=best_scores)
        dp = best_scores
    path = [0] * length
    path[length - 1] = int(np.argmax(dp + end))
    for position in range(length - 1, 0, -1):
        path[position - 1] = int(back[position, path[position]])
    return path

def crf_marginal_pii_probs(
    emissions,
    transitions,
    start_transitions,
    end_transitions,
    allowed_transitions=None,
    allowed_start=None,
    illegal_score: float = DEFAULT_CRF_ILLEGAL_SCORE,
    labels=None,
    o_index=None,
):
    import numpy as np
    em = np.asarray(emissions, dtype=np.float64)
    if em.ndim != 2:
        raise ValueError("emissions must be 2-D [tokens, classes]")
    length, count = em.shape
    trans_eff, start_eff, end, _allowed, _allowed_start, default_o = _effective_crf_matrices(
        count,
        transitions,
        start_transitions,
        end_transitions,
        allowed_transitions,
        allowed_start,
        illegal_score,
        labels,
    )
    if o_index is None:
        if labels is not None:
            label_list = [str(label) for label in labels]
            o_index = label_list.index("O") if "O" in label_list else 0
        else:
            o_index = default_o
    if length == 0:
        return np.zeros(0, dtype=np.float32)
    marginals = _crf_marginals_from_matrices(em, trans_eff, start_eff, end)
    return (1.0 - marginals[:, o_index]).astype(np.float32)

def viterbi_decode_crf(
    emissions,
    transitions,
    start_transitions,
    end_transitions,
    allowed_transitions=None,
    allowed_start=None,
    illegal_score: float = DEFAULT_CRF_ILLEGAL_SCORE,
    force_o_mask=None,
    o_index=None,
    labels=None,
    temperature=1.0,
    threshold=None,
) -> list[int]:
    import numpy as np
    em = np.asarray(emissions, dtype=np.float64)
    if em.ndim != 2:
        raise ValueError("emissions must be 2-D [tokens, classes]")
    if temperature is None:
        temp = 1.0
    else:
        if isinstance(temperature, bool) or not isinstance(temperature, (int, float)):
            raise ValueError(f"invalid CRF temperature: {temperature!r}")
        temp = float(temperature)
        if not math.isfinite(temp) or temp <= 0.0:
            raise ValueError(f"invalid CRF temperature: {temperature!r}")
    if temp != 1.0:
        em = em / temp
    length, count = em.shape
    trans_eff, start_eff, end, _allowed, _allowed_start, default_o = _effective_crf_matrices(
        count,
        transitions,
        start_transitions,
        end_transitions,
        allowed_transitions,
        allowed_start,
        illegal_score,
        labels,
    )
    if o_index is None:
        o_index = default_o
    if threshold is not None:
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
            raise ValueError(f"invalid CRF threshold: {threshold!r}")
        threshold_value = float(threshold)
        if not math.isfinite(threshold_value):
            raise ValueError(f"invalid CRF threshold: {threshold!r}")
        p_pii = _crf_marginal_pii_from_matrices(
            em,
            trans_eff,
            start_eff,
            end,
            o_index,
        )
        gated = p_pii < threshold_value
        if force_o_mask is None:
            force_o_mask = gated
        else:
            previous = np.asarray(force_o_mask, dtype=bool)
            if previous.shape[0] != em.shape[0]:
                raise ValueError("force_o_mask length does not match emissions")
            force_o_mask = previous | gated
    if length == 0:
        return []
    em = _prepare_crf_emissions(em, force_o_mask, o_index)
    return _viterbi_decode_emissions(em, trans_eff, start_eff, end)

_ERF_FUNC = None
_ERF_SERIES_TERMS = 32
_ERF_CONTINUED_FRACTION_TERMS = 45
_INV_SQRT_PI = 1.0 / math.sqrt(math.pi)
_TWO_OVER_SQRT_PI = 2.0 / math.sqrt(math.pi)
_ERF_SERIES_COEFFICIENTS = tuple(
    ((-1.0) ** index) / (math.factorial(index) * (2 * index + 1))
    for index in range(_ERF_SERIES_TERMS)
)

def _erf_numpy(values):
    import numpy as np
    x = np.asarray(values, dtype=np.float64)
    original_shape = x.shape
    flat = x.reshape(-1)
    result = np.full(flat.shape, np.nan, dtype=np.float64)
    magnitudes = np.abs(flat)
    small_mask = np.isfinite(flat) & (magnitudes <= 2.0)
    if np.any(small_mask):
        small = flat[small_mask]
        squared = small * small
        poly = np.zeros_like(squared)
        for coefficient in reversed(_ERF_SERIES_COEFFICIENTS):
            poly = poly * squared + coefficient
        result[small_mask] = _TWO_OVER_SQRT_PI * small * poly
    large_mask = np.isfinite(flat) & (magnitudes > 2.0) & (magnitudes < 6.0)
    if np.any(large_mask):
        large = flat[large_mask]
        large_magnitudes = magnitudes[large_mask]
        quotient = large_magnitudes.copy()
        for index in range(_ERF_CONTINUED_FRACTION_TERMS, 0, -1):
            quotient = large_magnitudes + (0.5 * index) / quotient
        erfc = (
            _INV_SQRT_PI
            * np.exp(-(large_magnitudes * large_magnitudes))
            / quotient
        )
        result[large_mask] = np.copysign(1.0 - erfc, large)
    saturated_mask = ~np.isnan(flat) & (magnitudes >= 6.0)
    if np.any(saturated_mask):
        result[saturated_mask] = np.copysign(1.0, flat[saturated_mask])
    return result.reshape(original_shape)

def _resolve_erf():
    global _ERF_FUNC
    facade = sys.modules.get("pii_mask_head")
    has_facade = facade is not None and hasattr(facade, "_ERF_FUNC")
    cached = facade._ERF_FUNC if has_facade else _ERF_FUNC
    if cached is None:
        try:
            from scipy.special import erf as cached
        except ImportError:
            cached = _erf_numpy
        _ERF_FUNC = cached
        if has_facade:
            facade._ERF_FUNC = cached
    return cached

def _gelu_numpy(values):
    import numpy as np
    x = np.asarray(values, dtype=np.float64)
    erf_values = np.asarray(_resolve_erf()(x / math.sqrt(2.0)), dtype=np.float64)
    np.add(1.0, erf_values, out=erf_values)
    result = np.multiply(0.5, x)
    result *= erf_values
    return result

def _gelu_numpy_inplace(x):
    import numpy as np
    if not isinstance(x, np.ndarray):
        x = np.asarray(x, dtype=np.float64)
    erf_values = np.asarray(_resolve_erf()(x / math.sqrt(2.0)), dtype=np.float64)
    np.add(1.0, erf_values, out=erf_values)
    np.multiply(0.5, x, out=x)
    np.multiply(x, erf_values, out=x)
    return x

def _layernorm_numpy(values, weight, bias, eps: float):
    import numpy as np
    x = np.asarray(values, dtype=np.float64)
    mean = x.mean(axis=-1, keepdims=True)
    centered = x - mean
    variance = np.mean(centered * centered, axis=-1, keepdims=True)
    np.add(variance, float(eps), out=variance)
    np.sqrt(variance, out=variance)
    centered /= variance
    centered *= np.asarray(weight, dtype=np.float64)
    centered += np.asarray(bias, dtype=np.float64)
    return centered

def _layernorm_numpy_inplace(x, weight, bias, eps: float):
    import numpy as np
    mean = x.mean(axis=-1, keepdims=True)
    x -= mean
    variance = np.mean(x * x, axis=-1, keepdims=True)
    np.add(variance, float(eps), out=variance)
    np.sqrt(variance, out=variance)
    x /= variance
    x *= weight
    x += bias
    return x

def viterbi_decode_row(
    logits,
    threshold: float,
    labels: list[str] | tuple[str, ...] | None = None,
) -> list[int]:
    """Decode one row's token logits with BIO constraints and force_o_below threshold."""
    import numpy as np
    label_list = list(BIO_LABELS if labels is None else labels)
    logits = np.asarray(logits, dtype=np.float32)
    if logits.ndim != 2:
        raise ValueError("logits must be 2-D [tokens, classes]")
    length, classes = logits.shape
    if length == 0:
        return []
    if classes != len(label_list):
        raise ValueError(f"logit classes {classes} != labels {len(label_list)}")
    o_idx, i_prev = _bio_transitions(label_list)
    shifted = logits - logits.max(axis=1, keepdims=True)
    log_probs = shifted - np.log(np.exp(shifted).sum(axis=1, keepdims=True))
    p_pii = 1.0 - np.exp(log_probs[:, o_idx])
    scores = log_probs.copy()
    force_o = p_pii < float(threshold)
    if force_o.any():
        forced = np.full((int(force_o.sum()), classes), -1e9, dtype=np.float32)
        forced[:, o_idx] = log_probs[force_o, o_idx]
        scores[force_o] = forced
    back = np.zeros((length, classes), dtype=np.int16)
    dp = scores[0].copy()
    for cls in i_prev:
        dp[cls] = -1e9
    for position in range(1, length):
        max_all = int(np.argmax(dp))
        new_dp = dp[max_all] + scores[position]
        back[position] = max_all
        for cls in range(classes):
            if cls in i_prev:
                prev_a, prev_b = i_prev[cls]
                if dp[prev_a] >= dp[prev_b]:
                    best_prev, best_value = int(prev_a), dp[prev_a]
                else:
                    best_prev, best_value = int(prev_b), dp[prev_b]
                new_dp[cls] = best_value + scores[position, cls]
                back[position, cls] = best_prev
        dp = new_dp
    end_cls = int(np.argmax(dp))
    path = [0] * length
    path[-1] = end_cls
    for position in range(length - 1, 0, -1):
        path[position - 1] = int(back[position, path[position]])
    return path

def resolve_bio_feature_mode(
    config: dict | None,
    *,
    input_dim: int | None = None,
    hidden_dim: int | None = None,
) -> tuple[str, int, int | None]:
    """Single source of truth for typed BIO (feature_mode, feature_layers, hidden_dim).
    Normalizes missing/empty/"auto" consistently across head construction,
    torch/ONNX loaders, and ONNX export.
    """
    cfg = dict(config or {})
    raw_layers = cfg.get("feature_layers")
    if raw_layers is None:
        raw_layers = cfg.get("layers", 4)
    if raw_layers is None:
        raw_layers = 4
    if isinstance(raw_layers, bool) or not isinstance(raw_layers, int) or raw_layers <= 0:
        raise ValueError(f"feature_layers must be a positive integer, got {raw_layers!r}")
    feature_layers = int(raw_layers)
    def _positive_int(value, name: str) -> int | None:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"invalid {name}: {value!r}")
        number = int(value)
        if number != value or number <= 0:
            raise ValueError(f"invalid {name}: {value!r}")
        return number
    cfg_input = _positive_int(cfg.get("input_dim"), "input_dim")
    arg_input = _positive_int(input_dim, "input_dim")
    if arg_input is not None and cfg_input is not None and arg_input != cfg_input:
        raise ValueError(f"config input_dim {cfg_input} != weight width {arg_input}")
    width = arg_input if arg_input is not None else cfg_input
    cfg_encoder_hidden = _positive_int(
        cfg.get("encoder_hidden_dim"), "encoder_hidden_dim"
    )
    cfg_legacy_hidden = _positive_int(cfg.get("hidden_dim"), "hidden_dim")
    if (
        cfg_encoder_hidden is not None
        and cfg_legacy_hidden is not None
        and cfg_encoder_hidden != cfg_legacy_hidden
    ):
        raise ValueError(
            f"config encoder_hidden_dim {cfg_encoder_hidden} != hidden_dim {cfg_legacy_hidden}"
        )
    cfg_hidden = (
        cfg_encoder_hidden if cfg_encoder_hidden is not None else cfg_legacy_hidden
    )
    arg_hidden = _positive_int(hidden_dim, "hidden_dim")
    if arg_hidden is not None and cfg_hidden is not None and arg_hidden != cfg_hidden:
        raise ValueError(f"config hidden_dim {cfg_hidden} != encoder hidden_dim {arg_hidden}")
    hidden = arg_hidden if arg_hidden is not None else cfg_hidden
    raw_mode = cfg.get("feature_mode")
    mode = "" if raw_mode is None else str(raw_mode).strip()
    if mode not in {"", "auto", "last", "concat"}:
        raise ValueError(f"unknown feature mode: {mode}")
    if mode in {"", "auto"}:
        if (
            width is not None
            and hidden is not None
            and feature_layers > 1
            and width == feature_layers * hidden
            and width != hidden
        ):
            mode = "concat"
        else:
            mode = "last"
    if hidden is None and width is not None:
        if mode == "last":
            hidden = width
        elif mode == "concat" and width % feature_layers == 0:
            hidden = width // feature_layers
    return mode, feature_layers, hidden

def decode_bio_row_per_window(
    text: str,
    offsets,
    token_logits,
    threshold: float,
    labels: list[str] | tuple[str, ...] | None = None,
    window_starts=None,
    special=None,
    norm_map: list[tuple[int, int]] | None = None,
    norm_len: int | None = None,
    norm_text: str | None = None,
    normalization: str | None = None,
    window_fusion: str = "union",
    row_decoder=None,
) -> list[dict]:
    """Decode sliding windows, fusing overlapping predictions onto original text."""
    from itertools import pairwise
    import numpy as np
    from pii_mask_norm import (
        bridge_stripped_flags,
        bridge_unmapped_flags,
        bridge_zero_width_flags,
    )
    if window_fusion not in {"union", "center_logit"}:
        raise ValueError(f"unknown window fusion mode: {window_fusion}")
    label_list = list(BIO_LABELS if labels is None else labels)
    o_idx = _o_index(label_list)
    logits_array = np.asarray(token_logits, dtype=np.float32)
    offset_list = [(int(item[0]), int(item[1])) for item in offsets]
    token_count = len(offset_list)
    if logits_array.ndim != 2 or logits_array.shape[0] != token_count:
        raise ValueError("token_logits must align with offsets")
    special_array = (
        np.asarray(special, dtype=bool)
        if special is not None
        else np.zeros(token_count, dtype=bool)
    )
    if window_starts is None:
        boundaries = [0, token_count]
    else:
        raw = [max(0, min(int(value), token_count)) for value in window_starts]
        if not raw:
            boundaries = [0, token_count]
        else:
            if raw[0] != 0:
                raw.insert(0, 0)
            if raw[-1] != token_count:
                raw.append(token_count)
            boundaries = sorted(set(raw))
            if boundaries[0] != 0:
                boundaries.insert(0, 0)
            if boundaries[-1] != token_count:
                boundaries.append(token_count)
    if norm_map is not None:
        map_len = len(norm_map) if norm_len is None else int(norm_len)
        flags = [False] * map_len
        flag_limit = min(map_len, len(norm_map))
    else:
        flags = [False] * len(text)
        flag_limit = len(text)
    def mark_span(span_start: int, span_end: int) -> None:
        clamped_start = max(0, min(span_start, flag_limit))
        clamped_end = max(0, min(span_end, flag_limit))
        for position in range(clamped_start, clamped_end):
            flags[position] = True
    def decode_row_logits(row_logits):
        if row_decoder is not None:
            return row_decoder(row_logits, threshold)
        return viterbi_decode_row(row_logits, threshold, labels=label_list)
    if window_fusion == "center_logit":
        window_active: list[list[int]] = []
        for start_boundary, end_boundary in pairwise(boundaries):
            if end_boundary <= start_boundary:
                continue
            active = [
                index
                for index in range(start_boundary, end_boundary)
                if not special_array[index]
                and offset_list[index][1] > offset_list[index][0]
            ]
            if active:
                window_active.append(active)
        key_slots: dict[tuple[int, int], int] = {}
        keys: list[tuple[int, int]] = []
        weight_sums: list[float] = []
        logit_sums: list = []
        classes = logits_array.shape[1]
        weighted_scratch = np.empty(classes, dtype=np.float32)
        last_window = len(window_active) - 1
        for window_ordinal, active in enumerate(window_active):
            length = len(active)
            margin = max(1, length // 2)
            is_first = window_ordinal == 0
            is_last = window_ordinal == last_window
            for position, token_index in enumerate(active):
                left_distance = 1.0 if is_first else min(1.0, position / margin)
                right_distance = (
                    1.0
                    if is_last
                    else min(1.0, (length - 1 - position) / margin)
                )
                weight = max(1e-3, min(left_distance, right_distance))
                key = offset_list[token_index]
                slot = key_slots.get(key)
                if slot is None:
                    slot = len(keys)
                    key_slots[key] = slot
                    keys.append(key)
                    weight_sums.append(0.0)
                    logit_sums.append(np.zeros(classes, dtype=np.float32))
                weight_sums[slot] += weight
                np.multiply(
                    logits_array[token_index],
                    np.float32(weight),
                    out=weighted_scratch,
                )
                np.add(logit_sums[slot], weighted_scratch, out=logit_sums[slot])
        if keys:
            order = sorted(range(len(keys)), key=lambda index: keys[index])
            fused_logits = np.zeros((len(order), classes), dtype=np.float32)
            for destination, source in enumerate(order):
                total = weight_sums[source]
                if total > 0.0:
                    np.divide(
                        logit_sums[source],
                        np.float32(total),
                        out=fused_logits[destination],
                    )
            decoded = decode_row_logits(fused_logits)
            for source, cls in zip(order, decoded, strict=True):
                if cls == o_idx:
                    continue
                span_start, span_end = keys[source]
                mark_span(span_start, span_end)
    else:
        for start_boundary, end_boundary in pairwise(boundaries):
            if end_boundary <= start_boundary:
                continue
            active = [
                index
                for index in range(start_boundary, end_boundary)
                if not special_array[index]
                and offset_list[index][1] > offset_list[index][0]
            ]
            if not active:
                continue
            decoded = decode_row_logits(logits_array[active])
            for token_index, cls in zip(active, decoded, strict=True):
                if cls == o_idx:
                    continue
                span_start, span_end = offset_list[token_index]
                mark_span(span_start, span_end)
    if norm_map is not None:
        if norm_text is not None:
            clear_lure_chars(norm_text, flags)
        orig_flags = [False] * len(text)
        for normalized_index, flag in enumerate(flags):
            if not flag:
                continue
            orig_start, orig_end = norm_map[normalized_index]
            for position in range(
                max(0, int(orig_start)), min(len(text), int(orig_end))
            ):
                orig_flags[position] = True
        flags = orig_flags
        bridge_unmapped_flags(text, flags, norm_map)
        if normalization == "nfkc_zw_ws_emoji":
            bridge_stripped_flags(text, flags, include_emoji=True)
        else:
            bridge_zero_width_flags(text, flags)
        if norm_text is None:
            clear_lure_chars(text, flags)
    else:
        if normalization == "nfkc_zw_ws_emoji":
            bridge_stripped_flags(text, flags, include_emoji=True)
        else:
            bridge_zero_width_flags(text, flags)
        clear_lure_chars(text, flags)
    return spans_from_flags(text, flags)
