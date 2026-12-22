"""Token-level PII head on top of a frozen HF encoder.

Desensitisation needs a yes/no on each token. This module trains and runs the
AttentionHead with token-level mask/keep supervision over the encoder states.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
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
)


_LURE_STOP_BEFORE = set(",，。:：;；!！?？()（）\"'「」『』")
_NAME_PREFIX_CHARS = set(
    "陳李黃張劉周吳鄭王何梁馬羅蔡楊許謝郭洪曾邱廖賴徐朱葉沈韓馮鄧曹彭鍾蔣蕭潘譚汪陸蘇盧唐孫魏方石余姚戴宋范杜丁傅江夏高林胡袁于董程呂阮莊簡連康雷畢翁游伍古屈甄聶湯岑霍龍莫嚴龔區丘韋麥尹駱黎尤陽馬官葛狐甫容徒轅阿abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-"
)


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
            inside_url_or_email = "@" in span_slice or "/" in span_slice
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
            if not inside_url_or_email and not preceded_by_name_char:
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


def onnx_encoder_cache_valid(
    directory: Path,
    encoder_id: str,
    feature_mode: str = "last",
    feature_layers: int = 0,
) -> bool:
    required = (
        directory / "encoder.onnx",
        directory / "encoder.onnx.data",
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
    expected_mode = str(feature_mode or "last")
    if str(meta.get("feature_mode") or "last") != expected_mode:
        return False
    if expected_mode == "concat":
        meta_layers = meta.get("feature_layers")
        if (
            not isinstance(meta_layers, int)
            or isinstance(meta_layers, bool)
            or meta_layers <= 0
        ):
            return False
        if int(feature_layers) > 0 and meta_layers != int(feature_layers):
            return False
    fingerprint, is_local = encoder_source_identity(encoder_id)
    if is_local:
        return fingerprint is not None and meta.get("encoder_fingerprint") == fingerprint
    if meta.get("encoder_is_local"):
        return False
    if fingerprint is not None:
        return meta.get("encoder_fingerprint") == fingerprint
    return True


TYPED_BIO_HEAD_TYPE = "typed_bio_linear_viterbi"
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

    cfg_hidden = _positive_int(cfg.get("hidden_dim"), "hidden_dim")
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
                    logit_sums.append(np.zeros(logits_array.shape[1], dtype=np.float32))
                weight_sums[slot] += weight
                logit_sums[slot] += logits_array[token_index] * np.float32(weight)
        if keys:
            order = sorted(range(len(keys)), key=lambda index: keys[index])
            fused_logits = np.zeros(
                (len(order), logits_array.shape[1]), dtype=np.float32
            )
            for destination, source in enumerate(order):
                total = weight_sums[source]
                if total > 0.0:
                    fused_logits[destination] = logit_sums[source] / np.float32(total)
            decoded = viterbi_decode_row(fused_logits, threshold, labels=label_list)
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
            decoded = viterbi_decode_row(
                logits_array[active], threshold, labels=label_list
            )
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
            return (centered / np.sqrt(variance + self.eps)).astype(np.float32)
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
        normed = centered / np.sqrt(variance + self.eps)
        return normed.reshape(*values.shape[:-1], expected).astype(np.float32)

    def logits(self, raw):
        features = self.normalized_features(raw)
        return (features @ self.weight.T + self.bias).astype("float32")

    def apply_temperature(self, logits):
        import numpy as np

        values = np.asarray(logits, dtype=np.float32)
        if values.ndim < 1 or int(values.shape[-1]) != self.num_classes:
            raise ValueError(
                f"logits must have {self.num_classes} classes, got shape {values.shape}"
            )
        return (values / self.temperature_vector).astype(np.float32)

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
        return (1.0 - probs[..., self.o_index]).astype(np.float32)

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
