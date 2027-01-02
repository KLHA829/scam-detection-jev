"""Mask batch/window inference, BIO decoding glue, and payload builders."""
from __future__ import annotations

import time

from mask_config import DEFAULT_MASK_SOFT_BUDGET_S
from mask_spans import _finalize_mask_spans


_MASK_MESSAGE_CAP = 10
_MASK_WINDOW_BATCH = 16
_MAX_MASK_WINDOWS = 128
_PII_MASK_RUNTIME_ERROR = "PII mask runtime is not fully initialized"

def _mask_runtime_ready() -> bool:
    serve = _serve_module()
    return (
        serve._MASK_HEAD is not None
        and serve._ENCODER is not None
        and serve._TOKENIZER is not None
        and serve._DEVICE is not None
    )


def _require_mask_runtime() -> None:
    if not _mask_runtime_ready():
        raise RuntimeError(_PII_MASK_RUNTIME_ERROR)


class MaskTruncated(Exception):
    """Tokenizer windows left characters uncovered. A 200 would leave them unmarked."""


def _gap_has_tokens(slice_text: str, tokenizer) -> bool:
    if not slice_text:
        return False
    if tokenizer is None:
        return True
    if isinstance(tokenizer, _serve_module()._FastTokenizerAdapter):
        return tokenizer.has_tokens(slice_text)
    return tokenizer(slice_text, add_special_tokens=False, return_tensors="pt")["input_ids"].numel() > 0


def mask_coverage_truncated(text: str, offsets, tokenizer=None) -> bool:
    """True when tokenizer offsets leave non-tokenless interior gaps or tail uncovered.

    With a tokenizer, an uncovered slice that yields no tokens (spaces, an emoji
    variation selector) is not truncation: the model never sees those characters.
    """
    body = "" if text is None else str(text)
    if not body:
        return False
    intervals = []
    for span in offsets or []:
        try:
            start = int(span[0])
            end = int(span[1])
        except (TypeError, ValueError, IndexError):
            continue
        if end > start:
            intervals.append((max(0, start), min(len(body), end)))
    if not intervals:
        return _gap_has_tokens(body, tokenizer)
    intervals.sort()
    covered = 0
    for start, end in intervals:
        if start > covered and _gap_has_tokens(body[covered:start], tokenizer):
            return True
        covered = max(covered, end)
    if covered < len(body) and _gap_has_tokens(body[covered:], tokenizer):
        return True
    return False


def _plan_mask_window_chunks(
    windows: list[dict],
    max_batch: int = _MASK_WINDOW_BATCH,
    max_pad_tokens: int = 64,
) -> list[list[int]]:
    """Sort windows by token width and greedily pack chunks with bounded padding overhead."""
    if not windows:
        return []
    ordered = sorted(range(len(windows)), key=lambda idx: windows[idx]["width"])
    chunks: list[list[int]] = []
    chunk: list[int] = []
    real_tokens = 0
    for idx in ordered:
        width = windows[idx]["width"]
        if not chunk:
            chunk = [idx]
            real_tokens = width
            continue
        new_count = len(chunk) + 1
        new_real = real_tokens + width
        new_padded = new_count * width
        if len(chunk) < max_batch and (
            new_padded <= 2 * new_real or new_padded - new_real <= max_pad_tokens
        ):
            chunk.append(idx)
            real_tokens = new_real
        else:
            chunks.append(chunk)
            chunk = [idx]
            real_tokens = width
    if chunk:
        chunks.append(chunk)
    return chunks

def _bio_normalize_text(text, normalization: str):
    from pii_mask_norm import (
        _normalize_text_with_map_sanitized,
        sanitize_surrogates,
    )

    safe_text = sanitize_surrogates("" if text is None else str(text))
    normalized_text, norm_map = _normalize_text_with_map_sanitized(
        safe_text, normalization or "none"
    )
    return safe_text, normalized_text, norm_map


