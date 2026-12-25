"""Token-level PII head on top of a frozen HF encoder.

Desensitisation needs a yes/no on each token. This module trains and runs the
AttentionHead with token-level mask/keep supervision over the encoder states.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
from pathlib import Path

ONNX_CACHE_FORMAT_VERSION = 1

MASK_OPTION = "個人資料要遮"
KEEP_OPTION = "普通用字留低"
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


def mask_option_logits(head, context_hidden, option_hidden, mask_index: int = 0):
    """Pre-softmax score of the mask option at each context token.

    context_hidden: [batch, length, hidden]
    option_hidden: [options, hidden] or [batch, options, hidden]
    """
    import torch

    if option_hidden.dim() == 2:
        option_hidden = option_hidden.unsqueeze(0).expand(context_hidden.shape[0], -1, -1)
    context = head.context_norm(context_hidden.float())
    options = head.option_norm(option_hidden.float())
    query = head.query(options)
    key = head.key(context)
    scores = torch.einsum("bnr,blr->bnl", query, key) / math.sqrt(head.rank)
    return scores[:, mask_index, :]


def pool_token_hidden(hidden, mask):
    """Same mean pool as jevlike FrozenTransformerScorer."""
    weights = mask.unsqueeze(-1).to(hidden.dtype)
    return (hidden * weights).sum(1) / weights.sum(1).clamp_min(1)


def predict_spans(text, offsets, probs, threshold: float) -> list[dict]:
    flags = flags_from_offsets(text, offsets, probs, threshold)
    return spans_from_flags(text, flags)


def head_state_from_checkpoint(state: dict) -> dict:
    """Keep AttentionHead weights whether they are stored as head.* or bare."""
    filtered = {}
    for key, value in state.items():
        if key.startswith("encoder."):
            continue
        if key.startswith("head."):
            filtered[key[len("head.") :]] = value
        elif key.split(".", 1)[0] in {"context_norm", "option_norm", "query", "key", "value"}:
            filtered[key] = value
    if not filtered:
        raise ValueError("checkpoint has no AttentionHead weights")
    return filtered


_SMALL_FINGERPRINT_BYTES = 16 * 1024 * 1024
_SAMPLE_BYTES = 64 * 1024


def _is_local_encoder_spec(encoder_id: str) -> bool:
    if not encoder_id:
        return False
    if Path(encoder_id).expanduser().exists():
        return True
    if os.path.isabs(encoder_id) or encoder_id.startswith((".", "~", "/", "\\")):
        return True
    if len(encoder_id) >= 2 and encoder_id[1] == ":":
        return True
    return "\\" in encoder_id


def _hash_directory_tree(directory: Path) -> str | None:
    hasher = hashlib.sha256()
    entries: list[tuple[str, Path]] = []
    for root_str, dirnames, filenames in os.walk(directory):
        dirnames[:] = sorted(name for name in dirnames if name not in {".git", "__pycache__"})
        root_path = Path(root_str)
        for name in sorted(filenames):
            file_path = root_path / name
            try:
                rel = file_path.relative_to(directory).as_posix()
            except ValueError:
                rel = name
            entries.append((rel, file_path))
    entries.sort(key=lambda item: item[0])
    if not entries:
        return None
    for rel, file_path in entries:
        try:
            st = file_path.stat()
        except OSError:
            return None
        hasher.update(rel.encode("utf-8"))
        hasher.update(f":{st.st_size}:{st.st_mtime_ns}:".encode("ascii"))
        try:
            with open(file_path, "rb") as handle:
                if st.st_size <= _SMALL_FINGERPRINT_BYTES:
                    while True:
                        chunk = handle.read(1024 * 1024)
                        if not chunk:
                            break
                        hasher.update(chunk)
                else:
                    hasher.update(handle.read(_SAMPLE_BYTES))
                    mid = max(0, (st.st_size // 2) - (_SAMPLE_BYTES // 2))
                    handle.seek(mid)
                    hasher.update(handle.read(_SAMPLE_BYTES))
                    tail = max(0, st.st_size - _SAMPLE_BYTES)
                    handle.seek(tail)
                    hasher.update(handle.read(_SAMPLE_BYTES))
        except OSError:
            return None
    return hasher.hexdigest()


def _hf_hub_cache_dir() -> Path:
    hub_cache = os.environ.get("HF_HUB_CACHE", "").strip()
    if hub_cache:
        return Path(hub_cache).expanduser()
    hf_home = os.environ.get("HF_HOME", "").strip()
    if hf_home:
        return Path(hf_home).expanduser() / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def encoder_cache_key(encoder_id: str) -> str:
    source = encoder_id
    if _is_local_encoder_spec(encoder_id):
        expanded = Path(encoder_id).expanduser()
        if expanded.exists():
            source = str(expanded.resolve())
    return hashlib.sha256(source.encode("utf-8")).hexdigest()[:16]


def encoder_source_identity(encoder_id: str) -> tuple[str | None, bool]:
    if _is_local_encoder_spec(encoder_id):
        local_dir = Path(encoder_id).expanduser()
        if not local_dir.is_dir():
            return None, True
        digest = _hash_directory_tree(local_dir)
        return (None if digest is None else f"dir:{digest}"), True

    repo_dir = _hf_hub_cache_dir() / ("models--" + encoder_id.replace("/", "--"))
    if not repo_dir.is_dir():
        return None, False
    refs_main = repo_dir / "refs" / "main"
    if refs_main.is_file():
        try:
            rev = refs_main.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            rev = ""
        snap_dir = repo_dir / "snapshots" / rev if rev else None
        if rev and snap_dir is not None and snap_dir.is_dir():
            digest = _hash_directory_tree(snap_dir)
            if digest is not None:
                return f"hf:{rev}:{digest}", False
    digest = _hash_directory_tree(repo_dir)
    return (None if digest is None else f"hf-cache:{digest}"), False


def _tokenizer_json_max_length(path: Path) -> int | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    model = data.get("model")
    if not isinstance(model, dict):
        return None
    value = model.get("max_position_embeddings")
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _self_contained_local_cache_valid(
    directory: Path,
    meta: dict,
    expected_mode: str,
) -> bool:
    if meta.get("encoder_is_local") is not True:
        return False
    fingerprint = meta.get("encoder_fingerprint")
    if (
        not isinstance(fingerprint, str)
        or not fingerprint.startswith("dir:")
        or len(fingerprint) <= len("dir:")
    ):
        return False
    hidden_size = meta.get("hidden_size")
    if (
        not isinstance(hidden_size, int)
        or isinstance(hidden_size, bool)
        or hidden_size <= 0
    ):
        return False
    pad_token_id = meta.get("pad_token_id")
    if (
        not isinstance(pad_token_id, int)
        or isinstance(pad_token_id, bool)
        or pad_token_id < 0
    ):
        return False
    if meta.get("padding_side") not in ("left", "right"):
        return False
    for optional_text_key in ("source_encoder_id", "lora_state_digest"):
        optional_value = meta.get(optional_text_key)
        if optional_value is not None and (
            not isinstance(optional_value, str) or not optional_value.strip()
        ):
            return False
    max_length = meta.get("max_length")
    if max_length is not None:
        if (
            not isinstance(max_length, int)
            or isinstance(max_length, bool)
            or max_length <= 0
        ):
            return False
        tokenizer_max_length = _tokenizer_json_max_length(directory / "tokenizer.json")
        if tokenizer_max_length is not None and tokenizer_max_length != max_length:
            return False
    meta_layers = meta.get("feature_layers")
    if expected_mode == "concat":
        if (
            not isinstance(meta_layers, int)
            or isinstance(meta_layers, bool)
            or meta_layers <= 0
        ):
            return False
    elif meta_layers is not None and (
        not isinstance(meta_layers, int)
        or isinstance(meta_layers, bool)
        or meta_layers <= 0
    ):
        return False
    output_hidden_states = meta.get("output_hidden_states")
    if output_hidden_states is not None:
        if not isinstance(output_hidden_states, bool):
            return False
        if output_hidden_states != (expected_mode == "concat"):
            return False
    external_data = meta.get("external_data", True)
    if not isinstance(external_data, bool):
        return False
    return not external_data or (directory / "encoder.onnx.data").is_file()


def onnx_encoder_cache_valid(
    directory: Path,
    encoder_id: str,
    feature_mode: str = "last",
    feature_layers: int = 0,
    source_encoder_id: str | None = None,
) -> bool:
    required = (
        directory / "encoder.onnx",
        directory / "tokenizer.json",
        directory / "tokenizer_meta.json",
    )
    if any(not path.is_file() for path in required):
        return False
    try:
        meta = json.loads((directory / "tokenizer_meta.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(meta, dict):
        return False
    if meta.get("format_version") != ONNX_CACHE_FORMAT_VERSION:
        return False
    if meta.get("encoder_id") != encoder_id:
        return False
    if "encoder_fingerprint" not in meta:
        return False
    external_data = meta.get("external_data", True)
    if not isinstance(external_data, bool):
        return False
    if external_data and not (directory / "encoder.onnx.data").is_file():
        return False
    expected_mode = str(feature_mode or "last")
    if str(meta.get("feature_mode") or "last") != expected_mode:
        return False
    meta_layers = meta.get("feature_layers")
    if expected_mode == "concat":
        if (
            not isinstance(meta_layers, int)
            or isinstance(meta_layers, bool)
            or meta_layers <= 0
        ):
            return False
        if int(feature_layers) > 0 and meta_layers != int(feature_layers):
            return False
    elif meta_layers is not None and (
        not isinstance(meta_layers, int)
        or isinstance(meta_layers, bool)
        or meta_layers <= 0
    ):
        return False
    source_id = source_encoder_id or encoder_id
    fingerprint, is_local = encoder_source_identity(source_id)
    if is_local:
        if fingerprint is not None:
            return meta.get("encoder_fingerprint") == fingerprint
        local_dir = Path(source_id).expanduser()
        if local_dir.exists():
            return False
        return _self_contained_local_cache_valid(directory, meta, expected_mode)
    if meta.get("encoder_is_local"):
        if fingerprint is not None:
            return False
        local_dir = Path(source_id).expanduser()
        if local_dir.exists():
            return False
        return _self_contained_local_cache_valid(directory, meta, expected_mode)
    if fingerprint is not None:
        return meta.get("encoder_fingerprint") == fingerprint
    return True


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


def typed_bio_state_from_checkpoint(state: dict) -> dict:
    """Keep typed BIO linear weights whether stored bare, linear.*, or head.linear.*."""
    if not isinstance(state, dict):
        raise ValueError("checkpoint state_dict is not a mapping")
    weight = None
    bias = None
    for key in ("linear.weight", "head.linear.weight", "weight", "head.weight"):
        if key in state:
            weight = state[key]
            break
    for key in ("linear.bias", "head.linear.bias", "bias", "head.bias"):
        if key in state:
            bias = state[key]
            break
    if weight is None or bias is None:
        raise ValueError("checkpoint has no TypedBioLinearHead weights")
    return {"linear.weight": weight, "linear.bias": bias}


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


def crf_marginals(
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
        o_index = default_o
    if length == 0:
        return np.zeros((0, count), dtype=np.float64)
    return _crf_marginals_from_matrices(em, trans_eff, start_eff, end)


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
    if _ERF_FUNC is None:
        try:
            from scipy.special import erf as scipy_erf
        except ImportError:
            scipy_erf = _erf_numpy
        _ERF_FUNC = scipy_erf
    return _ERF_FUNC


def _gelu_numpy(values):
    import numpy as np

    x = np.asarray(values, dtype=np.float64)
    erf_values = np.asarray(
        _resolve_erf()(x / math.sqrt(2.0)), dtype=np.float64
    )
    np.add(1.0, erf_values, out=erf_values)
    result = np.multiply(0.5, x)
    result *= erf_values
    return result


def _gelu_numpy_inplace(x):
    import numpy as np

    if not isinstance(x, np.ndarray):
        x = np.asarray(x, dtype=np.float64)
    erf_values = np.asarray(
        _resolve_erf()(x / math.sqrt(2.0)), dtype=np.float64
    )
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


class TypedBioLinearHead:
    """NumPy linear BIO tagger on frozen-encoder features with Viterbi decoding."""

    def __init__(
        self,
        weight,
        bias,
        labels=None,
        *,
        feature_mode: str = "last",
        feature_layers: int = 4,
        hidden_dim: int | None = None,
        normalization: str = "none",
        temperature=1.0,
        threshold: float = 0.5,
        eps: float = 1e-5,
        threshold_semantics: str = "force_o_below",
        per_window_decode: bool = True,
        window_fusion: str = "union",
    ):
        if labels is None:
            label_list = list(BIO_LABELS)
        else:
            try:
                label_list = [str(label) for label in labels]
            except TypeError as exc:
                raise ValueError("labels must be a sequence of strings") from exc
        if not label_list:
            raise ValueError("labels must not be empty")
        self.labels = label_list
        self.num_classes = len(label_list)
        self.o_index = _o_index(label_list)
        weight_array = _to_numpy_array(weight)
        if weight_array.ndim != 2:
            raise ValueError(f"weight must be 2-D, got shape {weight_array.shape}")
        if int(weight_array.shape[0]) != self.num_classes:
            raise ValueError(
                f"labels count {self.num_classes} != weight rows {int(weight_array.shape[0])}"
            )
        bias_array = _to_numpy_array(bias)
        if bias_array.ndim != 1 or int(bias_array.shape[0]) != self.num_classes:
            raise ValueError(
                f"bias shape {bias_array.shape} != ({self.num_classes},)"
            )
        input_dim = int(weight_array.shape[1])
        feature_mode, feature_layers, resolved_hidden = resolve_bio_feature_mode(
            {
                "feature_mode": feature_mode,
                "feature_layers": feature_layers,
                "input_dim": input_dim,
                "hidden_dim": hidden_dim,
            },
            input_dim=input_dim,
            hidden_dim=hidden_dim,
        )
        if feature_mode == "concat":
            if input_dim % feature_layers != 0:
                raise ValueError(
                    f"input_dim {input_dim} is not divisible by feature_layers {feature_layers}"
                )
            inferred_hidden = input_dim // feature_layers
            if resolved_hidden is not None and resolved_hidden != inferred_hidden:
                raise ValueError(
                    f"input_dim {input_dim} != feature_layers*hidden_dim "
                    f"({feature_layers}*{resolved_hidden}={feature_layers * resolved_hidden})"
                )
            hidden_dim = inferred_hidden
        else:
            if resolved_hidden is not None and input_dim != resolved_hidden:
                raise ValueError(
                    f"input_dim {input_dim} != hidden_dim {resolved_hidden} for feature_mode=last"
                )
            hidden_dim = input_dim
        normalization = str(normalization or "none")
        if normalization not in {"none", "nfkc_zw_ws", "nfkc_zw_ws_emoji"}:
            raise ValueError(f"unknown normalization mode: {normalization}")
        window_fusion = str(window_fusion or "union")
        if window_fusion not in {"union", "center_logit"}:
            raise ValueError(f"unknown window fusion mode: {window_fusion}")
        threshold_semantics = str(threshold_semantics or "force_o_below")
        if threshold_semantics != "force_o_below":
            raise ValueError(
                "typed_bio_linear_viterbi requires force_o_below threshold semantics"
            )
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
            raise ValueError(f"invalid mask threshold: {threshold!r}")
        threshold_value = float(threshold)
        if not math.isfinite(threshold_value):
            raise ValueError(f"invalid mask threshold: {threshold!r}")
        if isinstance(eps, bool) or not isinstance(eps, (int, float)):
            raise ValueError(f"invalid layer norm eps: {eps!r}")
        eps_value = float(eps)
        if not math.isfinite(eps_value) or eps_value <= 0.0:
            raise ValueError(f"invalid layer norm eps: {eps!r}")
        temperature_value, temperature_vector = _resolve_bio_temperature(
            temperature, self.num_classes
        )
        self.weight = weight_array
        self.bias = bias_array
        self.input_dim = input_dim
        self.feature_mode = feature_mode
        self.feature_layers = feature_layers
        self.hidden_dim = int(hidden_dim)
        self.normalization = normalization
        self.temperature = temperature_value
        self.temperature_vector = temperature_vector
        self.threshold = threshold_value
        self.threshold_semantics = threshold_semantics
        self.eps = eps_value
        self.per_window_decode = bool(per_window_decode)
        self.window_fusion = window_fusion

    @classmethod
    def from_state_dict(cls, state_dict, config=None, hidden_dim: int | None = None):
        config = dict(config or {})
        state = typed_bio_state_from_checkpoint(state_dict)
        weight = _to_numpy_array(state["linear.weight"])
        bias = _to_numpy_array(state["linear.bias"])
        labels = config.get("labels")
        if labels is None:
            labels = BIO_LABELS
        feature_mode, feature_layers, resolved_hidden = resolve_bio_feature_mode(
            config,
            input_dim=int(weight.shape[1]),
            hidden_dim=hidden_dim,
        )
        eps = config.get("eps", 1e-5)
        if eps is None:
            eps = 1e-5
        temperature = config.get("temperature", 1.0)
        if temperature is None:
            temperature = 1.0
        normalization = config.get("normalization") or "none"
        env_normalization = os.environ.get("JEVLIKE_MASK_NORMALIZATION", "").strip()
        if env_normalization:
            normalization = env_normalization
        window_fusion = config.get("window_fusion") or "union"
        env_window_fusion = os.environ.get("JEVLIKE_WINDOW_FUSION", "").strip()
        if env_window_fusion:
            window_fusion = env_window_fusion
        return cls(
            weight,
            bias,
            labels,
            feature_mode=feature_mode,
            feature_layers=feature_layers,
            hidden_dim=resolved_hidden,
            normalization=normalization,
            temperature=temperature,
            threshold=config.get("mask_threshold", 0.5),
            eps=eps,
            threshold_semantics=config.get("threshold_semantics") or "force_o_below",
            per_window_decode=bool(config.get("per_window_decode", True)),
            window_fusion=window_fusion,
        )

    @classmethod
    def from_torch_checkpoint(cls, path, hidden_dim: int | None = None):
        """Optional torch load helper; runtime inference itself stays torch-free."""
        import torch

        checkpoint = Path(path)
        payload = torch.load(checkpoint, map_location="cpu", weights_only=True)
        if (
            not isinstance(payload, dict)
            or "config" not in payload
            or "state_dict" not in payload
        ):
            raise ValueError(f"{checkpoint} is not a valid pii_mask checkpoint")
        config = dict(payload.get("config") or {})
        if config.get("task") != "pii_mask":
            raise ValueError(f"{checkpoint} is not a pii_mask checkpoint")
        head_type = str(payload.get("head_type") or config.get("head_type") or "")
        if head_type and head_type != TYPED_BIO_HEAD_TYPE:
            raise ValueError(f"{checkpoint} is not a {TYPED_BIO_HEAD_TYPE} checkpoint")
        if head_type == TYPED_BIO_HEAD_TYPE and not config.get("head_type"):
            config["head_type"] = head_type
        return cls.from_state_dict(payload["state_dict"], config, hidden_dim=hidden_dim)

    def normalized_features(self, raw):
        import numpy as np

        values = np.asarray(raw, dtype=np.float32)
        if self.feature_mode == "last":
            if values.ndim < 1:
                raise ValueError("raw features must have at least one dimension")
            width = int(values.shape[-1])
            if width == self.hidden_dim:
                last = values
            elif width == self.feature_layers * self.hidden_dim:
                last = values[..., -self.hidden_dim :]
            else:
                raise ValueError(
                    f"raw feature width {width} != hidden_dim {self.hidden_dim}"
                )
            mean = last.mean(axis=-1, keepdims=True)
            centered = last - mean
            variance = np.mean(centered * centered, axis=-1, keepdims=True)
            np.add(variance, self.eps, out=variance)
            np.sqrt(variance, out=variance)
            centered /= variance
            return centered.astype(np.float32, copy=False)
        expected = self.feature_layers * self.hidden_dim
        if values.ndim < 1 or int(values.shape[-1]) != expected:
            width = int(values.shape[-1]) if values.ndim >= 1 else None
            raise ValueError(
                f"raw feature width {width} != layers*hidden_dim "
                f"({self.feature_layers}*{self.hidden_dim}={expected})"
            )
        reshaped = values.reshape(
            *values.shape[:-1], self.feature_layers, self.hidden_dim
        )
        mean = reshaped.mean(axis=-1, keepdims=True)
        centered = reshaped - mean
        variance = np.mean(centered * centered, axis=-1, keepdims=True)
        np.add(variance, self.eps, out=variance)
        np.sqrt(variance, out=variance)
        centered /= variance
        return centered.reshape(*values.shape[:-1], expected).astype(
            np.float32, copy=False
        )

    def logits(self, raw, mask=None):
        features = self.normalized_features(raw)
        out = features @ self.weight.T
        del features
        out += self.bias
        return out.astype("float32", copy=False)

    def apply_temperature(self, logits):
        import numpy as np

        values = np.asarray(logits, dtype=np.float32)
        if values.ndim < 1 or int(values.shape[-1]) != self.num_classes:
            raise ValueError(
                f"logits must have {self.num_classes} classes, got shape {values.shape}"
            )
        return (values / self.temperature_vector).astype(np.float32, copy=False)

    def pii_probs(self, logits, apply_temperature: bool = True):
        import numpy as np

        scaled = (
            self.apply_temperature(logits)
            if apply_temperature
            else np.asarray(logits, dtype=np.float32)
        )
        shifted = scaled - scaled.max(axis=-1, keepdims=True)
        exp_values = np.exp(shifted)
        probs = exp_values / exp_values.sum(axis=-1, keepdims=True)
        return (1.0 - probs[..., self.o_index]).astype(np.float32, copy=False)

    def viterbi_decode_row(self, logits, threshold: float | None = None) -> list[int]:
        threshold_value = self.threshold if threshold is None else float(threshold)
        scaled = self.apply_temperature(logits)
        return viterbi_decode_row(scaled, threshold_value, labels=self.labels)

    def decode_spans(
        self,
        text: str,
        offsets,
        raw_logits,
        threshold: float | None = None,
        window_starts=None,
        special=None,
        norm_map: list[tuple[int, int]] | None = None,
        norm_len: int | None = None,
        normalization: str | None = None,
    ) -> list[dict]:
        threshold_value = self.threshold if threshold is None else float(threshold)
        scaled = self.apply_temperature(raw_logits)
        return decode_bio_row_per_window(
            text,
            offsets,
            scaled,
            threshold_value,
            labels=self.labels,
            window_starts=window_starts,
            special=special,
            norm_map=norm_map,
            norm_len=norm_len,
            normalization=normalization or self.normalization,
            window_fusion=self.window_fusion,
        )

_BIO_CRF_CRF_KEYS = frozenset(
    {
        "transitions",
        "start_transitions",
        "end_transitions",
        "allowed_transitions",
        "allowed_start",
        "illegal_score",
        "o_index",
    }
)


def _first_entry(mapping: dict, *names):
    for name in names:
        if name in mapping and mapping[name] is not None:
            return mapping[name]
    return None


def _scalar_item(value):
    import numpy as np

    current = value
    if hasattr(current, "detach"):
        current = current.detach()
    if hasattr(current, "cpu"):
        current = current.cpu()
    if hasattr(current, "item") and getattr(current, "ndim", None) == 0:
        return current.item()
    if isinstance(current, str):
        return current
    array = np.asarray(current)
    if array.size != 1:
        raise ValueError(f"expected scalar value, got shape {array.shape}")
    return array.reshape(-1)[0]


def _scalar_float(value, name: str) -> float:
    item = _scalar_item(value)
    if isinstance(item, bool):
        raise ValueError(f"invalid {name}: {value!r}")
    try:
        number = float(item)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid {name}: {value!r}") from exc
    if not math.isfinite(number):
        raise ValueError(f"invalid {name}: {value!r}")
    return number


def _bool_array(value, name: str):
    import numpy as np

    array = np.asarray(value)
    if array.dtype == np.bool_:
        return array.astype(bool)
    if array.size == 0:
        return array.astype(bool)
    return array.astype(np.float64) != 0.0


def _normalize_bio_crf_state(head_state: dict, crf_state: dict, config: dict) -> dict:
    import numpy as np

    labels = config.get("labels")
    if labels is None:
        label_list = list(BIO_LABELS)
    else:
        try:
            label_list = [str(label) for label in labels]
        except TypeError as exc:
            raise ValueError("labels must be a sequence of strings") from exc
    if not label_list:
        raise ValueError("labels must not be empty")

    raw_arch = _first_entry(head_state, "arch")
    arch = None if raw_arch is None else str(_scalar_item(raw_arch))
    config_arch = config.get("head_arch")
    if config_arch is not None and str(config_arch).strip():
        config_arch_text = str(config_arch).strip()
        if arch is not None and arch != config_arch_text:
            raise ValueError(
                f"config head_arch {config_arch_text!r} != weight arch {arch!r}"
            )
        arch = config_arch_text
    if arch is None:
        conv_keys = (
            "norm.weight",
            "norm_weight",
            "proj_in.weight",
            "proj_in_weight",
            "conv.weight",
            "conv_weight",
            "proj_out.weight",
            "proj_out_weight",
        )
        arch = "conv_mlp" if any(key in head_state for key in conv_keys) else "linear"
    if arch not in ("linear", "conv_mlp"):
        raise ValueError(f"unknown head arch: {arch}")

    head_weights: dict = {"arch": arch}
    if arch == "linear":
        weight = _first_entry(head_state, "linear.weight", "weight")
        bias = _first_entry(head_state, "linear.bias", "bias")
        if weight is None or bias is None:
            raise ValueError("checkpoint has no BioEmissionHead linear weights")
        head_weights["weight"] = _to_numpy_array(weight)
        head_weights["bias"] = _to_numpy_array(bias)
    else:
        required = (
            ("norm_weight", ("norm.weight", "norm_weight")),
            ("norm_bias", ("norm.bias", "norm_bias")),
            ("proj_in_weight", ("proj_in.weight", "proj_in_weight")),
            ("proj_in_bias", ("proj_in.bias", "proj_in_bias")),
            ("conv_weight", ("conv.weight", "conv_weight")),
            ("conv_bias", ("conv.bias", "conv_bias")),
            ("proj_out_weight", ("proj_out.weight", "proj_out_weight")),
            ("proj_out_bias", ("proj_out.bias", "proj_out_bias")),
        )
        for dest, names in required:
            value = _first_entry(head_state, *names)
            if value is None:
                raise ValueError(
                    f"checkpoint has no BioEmissionHead {arch} weight: {dest}"
                )
            head_weights[dest] = _to_numpy_array(value)
        conv_weight = head_weights["conv_weight"]
        if conv_weight.ndim == 3 and conv_weight.shape[1] == 1:
            head_weights["conv_weight"] = conv_weight[:, 0, :]
        norm_eps = _first_entry(head_state, "norm_eps", "norm.eps")
        if norm_eps is None:
            norm_eps = config.get("head_layer_norm_eps")
        if norm_eps is None:
            norm_eps = config.get("eps")
        if norm_eps is None:
            norm_eps = HEAD_LAYER_NORM_EPS
        head_weights["norm_eps"] = np.asarray(
            _scalar_float(norm_eps, "head_layer_norm_eps"), dtype=np.float32
        )

    transitions = _first_entry(crf_state, "transitions")
    start_transitions = _first_entry(crf_state, "start_transitions")
    end_transitions = _first_entry(crf_state, "end_transitions")
    if transitions is None or start_transitions is None or end_transitions is None:
        raise ValueError("checkpoint has no BioCRF transition weights")
    allowed_transitions_raw = _first_entry(crf_state, "allowed_transitions")
    allowed_start_raw = _first_entry(crf_state, "allowed_start")
    allowed_transitions = (
        None
        if allowed_transitions_raw is None
        else _bool_array(allowed_transitions_raw, "allowed_transitions")
    )
    allowed_start = (
        None
        if allowed_start_raw is None
        else _bool_array(allowed_start_raw, "allowed_start")
    )
    illegal_raw = _first_entry(crf_state, "illegal_score")
    if illegal_raw is None:
        illegal_raw = config.get("illegal_score")
    illegal_score = (
        DEFAULT_CRF_ILLEGAL_SCORE
        if illegal_raw is None
        else _scalar_float(illegal_raw, "illegal_score")
    )
    o_index_raw = _first_entry(crf_state, "o_index")
    if o_index_raw is None:
        o_index_raw = config.get("o_index")
    if o_index_raw is None:
        o_index = label_list.index("O") if "O" in label_list else 0
    else:
        o_index = round(_scalar_float(o_index_raw, "o_index"))
    crf = {
        "transitions": _to_numpy_array(transitions),
        "start_transitions": _to_numpy_array(start_transitions),
        "end_transitions": _to_numpy_array(end_transitions),
        "allowed_transitions": allowed_transitions,
        "allowed_start": allowed_start,
        "illegal_score": float(illegal_score),
        "o_index": int(o_index),
    }
    return {
        "config": dict(config),
        "arch": arch,
        "head_weights": head_weights,
        "crf": crf,
        "transitions": crf["transitions"],
        "start_transitions": crf["start_transitions"],
        "end_transitions": crf["end_transitions"],
        "allowed_transitions": crf["allowed_transitions"],
        "allowed_start": crf["allowed_start"],
        "illegal_score": crf["illegal_score"],
        "o_index": crf["o_index"],
        "labels": label_list,
    }


def bio_crf_state_from_checkpoint(payload: dict) -> dict:
    """Extract BioEmissionHead weights, BioCRF params, and config from a checkpoint or bundle."""
    if not isinstance(payload, dict):
        raise ValueError("checkpoint payload is not a mapping")
    if isinstance(payload.get("head_weights"), dict) and isinstance(payload.get("crf"), dict):
        config = dict(payload.get("config") or {})
        return _normalize_bio_crf_state(
            dict(payload["head_weights"]), dict(payload["crf"]), config
        )
    raw_config = payload.get("config")
    config = dict(raw_config) if isinstance(raw_config, dict) else {}
    if isinstance(payload.get("state_dict"), dict):
        state = payload["state_dict"]
        head_type = payload.get("head_type") or payload.get("format")
    else:
        skip = {"config", "format", "task", "head_type", "encoder_state", "lora_state"}
        state = {key: value for key, value in payload.items() if key not in skip}
        head_type = payload.get("head_type") or payload.get("format")
    if not config.get("head_type") and head_type:
        config["head_type"] = str(head_type)
    if not config.get("task") and payload.get("task"):
        config["task"] = payload.get("task")
    head_state: dict = {}
    crf_state: dict = {}
    for key, value in state.items():
        if not isinstance(key, str):
            raise ValueError("checkpoint state_dict keys must be strings")
        if key.startswith("head__"):
            head_state[key[len("head__") :]] = value
        elif key.startswith("crf__"):
            crf_state[key[len("crf__") :]] = value
        elif key.startswith("head."):
            head_state[key[len("head.") :]] = value
        elif key.startswith("crf."):
            crf_state[key[len("crf.") :]] = value
        elif key in _BIO_CRF_CRF_KEYS:
            crf_state[key] = value
        else:
            head_state[key] = value
    return _normalize_bio_crf_state(head_state, crf_state, config)


class TypedBioCrfHead:
    """NumPy BioEmissionHead (linear/conv_mlp) plus learned linear-chain BioCRF decoder."""

    def __init__(
        self,
        head_weights: dict,
        transitions,
        start_transitions,
        end_transitions,
        labels=None,
        *,
        head_arch: str | None = None,
        allowed_transitions=None,
        allowed_start=None,
        illegal_score: float = DEFAULT_CRF_ILLEGAL_SCORE,
        o_index: int | None = None,
        feature_mode: str = "last",
        feature_layers: int = 4,
        hidden_dim: int | None = None,
        normalization: str = "none",
        window_fusion: str = "union",
        temperature=1.0,
        threshold: float = 0.5,
        eps: float = 1e-5,
        feature_layer_norm_eps: float | None = None,
        head_layer_norm_eps: float | None = None,
        threshold_semantics: str = "force_o_below_crf_marginal",
        per_window_decode: bool = True,
    ):
        import numpy as np

        if not isinstance(head_weights, dict):
            raise ValueError("head_weights must be a mapping")
        if labels is None:
            label_list = list(BIO_LABELS)
        else:
            try:
                label_list = [str(label) for label in labels]
            except TypeError as exc:
                raise ValueError("labels must be a sequence of strings") from exc
        if not label_list:
            raise ValueError("labels must not be empty")
        self.labels = label_list
        self.num_classes = len(label_list)
        if o_index is None:
            self.o_index = _o_index(label_list)
        else:
            self.o_index = int(o_index)
        if not 0 <= self.o_index < self.num_classes:
            raise ValueError(f"o_index {self.o_index} out of range for {self.num_classes} labels")

        weights = dict(head_weights)
        raw_arch = weights.get("arch")
        weights_arch = None if raw_arch is None else str(_scalar_item(raw_arch))
        if head_arch is not None and str(head_arch).strip():
            requested_arch = str(head_arch).strip()
            if weights_arch is not None and weights_arch != requested_arch:
                raise ValueError(
                    f"head_arch {requested_arch!r} != weights arch {weights_arch!r}"
                )
            arch = requested_arch
        elif weights_arch is not None:
            arch = weights_arch
        else:
            conv_markers = ("norm_weight", "conv_weight", "proj_in_weight", "proj_out_weight")
            arch = "conv_mlp" if any(key in weights for key in conv_markers) else "linear"
        if arch not in ("linear", "conv_mlp"):
            raise ValueError(f"unknown head arch: {arch}")
        self.head_arch = arch

        if arch == "linear":
            weight = _first_entry(weights, "weight", "linear.weight")
            bias = _first_entry(weights, "bias", "linear.bias")
            if weight is None or bias is None:
                raise ValueError("linear BioEmissionHead requires weight and bias")
            weight_array = _to_numpy_array(weight)
            bias_array = _to_numpy_array(bias)
            if weight_array.ndim != 2:
                raise ValueError(f"weight must be 2-D, got shape {weight_array.shape}")
            if int(weight_array.shape[0]) != self.num_classes:
                raise ValueError(
                    f"labels count {self.num_classes} != weight rows {int(weight_array.shape[0])}"
                )
            if bias_array.ndim != 1 or int(bias_array.shape[0]) != self.num_classes:
                raise ValueError(
                    f"bias shape {bias_array.shape} != ({self.num_classes},)"
                )
            input_dim = int(weight_array.shape[1])
            self.linear_weight = weight_array
            self.linear_bias = bias_array
        else:
            norm_weight = _first_entry(weights, "norm_weight", "norm.weight")
            norm_bias = _first_entry(weights, "norm_bias", "norm.bias")
            proj_in_weight = _first_entry(weights, "proj_in_weight", "proj_in.weight")
            proj_in_bias = _first_entry(weights, "proj_in_bias", "proj_in.bias")
            conv_weight = _first_entry(weights, "conv_weight", "conv.weight")
            conv_bias = _first_entry(weights, "conv_bias", "conv.bias")
            proj_out_weight = _first_entry(weights, "proj_out_weight", "proj_out.weight")
            proj_out_bias = _first_entry(weights, "proj_out_bias", "proj_out.bias")
            required_arrays = {
                "norm_weight": norm_weight,
                "norm_bias": norm_bias,
                "proj_in_weight": proj_in_weight,
                "proj_in_bias": proj_in_bias,
                "conv_weight": conv_weight,
                "conv_bias": conv_bias,
                "proj_out_weight": proj_out_weight,
                "proj_out_bias": proj_out_bias,
            }
            missing = [name for name, value in required_arrays.items() if value is None]
            if missing:
                raise ValueError(f"conv_mlp BioEmissionHead missing weights: {', '.join(missing)}")
            norm_weight_array = _to_numpy_array(norm_weight)
            norm_bias_array = _to_numpy_array(norm_bias)
            proj_in_weight_array = _to_numpy_array(proj_in_weight)
            proj_in_bias_array = _to_numpy_array(proj_in_bias)
            conv_weight_array = _to_numpy_array(conv_weight)
            if conv_weight_array.ndim == 3 and conv_weight_array.shape[1] == 1:
                conv_weight_array = conv_weight_array[:, 0, :]
            conv_bias_array = _to_numpy_array(conv_bias)
            proj_out_weight_array = _to_numpy_array(proj_out_weight)
            proj_out_bias_array = _to_numpy_array(proj_out_bias)
            if norm_weight_array.ndim != 1 or norm_bias_array.shape != norm_weight_array.shape:
                raise ValueError(
                    f"conv_mlp norm shapes invalid: weight={norm_weight_array.shape}, bias={norm_bias_array.shape}"
                )
            input_dim = int(norm_weight_array.shape[0])
            if proj_in_weight_array.ndim != 2 or int(proj_in_weight_array.shape[1]) != input_dim:
                raise ValueError(
                    f"proj_in_weight shape {proj_in_weight_array.shape} incompatible with input_dim {input_dim}"
                )
            conv_hidden = int(proj_in_weight_array.shape[0])
            if proj_in_bias_array.shape != (conv_hidden,):
                raise ValueError(
                    f"proj_in_bias shape {proj_in_bias_array.shape} != ({conv_hidden},)"
                )
            if conv_weight_array.ndim != 2 or int(conv_weight_array.shape[0]) != conv_hidden:
                raise ValueError(
                    f"conv_weight shape {conv_weight_array.shape} incompatible with hidden {conv_hidden}"
                )
            kernel = int(conv_weight_array.shape[1])
            if kernel <= 0 or kernel % 2 == 0:
                raise ValueError(f"conv kernel_size must be odd and positive, got {kernel}")
            if conv_bias_array.shape != (conv_hidden,):
                raise ValueError(
                    f"conv_bias shape {conv_bias_array.shape} != ({conv_hidden},)"
                )
            if proj_out_weight_array.ndim != 2 or proj_out_weight_array.shape != (
                self.num_classes,
                conv_hidden,
            ):
                raise ValueError(
                    f"proj_out_weight shape {proj_out_weight_array.shape} != {(self.num_classes, conv_hidden)}"
                )
            if proj_out_bias_array.shape != (self.num_classes,):
                raise ValueError(
                    f"proj_out_bias shape {proj_out_bias_array.shape} != ({self.num_classes},)"
                )
            self.norm_weight = norm_weight_array
            self.norm_bias = norm_bias_array
            self.proj_in_weight = proj_in_weight_array
            self.proj_in_bias = proj_in_bias_array
            self.conv_weight = conv_weight_array
            self.conv_bias = conv_bias_array
            self.proj_out_weight = proj_out_weight_array
            self.proj_out_bias = proj_out_bias_array
            self.head_hidden_dim = conv_hidden
            self.kernel_size = kernel

        feature_mode, feature_layers, resolved_hidden = resolve_bio_feature_mode(
            {
                "feature_mode": feature_mode,
                "feature_layers": feature_layers,
                "input_dim": input_dim,
                "hidden_dim": hidden_dim,
            },
            input_dim=input_dim,
            hidden_dim=hidden_dim,
        )
        if feature_mode == "concat":
            if input_dim % feature_layers != 0:
                raise ValueError(
                    f"input_dim {input_dim} is not divisible by feature_layers {feature_layers}"
                )
            inferred_hidden = input_dim // feature_layers
            if resolved_hidden is not None and resolved_hidden != inferred_hidden:
                raise ValueError(
                    f"input_dim {input_dim} != feature_layers*hidden_dim "
                    f"({feature_layers}*{resolved_hidden}={feature_layers * resolved_hidden})"
                )
            hidden_dim = inferred_hidden
        else:
            if resolved_hidden is not None and input_dim != resolved_hidden:
                raise ValueError(
                    f"input_dim {input_dim} != hidden_dim {resolved_hidden} for feature_mode=last"
                )
            hidden_dim = input_dim

        normalization = str(normalization or "none")
        if normalization not in {"none", "nfkc_zw_ws", "nfkc_zw_ws_emoji"}:
            raise ValueError(f"unknown normalization mode: {normalization}")
        window_fusion = str(window_fusion or "union")
        if window_fusion not in {"union", "center_logit"}:
            raise ValueError(f"unknown window fusion mode: {window_fusion}")
        threshold_semantics = str(
            threshold_semantics or "force_o_below_crf_marginal"
        ).strip()
        if threshold_semantics not in {
            "force_o_below_crf_marginal",
            "crf_marginal",
            "force_o_below",
        }:
            raise ValueError(f"unknown threshold semantics: {threshold_semantics}")
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
            raise ValueError(f"invalid mask threshold: {threshold!r}")
        threshold_value = float(threshold)
        if not math.isfinite(threshold_value):
            raise ValueError(f"invalid mask threshold: {threshold!r}")
        if isinstance(eps, bool) or not isinstance(eps, (int, float)):
            raise ValueError(f"invalid layer norm eps: {eps!r}")
        feature_eps = float(eps)
        if not math.isfinite(feature_eps) or feature_eps <= 0.0:
            raise ValueError(f"invalid layer norm eps: {eps!r}")
        if feature_layer_norm_eps is not None:
            if isinstance(feature_layer_norm_eps, bool) or not isinstance(
                feature_layer_norm_eps, (int, float)
            ):
                raise ValueError(
                    f"invalid feature layer norm eps: {feature_layer_norm_eps!r}"
                )
            feature_eps = float(feature_layer_norm_eps)
            if not math.isfinite(feature_eps) or feature_eps <= 0.0:
                raise ValueError(
                    f"invalid feature layer norm eps: {feature_layer_norm_eps!r}"
                )
        if head_layer_norm_eps is None:
            head_eps_source = weights.get("norm_eps", HEAD_LAYER_NORM_EPS)
            if isinstance(head_eps_source, bool):
                raise ValueError(f"invalid head layer norm eps: {head_eps_source!r}")
            head_eps = float(_scalar_float(head_eps_source, "head_layer_norm_eps"))
        else:
            if isinstance(head_layer_norm_eps, bool) or not isinstance(
                head_layer_norm_eps, (int, float)
            ):
                raise ValueError(
                    f"invalid head layer norm eps: {head_layer_norm_eps!r}"
                )
            head_eps = float(head_layer_norm_eps)
        if not math.isfinite(head_eps) or head_eps <= 0.0:
            raise ValueError(f"invalid head layer norm eps: {head_eps!r}")
        temperature_value, temperature_vector = _resolve_bio_temperature(
            temperature, self.num_classes
        )

        transitions_array = _to_numpy_array(transitions)
        start_array = _to_numpy_array(start_transitions)
        end_array = _to_numpy_array(end_transitions)
        if transitions_array.shape != (self.num_classes, self.num_classes):
            raise ValueError(
                f"transitions shape {transitions_array.shape} != {(self.num_classes, self.num_classes)}"
            )
        if start_array.shape != (self.num_classes,):
            raise ValueError(
                f"start_transitions shape {start_array.shape} != ({self.num_classes},)"
            )
        if end_array.shape != (self.num_classes,):
            raise ValueError(
                f"end_transitions shape {end_array.shape} != ({self.num_classes},)"
            )
        default_allowed = None
        default_start = None
        if allowed_transitions is None or allowed_start is None:
            default_allowed, default_start, _default_o = bio_allowed_masks(label_list)
        if allowed_transitions is None:
            allowed_transitions_array = default_allowed
        else:
            allowed_transitions_array = np.asarray(allowed_transitions, dtype=bool)
            if allowed_transitions_array.shape != (self.num_classes, self.num_classes):
                raise ValueError(
                    f"allowed_transitions shape {allowed_transitions_array.shape} != "
                    f"{(self.num_classes, self.num_classes)}"
                )
        if allowed_start is None:
            allowed_start_array = default_start
        else:
            allowed_start_array = np.asarray(allowed_start, dtype=bool)
            if allowed_start_array.shape != (self.num_classes,):
                raise ValueError(
                    f"allowed_start shape {allowed_start_array.shape} != ({self.num_classes},)"
                )
        if isinstance(illegal_score, bool) or not isinstance(illegal_score, (int, float)):
            raise ValueError(f"invalid illegal CRF score: {illegal_score!r}")
        illegal_value = float(illegal_score)
        if not math.isfinite(illegal_value):
            raise ValueError(f"invalid illegal CRF score: {illegal_score!r}")

        self.input_dim = input_dim
        self.feature_mode = feature_mode
        self.feature_layers = feature_layers
        self.hidden_dim = int(hidden_dim)
        self.normalization = normalization
        self.temperature = temperature_value
        self.temperature_vector = temperature_vector
        self.threshold = threshold_value
        self.threshold_semantics = threshold_semantics
        self.eps = feature_eps
        self.feature_layer_norm_eps = feature_eps
        self.head_layer_norm_eps = head_eps
        self.per_window_decode = bool(per_window_decode)
        self.window_fusion = window_fusion
        self.transitions = transitions_array
        self.start_transitions = start_array
        self.end_transitions = end_array
        self.allowed_transitions = allowed_transitions_array
        self.allowed_start = allowed_start_array
        self.illegal_score = illegal_value
        (
            self._crf_transitions_eff,
            self._crf_start_eff,
            self._crf_end_eff,
            _effective_allowed,
            _effective_allowed_start,
            _effective_o_index,
        ) = _effective_crf_matrices(
            self.num_classes,
            transitions_array,
            start_array,
            end_array,
            allowed_transitions_array,
            allowed_start_array,
            illegal_value,
            label_list,
        )

    @classmethod
    def from_state_dict(cls, state_dict, config=None, hidden_dim: int | None = None):
        if not isinstance(state_dict, dict):
            raise ValueError("checkpoint state_dict is not a mapping")
        extra_config = dict(config or {})
        if isinstance(state_dict.get("state_dict"), dict) or (
            isinstance(state_dict.get("head_weights"), dict)
            and isinstance(state_dict.get("crf"), dict)
        ):
            payload = dict(state_dict)
            merged_config = dict(payload.get("config") or {})
            merged_config.update(extra_config)
            payload["config"] = merged_config
            state = bio_crf_state_from_checkpoint(payload)
        else:
            state = bio_crf_state_from_checkpoint(
                {"state_dict": state_dict, "config": extra_config}
            )
        cfg = dict(state["config"])
        eps = cfg.get("eps", 1e-5)
        if eps is None:
            eps = 1e-5
        feature_eps = cfg.get("feature_layer_norm_eps", eps)
        if feature_eps is None:
            feature_eps = eps
        if not isinstance(feature_eps, bool):
            feature_eps = float(_scalar_float(feature_eps, "feature_layer_norm_eps"))
        head_eps = cfg.get("head_layer_norm_eps")
        if head_eps is None:
            head_eps = state["head_weights"].get("norm_eps", HEAD_LAYER_NORM_EPS)
        if not isinstance(head_eps, bool):
            head_eps = float(_scalar_float(head_eps, "head_layer_norm_eps"))
        temperature = cfg.get("temperature", 1.0)
        if temperature is None:
            temperature = 1.0
        threshold = cfg.get("mask_threshold", 0.5)
        if threshold is None:
            threshold = 0.5
        normalization = cfg.get("normalization") or "none"
        env_normalization = os.environ.get("JEVLIKE_MASK_NORMALIZATION", "").strip()
        if env_normalization:
            normalization = env_normalization
        window_fusion = cfg.get("window_fusion") or "union"
        env_window_fusion = os.environ.get("JEVLIKE_WINDOW_FUSION", "").strip()
        if env_window_fusion:
            window_fusion = env_window_fusion
        head_weights = state["head_weights"]
        if state["arch"] == "linear":
            input_dim = int(_to_numpy_array(head_weights["weight"]).shape[1])
        else:
            input_dim = int(_to_numpy_array(head_weights["norm_weight"]).shape[0])
        feature_mode, feature_layers, resolved_hidden = resolve_bio_feature_mode(
            cfg,
            input_dim=input_dim,
            hidden_dim=hidden_dim,
        )
        return cls(
            head_weights,
            state["transitions"],
            state["start_transitions"],
            state["end_transitions"],
            cfg.get("labels") or state.get("labels"),
            head_arch=state["arch"],
            allowed_transitions=state["allowed_transitions"],
            allowed_start=state["allowed_start"],
            illegal_score=state["illegal_score"],
            o_index=state["o_index"],
            feature_mode=feature_mode,
            feature_layers=feature_layers,
            hidden_dim=resolved_hidden,
            normalization=normalization,
            window_fusion=window_fusion,
            temperature=temperature,
            threshold=threshold,
            eps=feature_eps,
            feature_layer_norm_eps=feature_eps,
            head_layer_norm_eps=head_eps,
            threshold_semantics=cfg.get("threshold_semantics")
            or "force_o_below_crf_marginal",
            per_window_decode=bool(cfg.get("per_window_decode", True)),
        )

    @classmethod
    def from_torch_checkpoint(cls, path, hidden_dim: int | None = None):
        """Optional torch load helper; runtime inference itself stays torch-free."""
        import torch

        checkpoint = Path(path)
        payload = torch.load(checkpoint, map_location="cpu", weights_only=True)
        if (
            not isinstance(payload, dict)
            or "config" not in payload
            or "state_dict" not in payload
        ):
            raise ValueError(f"{checkpoint} is not a valid pii_mask checkpoint")
        config = dict(payload.get("config") or {})
        if config.get("task") != "pii_mask":
            raise ValueError(f"{checkpoint} is not a pii_mask checkpoint")
        head_type = payload.get("head_type") or config.get("head_type") or payload.get("format")
        if head_type and not is_bio_crf_head_type(head_type):
            raise ValueError(f"{checkpoint} is not a {BIO_CRF_HEAD_TYPE} checkpoint")
        if not config.get("head_type") and head_type:
            config["head_type"] = str(head_type)
        return cls.from_state_dict(payload["state_dict"], config, hidden_dim=hidden_dim)

    def normalized_features(self, raw):
        import numpy as np

        values = np.asarray(raw, dtype=np.float32)
        if self.feature_mode == "last":
            if values.ndim < 1:
                raise ValueError("raw features must have at least one dimension")
            width = int(values.shape[-1])
            if width == self.hidden_dim:
                last = values
            elif width == self.feature_layers * self.hidden_dim:
                last = values[..., -self.hidden_dim :]
            else:
                raise ValueError(
                    f"raw feature width {width} != hidden_dim {self.hidden_dim}"
                )
            mean = last.mean(axis=-1, keepdims=True)
            centered = last - mean
            variance = np.mean(centered * centered, axis=-1, keepdims=True)
            np.add(variance, self.feature_layer_norm_eps, out=variance)
            np.sqrt(variance, out=variance)
            centered /= variance
            return centered.astype(np.float32, copy=False)
        expected = self.feature_layers * self.hidden_dim
        if values.ndim < 1 or int(values.shape[-1]) != expected:
            width = int(values.shape[-1]) if values.ndim >= 1 else None
            raise ValueError(
                f"raw feature width {width} != layers*hidden_dim "
                f"({self.feature_layers}*{self.hidden_dim}={expected})"
            )
        reshaped = values.reshape(
            *values.shape[:-1], self.feature_layers, self.hidden_dim
        )
        mean = reshaped.mean(axis=-1, keepdims=True)
        centered = reshaped - mean
        variance = np.mean(centered * centered, axis=-1, keepdims=True)
        np.add(variance, self.feature_layer_norm_eps, out=variance)
        np.sqrt(variance, out=variance)
        centered /= variance
        return centered.reshape(*values.shape[:-1], expected).astype(
            np.float32, copy=False
        )

    def _emission_logits_from_features(self, features, mask=None):
        import numpy as np

        x = np.asarray(features, dtype=np.float64)
        if x is features:
            x = x.copy()
        del features
        if self.head_arch == "linear":
            weight = _cached_float64_attr(self, "linear_weight", "_linear_weight_f64")
            bias = _cached_float64_attr(self, "linear_bias", "_linear_bias_f64")
            out = x @ weight.T
            del x
            out += bias
            return out.astype(np.float32, copy=False)
        norm_weight = _cached_float64_attr(self, "norm_weight", "_norm_weight_f64")
        norm_bias = _cached_float64_attr(self, "norm_bias", "_norm_bias_f64")
        hidden = _layernorm_numpy_inplace(
            x,
            norm_weight,
            norm_bias,
            self.head_layer_norm_eps,
        )
        proj_in_weight = np.asarray(self.proj_in_weight, dtype=np.float64)
        proj_in = hidden @ proj_in_weight.T
        del hidden, proj_in_weight
        proj_in_bias = _cached_float64_attr(
            self, "proj_in_bias", "_proj_in_bias_f64"
        )
        proj_in += proj_in_bias
        hidden = _gelu_numpy_inplace(proj_in)
        del proj_in
        if mask is not None:
            mask_array = np.asarray(mask, dtype=np.float64)
            if hidden.ndim == 2 and mask_array.ndim == 1:
                hidden *= mask_array[:, None]
            elif hidden.ndim == 3 and mask_array.ndim == 2:
                hidden *= mask_array[:, :, None]
        conv_weight = _cached_float64_attr(self, "conv_weight", "_conv_weight_f64")
        conv_bias = _cached_float64_attr(self, "conv_bias", "_conv_bias_f64")
        kernel = conv_weight.shape[1]
        padding = kernel // 2
        if hidden.ndim == 2:
            length = hidden.shape[0]
            padded = np.pad(hidden, ((padding, padding), (0, 0)), mode="constant")
            conv_out = np.zeros_like(hidden)
            weight_scratch = np.empty_like(hidden)
            for offset in range(kernel):
                np.multiply(
                    padded[offset : offset + length, :],
                    conv_weight[:, offset][None, :],
                    out=weight_scratch,
                )
                conv_out += weight_scratch
            conv_out += conv_bias[None, :]
        elif hidden.ndim == 3:
            _batch, length, _dim = hidden.shape
            padded = np.pad(
                hidden, ((0, 0), (padding, padding), (0, 0)), mode="constant"
            )
            conv_out = np.zeros_like(hidden)
            weight_scratch = np.empty_like(hidden)
            for offset in range(kernel):
                np.multiply(
                    padded[:, offset : offset + length, :],
                    conv_weight[:, offset][None, None, :],
                    out=weight_scratch,
                )
                conv_out += weight_scratch
            conv_out += conv_bias[None, None, :]
        else:
            raise ValueError("features must be 2-D or 3-D")
        hidden += conv_out
        del conv_out, weight_scratch, padded
        if mask is not None:
            mask_array = np.asarray(mask, dtype=np.float64)
            if hidden.ndim == 2 and mask_array.ndim == 1:
                hidden *= mask_array[:, None]
            elif hidden.ndim == 3 and mask_array.ndim == 2:
                hidden *= mask_array[:, :, None]
        proj_out_weight = _cached_float64_attr(
            self, "proj_out_weight", "_proj_out_weight_f64"
        )
        proj_out_bias = _cached_float64_attr(
            self, "proj_out_bias", "_proj_out_bias_f64"
        )
        out = hidden @ proj_out_weight.T
        del hidden
        out += proj_out_bias
        return out.astype(np.float32, copy=False)

    def logits(self, raw, mask=None):
        return self._emission_logits_from_features(
            self.normalized_features(raw), mask=mask
        )

    def apply_temperature(self, logits):
        import numpy as np

        values = np.asarray(logits, dtype=np.float32)
        if values.ndim < 1 or int(values.shape[-1]) != self.num_classes:
            raise ValueError(
                f"logits must have {self.num_classes} classes, got shape {values.shape}"
            )
        return (values / self.temperature_vector).astype(np.float32, copy=False)

    def pii_probs(self, logits, apply_temperature: bool = True):
        import numpy as np

        scaled = (
            self.apply_temperature(logits)
            if apply_temperature
            else np.asarray(logits, dtype=np.float32)
        )
        values = np.asarray(scaled, dtype=np.float32)
        if values.ndim == 2:
            return _crf_marginal_pii_from_matrices(
                np.asarray(values, dtype=np.float64),
                self._crf_transitions_eff,
                self._crf_start_eff,
                self._crf_end_eff,
                self.o_index,
            )
        if values.ndim == 3:
            rows = [
                _crf_marginal_pii_from_matrices(
                    np.asarray(values[row], dtype=np.float64),
                    self._crf_transitions_eff,
                    self._crf_start_eff,
                    self._crf_end_eff,
                    self.o_index,
                )
                for row in range(int(values.shape[0]))
            ]
            return np.stack(rows, axis=0) if rows else np.zeros(values.shape[:2], dtype=np.float32)
        raise ValueError("logits must be 2-D or 3-D [tokens, classes]")

    def decode_scaled_row(self, logits, threshold: float | None = None) -> list[int]:
        import numpy as np

        if threshold is not None:
            if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
                raise ValueError(f"invalid CRF threshold: {threshold!r}")
            threshold_value = float(threshold)
            if not math.isfinite(threshold_value):
                raise ValueError(f"invalid CRF threshold: {threshold!r}")
        else:
            threshold_value = self.threshold
        if self.threshold_semantics == "force_o_below":
            emissions = np.asarray(logits, dtype=np.float64)
            if emissions.ndim != 2:
                raise ValueError("emissions must be 2-D [tokens, classes]")
            if emissions.shape[0] == 0:
                return []
            shifted = emissions - emissions.max(axis=1, keepdims=True)
            exp_values = np.exp(shifted)
            probabilities = exp_values / np.maximum(
                exp_values.sum(axis=1, keepdims=True), 1e-300
            )
            p_pii = 1.0 - probabilities[:, self.o_index]
            force_o_mask = p_pii < threshold_value
            gated = _prepare_crf_emissions(emissions, force_o_mask, self.o_index)
            return _viterbi_decode_emissions(
                gated,
                self._crf_transitions_eff,
                self._crf_start_eff,
                self._crf_end_eff,
            )
        emissions = np.asarray(logits, dtype=np.float64)
        if emissions.ndim != 2:
            raise ValueError("emissions must be 2-D [tokens, classes]")
        if emissions.shape[0] == 0:
            return []
        p_pii = _crf_marginal_pii_from_matrices(
            emissions,
            self._crf_transitions_eff,
            self._crf_start_eff,
            self._crf_end_eff,
            self.o_index,
        )
        gated = p_pii < threshold_value
        gated_emissions = _prepare_crf_emissions(emissions, gated, self.o_index)
        return _viterbi_decode_emissions(
            gated_emissions,
            self._crf_transitions_eff,
            self._crf_start_eff,
            self._crf_end_eff,
        )

    def decode_row(
        self, logits, threshold: float | None = None, apply_temperature: bool = True
    ) -> list[int]:
        import numpy as np

        scaled = (
            self.apply_temperature(logits)
            if apply_temperature
            else np.asarray(logits, dtype=np.float32)
        )
        return self.decode_scaled_row(scaled, threshold)

    def viterbi_decode_row(self, logits, threshold: float | None = None) -> list[int]:
        return self.decode_row(logits, threshold)

    def decode_spans(
        self,
        text: str,
        offsets,
        raw_logits,
        threshold: float | None = None,
        window_starts=None,
        special=None,
        norm_map: list[tuple[int, int]] | None = None,
        norm_len: int | None = None,
        norm_text: str | None = None,
        normalization: str | None = None,
    ) -> list[dict]:
        threshold_value = self.threshold if threshold is None else float(threshold)
        scaled = self.apply_temperature(raw_logits)
        return decode_bio_row_per_window(
            text,
            offsets,
            scaled,
            threshold_value,
            labels=self.labels,
            window_starts=window_starts,
            special=special,
            norm_map=norm_map,
            norm_len=norm_len,
            norm_text=norm_text,
            normalization=normalization or self.normalization,
            window_fusion=self.window_fusion,
            row_decoder=self.decode_scaled_row,
        )

    def export_numpy_state(self) -> dict:
        import numpy as np

        arrays = {
            "transitions": np.asarray(self.transitions, dtype=np.float32),
            "start_transitions": np.asarray(self.start_transitions, dtype=np.float32),
            "end_transitions": np.asarray(self.end_transitions, dtype=np.float32),
            "allowed_transitions": np.asarray(self.allowed_transitions, dtype=np.uint8),
            "allowed_start": np.asarray(self.allowed_start, dtype=np.uint8),
            "illegal_score": np.asarray(self.illegal_score, dtype=np.float32),
            "o_index": np.asarray(self.o_index, dtype=np.int64),
        }
        if self.head_arch == "linear":
            arrays["weight"] = np.asarray(self.linear_weight, dtype=np.float32)
            arrays["bias"] = np.asarray(self.linear_bias, dtype=np.float32)
        else:
            arrays.update(
                {
                    "norm_weight": np.asarray(self.norm_weight, dtype=np.float32),
                    "norm_bias": np.asarray(self.norm_bias, dtype=np.float32),
                    "proj_in_weight": np.asarray(self.proj_in_weight, dtype=np.float32),
                    "proj_in_bias": np.asarray(self.proj_in_bias, dtype=np.float32),
                    "conv_weight": np.asarray(self.conv_weight, dtype=np.float32),
                    "conv_bias": np.asarray(self.conv_bias, dtype=np.float32),
                    "proj_out_weight": np.asarray(self.proj_out_weight, dtype=np.float32),
                    "proj_out_bias": np.asarray(self.proj_out_bias, dtype=np.float32),
                }
            )
        return arrays


def apply_lora_state_to_encoder(encoder, lora_state: dict, config: dict | None = None) -> int:
    """Merge LoRALinear deltas from a lab checkpoint into encoder Linear weights."""
    import numpy as np

    if not lora_state:
        return 0
    import torch

    cfg = dict(config or {})
    pairs: dict[str, dict] = {}
    for key, value in lora_state.items():
        if not isinstance(key, str):
            raise ValueError("lora_state keys must be strings")
        if key.endswith(".lora_a"):
            pairs.setdefault(key[: -len(".lora_a")], {})["lora_a"] = value
        elif key.endswith(".lora_b"):
            pairs.setdefault(key[: -len(".lora_b")], {})["lora_b"] = value
        else:
            raise ValueError(f"unexpected lora_state key: {key}")
    modules = dict(encoder.named_modules())
    merged = 0
    with torch.no_grad():
        for path in sorted(pairs):
            pair = pairs[path]
            if "lora_a" not in pair or "lora_b" not in pair:
                raise ValueError(f"incomplete LoRA pair for {path}")
            module = modules.get(path)
            if module is None or not hasattr(module, "weight"):
                raise ValueError(f"LoRA target module not found in encoder: {path}")
            lora_a = _to_numpy_array(pair["lora_a"]).astype(np.float32)
            lora_b = _to_numpy_array(pair["lora_b"]).astype(np.float32)
            base = _to_numpy_array(module.weight).astype(np.float32)
            if lora_a.ndim != 2 or lora_b.ndim != 2:
                raise ValueError(f"LoRA tensors for {path} must be 2-D")
            rank = int(cfg.get("lora_rank") or cfg.get("rank") or lora_a.shape[0])
            if rank <= 0 or lora_a.shape[0] != rank or lora_b.shape[1] != rank:
                raise ValueError(
                    f"LoRA rank mismatch for {path}: config={rank}, "
                    f"a={lora_a.shape}, b={lora_b.shape}"
                )
            if lora_a.shape[1] != base.shape[1] or lora_b.shape[0] != base.shape[0]:
                raise ValueError(
                    f"LoRA shapes for {path} incompatible with base weight {base.shape}"
                )
            alpha = cfg.get("lora_alpha", cfg.get("alpha", 16.0))
            if isinstance(alpha, bool) or not isinstance(alpha, (int, float)):
                raise ValueError(f"invalid lora_alpha: {alpha!r}")
            scale = float(alpha) / float(rank)
            merged_weight = (base + (lora_b @ lora_a) * scale).astype(np.float32)
            module.weight.copy_(
                torch.from_numpy(merged_weight).to(
                    dtype=module.weight.dtype, device=module.weight.device
                )
            )
            merged += 1
    return merged