def _decode_bio_prepared(prepared, windows, window_logits, head) -> list[list[dict]]:
    import numpy as np

    serve = _serve_module()
    from pii_mask_head import decode_bio_row_per_window

    normalization = serve.resolve_bio_normalization(head)
    window_fusion = serve.resolve_bio_window_fusion(head)
    results: list[list[dict]] = []
    for item in prepared:
        first_window = item["first_window"]
        stop = first_window + item["window_count"]
        offsets = []
        special = []
        boundaries = [0]
        logits_parts = []
        for win_idx in range(first_window, stop):
            window = windows[win_idx]
            window_offsets = window["offsets"]
            offsets.extend((int(span[0]), int(span[1])) for span in window_offsets)
            special.extend(int(span[1]) <= int(span[0]) for span in window_offsets)
            boundaries.append(boundaries[-1] + len(window_offsets))
            logits_parts.append(window_logits[win_idx])
        if logits_parts:
            row_logits = np.concatenate(logits_parts, axis=0).astype(
                np.float32, copy=False
            )
        else:
            row_logits = np.zeros((0, head.num_classes), dtype=np.float32)
        scaled_logits = head.apply_temperature(row_logits)
        decode_kwargs = {}
        if hasattr(head, "decode_scaled_row"):
            decode_kwargs["row_decoder"] = head.decode_scaled_row
        spans = decode_bio_row_per_window(
            item["safe_text"],
            offsets,
            scaled_logits,
            serve._MASK_THRESHOLD,
            labels=head.labels,
            window_starts=boundaries if head.per_window_decode else None,
            special=special,
            norm_map=item["norm_map"],
            norm_len=len(item["norm_map"]),
            norm_text=item.get("normalized_text"),
            normalization=normalization,
            window_fusion=window_fusion,
            **decode_kwargs,
        )
        results.append(_finalize_mask_spans(item["safe_text"], spans))
    return results


def _run_model_mask_spans_batch_bio_onnx(
    texts: list[str],
    *,
    stats: dict[str, int] | None = None,
) -> tuple[list[list[dict]], int]:
    """NumPy/ONNX typed-BIO inference path; intentionally does not import torch."""
    serve = _serve_module()
    _require_mask_runtime()
    if not texts:
        return [], 0
    import numpy as np

    tokenizer = serve._TOKENIZER
    head = serve._MASK_HEAD
    limit = serve.resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    padding_side = getattr(tokenizer, "padding_side", "right")
    normalization = serve.resolve_bio_normalization(head)

    prepared = []
    windows = []
    for text in texts:
        safe_text, normalized_text, norm_map = _bio_normalize_text(text, normalization)
        if not normalized_text:
            prepared.append(
                {
                    "safe_text": safe_text,
                    "normalized_text": normalized_text,
                    "norm_map": norm_map,
                    "first_window": len(windows),
                    "window_count": 0,
                }
            )
            continue
        encoded_windows = tokenizer.encode_windows(normalized_text, limit, stride)
        n_windows = len(encoded_windows)
        if n_windows > serve._MAX_MASK_WINDOWS:
            raise ValueError("message too long")
        window_offsets = [list(encoded.offsets) for encoded in encoded_windows]
        flat_offsets = (span for window in window_offsets for span in window)
        if mask_coverage_truncated(normalized_text, flat_offsets, tokenizer):
            raise MaskTruncated("mask truncated")

        first_window = len(windows)
        for row, encoded in enumerate(encoded_windows):
            row_ids = np.asarray(encoded.ids, dtype=np.int64)
            row_mask = np.asarray(encoded.attention_mask, dtype=np.int64)
            width = int(row_mask.sum())
            if width <= 0:
                width = int(row_ids.shape[0])
            offsets = window_offsets[row]
            if width < len(row_ids):
                active = slice(-width, None) if padding_side == "left" else slice(width)
                row_ids = row_ids[active]
                row_mask = row_mask[active]
                offsets = offsets[active]
            windows.append(
                {
                    "input_ids": row_ids,
                    "attention_mask": row_mask,
                    "width": width,
                    "offsets": offsets,
                }
            )
        prepared.append(
            {
                "safe_text": safe_text,
                "normalized_text": normalized_text,
                "norm_map": norm_map,
                "first_window": first_window,
                "window_count": n_windows,
            }
        )

    pad_id = tokenizer.pad_token_id if getattr(tokenizer, "pad_token_id", None) is not None else 0
    window_logits: list = [None] * len(windows)
    with serve._MASK_LOCK:
        for chunk_indices in _plan_mask_window_chunks(windows):
            chunk = [windows[win_idx] for win_idx in chunk_indices]
            width = max(item["width"] for item in chunk)
            batch_ids = np.full((len(chunk), width), pad_id, dtype=np.int64)
            batch_mask = np.zeros((len(chunk), width), dtype=np.int64)
            if stats is not None:
                stats["tokens"] = stats.get("tokens", 0) + len(chunk) * width
            for row, item in enumerate(chunk):
                if padding_side == "left":
                    batch_ids[row, width - item["width"] :] = item["input_ids"]
                    batch_mask[row, width - item["width"] :] = item["attention_mask"]
                else:
                    batch_ids[row, : item["width"]] = item["input_ids"]
                    batch_mask[row, : item["width"]] = item["attention_mask"]
            raw_hidden = serve._ENCODER(batch_ids, batch_mask)
            if getattr(head, "head_arch", "linear") == "conv_mlp":
                head_mask = np.zeros((len(chunk), width), dtype=bool)
                for row, item in enumerate(chunk):
                    if padding_side == "left":
                        head_mask[row, width - item["width"] :] = True
                    else:
                        head_mask[row, : item["width"]] = True
                logits = head.logits(raw_hidden, mask=head_mask)
            else:
                logits = head.logits(raw_hidden)
            for row, win_idx in enumerate(chunk_indices):
                item = windows[win_idx]
                if padding_side == "left":
                    row_logits = logits[row, width - item["width"] :]
                else:
                    row_logits = logits[row, : item["width"]]
                window_logits[win_idx] = np.asarray(row_logits, dtype=np.float32)

    results = _decode_bio_prepared(prepared, windows, window_logits, head)
    return results, len(windows)


def _model_mask_spans_batch_bio_onnx(
    texts: list[str],
    *,
    stats: dict[str, int] | None = None,
) -> list[list[dict]]:
    results, window_count = _run_model_mask_spans_batch_bio_onnx(texts, stats=stats)
    _serve_module()._trim_malloc_after_batch(window_count)
    return results


def _run_model_mask_spans_batch_bio_torch(
    texts: list[str],
    *,
    stats: dict[str, int] | None = None,
) -> tuple[list[list[dict]], int]:
    serve = _serve_module()
    _require_mask_runtime()
    if not texts:
        return [], 0
    import numpy as np
    import torch

    tokenizer = serve._TOKENIZER
    head = serve._MASK_HEAD
    limit = serve.resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    padding_side = getattr(tokenizer, "padding_side", "right")
    normalization = serve.resolve_bio_normalization(head)

    prepared = []
    windows = []
    for text in texts:
        safe_text, normalized_text, norm_map = _bio_normalize_text(text, normalization)
        if not normalized_text:
            prepared.append(
                {
                    "safe_text": safe_text,
                    "normalized_text": normalized_text,
                    "norm_map": norm_map,
                    "first_window": len(windows),
                    "window_count": 0,
                }
            )
            continue
        encoded = tokenizer(
            normalized_text,
            truncation=True,
            max_length=limit,
            stride=stride,
            return_overflowing_tokens=True,
            padding=True,
            add_special_tokens=True,
            return_offsets_mapping=True,
            return_tensors="pt",
        )
        n_windows = int(encoded["input_ids"].shape[0])
        if n_windows > serve._MAX_MASK_WINDOWS:
            raise ValueError("message too long")
        window_offsets = encoded["offset_mapping"].detach().cpu().tolist()
        flat_offsets = (span for window in window_offsets for span in window)
        if mask_coverage_truncated(normalized_text, flat_offsets, tokenizer):
            raise MaskTruncated("mask truncated")

        input_ids = encoded["input_ids"].detach().cpu()
        attention_mask = encoded["attention_mask"].detach().cpu()
        first_window = len(windows)
        for row in range(n_windows):
            width = int(attention_mask[row].sum().item())
            if width <= 0:
                width = int(input_ids[row].shape[0])
            if padding_side == "left":
                row_ids = input_ids[row, -width:].clone()
                row_mask = attention_mask[row, -width:].clone()
                row_offsets = window_offsets[row][-width:]
            else:
                row_ids = input_ids[row, :width].clone()
                row_mask = attention_mask[row, :width].clone()
                row_offsets = window_offsets[row][:width]
            windows.append(
                {
                    "input_ids": row_ids,
                    "attention_mask": row_mask,
                    "width": width,
                    "offsets": row_offsets,
                }
            )
        prepared.append(
            {
                "safe_text": safe_text,
                "normalized_text": normalized_text,
                "norm_map": norm_map,
                "first_window": first_window,
                "window_count": n_windows,
            }
        )

    pad_id = tokenizer.pad_token_id if getattr(tokenizer, "pad_token_id", None) is not None else 0
    window_logits: list = [None] * len(windows)
    with serve._MASK_LOCK:
        with torch.inference_mode():
            for chunk_indices in _plan_mask_window_chunks(windows):
                chunk = [windows[win_idx] for win_idx in chunk_indices]
                width = max(item["width"] for item in chunk)
                batch_ids = torch.full(
                    (len(chunk), width),
                    pad_id,
                    dtype=chunk[0]["input_ids"].dtype,
                )
                batch_mask = torch.zeros(
                    (len(chunk), width),
                    dtype=chunk[0]["attention_mask"].dtype,
                )
                if stats is not None:
                    stats["tokens"] = stats.get("tokens", 0) + len(chunk) * width
                for row, item in enumerate(chunk):
                    if padding_side == "left":
                        batch_ids[row, width - item["width"] :] = item["input_ids"]
                        batch_mask[row, width - item["width"] :] = item["attention_mask"]
                    else:
                        batch_ids[row, : item["width"]] = item["input_ids"]
                        batch_mask[row, : item["width"]] = item["attention_mask"]
                if head.feature_mode == "concat":
                    output = serve._ENCODER(
                        input_ids=batch_ids.to(serve._DEVICE),
                        attention_mask=batch_mask.to(serve._DEVICE),
                        output_hidden_states=True,
                    )
                    hidden_states = getattr(output, "hidden_states", None)
                    if hidden_states is None:
                        raise ValueError("encoder did not return hidden_states for concat BIO head")
                    selected = list(hidden_states)[-head.feature_layers :]
                    if len(selected) != head.feature_layers:
                        raise ValueError(
                            f"expected {head.feature_layers} hidden layers, got {len(selected)}"
                        )
                    raw_tensor = torch.cat([layer.float() for layer in selected], dim=-1)
                else:
                    output = serve._ENCODER(
                        input_ids=batch_ids.to(serve._DEVICE),
                        attention_mask=batch_mask.to(serve._DEVICE),
                    )
                    raw_tensor = output.last_hidden_state
                raw_hidden = raw_tensor.detach().cpu().numpy()
                if getattr(head, "head_arch", "linear") == "conv_mlp":
                    head_mask = np.zeros((len(chunk), width), dtype=bool)
                    for row, item in enumerate(chunk):
                        if padding_side == "left":
                            head_mask[row, width - item["width"] :] = True
                        else:
                            head_mask[row, : item["width"]] = True
                    logits = head.logits(raw_hidden, mask=head_mask)
                else:
                    logits = head.logits(raw_hidden)
                for row, win_idx in enumerate(chunk_indices):
                    item = windows[win_idx]
                    if padding_side == "left":
                        row_logits = logits[row, width - item["width"] :]
                    else:
                        row_logits = logits[row, : item["width"]]
                    window_logits[win_idx] = row_logits

    results = _decode_bio_prepared(prepared, windows, window_logits, head)
    return results, len(windows)


def _model_mask_spans_batch_bio_torch(
    texts: list[str],
    *,
    stats: dict[str, int] | None = None,
) -> list[list[dict]]:
    results, window_count = _run_model_mask_spans_batch_bio_torch(texts, stats=stats)
    _serve_module()._trim_malloc_after_batch(window_count)
    return results


def model_mask_spans_batch(texts: list[str]) -> list[list[dict]]:
    """Character spans for a batch of messages from the fine-tuned mask head."""
    serve = _serve_module()
    _require_mask_runtime()
    if not texts:
        return []
    from pii_mask_head import TypedBioCrfHead, TypedBioLinearHead

    if not isinstance(serve._MASK_HEAD, (TypedBioLinearHead, TypedBioCrfHead)):
        raise RuntimeError(
            "Unsupported legacy non-BIO PII mask head; use jevlike-pii-mask-v5-conv-crf or jevlike-pii-mask-v4-bio"
        )
    v5_stats: dict[str, int] = {"tokens": 0}
    t0 = time.monotonic()
    if isinstance(serve._ENCODER, serve._OnnxEncoderAdapter) and isinstance(serve._TOKENIZER, serve._FastTokenizerAdapter):
        results = _model_mask_spans_batch_bio_onnx(texts, stats=v5_stats)
    else:
        results = _model_mask_spans_batch_bio_torch(texts, stats=v5_stats)
    v5_elapsed = max(0.0, time.monotonic() - t0)
    name_guard = getattr(serve, "_NAME_GUARD", None)
    if name_guard is not None:
        v5_tokens = v5_stats.get("tokens", 0)
        sec_per_token = (v5_elapsed / v5_tokens) if v5_tokens > 0 else None
        budget_s = serve.resolve_name_guard_time_budget_s()
        if budget_s is None:
            guard_deadline = None
        else:
            remaining = min(budget_s, max(0.0, DEFAULT_MASK_SOFT_BUDGET_S - v5_elapsed))
            guard_deadline = time.monotonic() + remaining
        # Release _MASK_LOCK between name-guard chunks so one long message cannot starve other chats.
        results = name_guard.augment_spans_batch(
            texts,
            results,
            serve._ENCODER,
            serve._TOKENIZER,
            device=serve._DEVICE,
            lock=serve._MASK_LOCK,
            deadline=guard_deadline,
            sec_per_token=sec_per_token,
        )
    return results


def model_mask_spans(text: str) -> list[dict]:
    """Character spans from the fine-tuned mask head. Fails closed when not loaded."""
    return model_mask_spans_batch([text])[0]


def mask_payload(messages: list) -> dict:
    if len(messages) > _MASK_MESSAGE_CAP:
        raise ValueError("at most 10 messages")
    _require_mask_runtime()
    if any(not isinstance(item, str) for item in messages):
        raise ValueError("message must be a string")
    rows = [{"spans": spans} for spans in model_mask_spans_batch(messages)]
    return {
        "ok": True,
        "model": "jevlike",
        "method": "jevlike_pii_head",
        "messages": rows,
    }

def _serve_module():
    import jevlike_serve

    return jevlike_serve

