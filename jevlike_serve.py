#!/usr/bin/env python3
"""Persistent HF-encoder PII mask worker (Pi / CPU friendly).

Loads the fine-tuned PII AttentionHead (~2 MB) and the frozen Hugging Face
encoder (`hfl/chinese-roberta-wwm-ext` by default) from the Hub on first run.
The encoder is NOT shipped in git.

POST /v1/mask   {"messages":["..."]} -> {messages:[{spans:[{start,end,label}]}]}
GET  /health

Spans from the required PII AttentionHead are extended for explicit personal
fields after successful inference. find_mask_spans remains the
training label helper; it is not applied to this response. The caller replaces
the spans; this response never echoes the source text.
"""
from __future__ import annotations

import ctypes
import gc
import hashlib
import hmac
import importlib.util
import ipaddress
import json
import math
import os
import pickle
import signal
import subprocess
import sys
import threading
import time
import traceback
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from mask_spans import (  # noqa: F401 - re-exported for scam-detection-jev-lab
    _NAME_TOKEN,
    _drop_order_reference_spans,
    _finalize_mask_spans,
    _sanitize_surrogates,
    _to_utf16_spans,
    _url_spans,
    find_high_precision_spans,
    find_mask_spans,
    is_valid_hkid,
    is_valid_luhn_card,
    merge_mask_spans,
    snap_atomic_span_boundaries,
)

ROOT = Path(__file__).resolve().parent
DEFAULT_ENCODER = "hfl/chinese-roberta-wwm-ext"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766
DEFAULT_MAX_BODY = 65536
DEFAULT_MAX_CONCURRENT_REQUESTS = 8
DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS = 10.0
HOST_HEADER_ALIASES = frozenset({"host.docker.internal"})


def env_str(name: str, default: str) -> str:
    """Blank systemd Environment= lines are empty strings, not unset."""
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return str(raw).strip()


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return int(str(raw).strip())


def _initial_env_int(name: str, default: int) -> int:
    try:
        return env_int(name, default)
    except ValueError:
        return default


def resolve_port() -> int:
    raw = env_str("JEVLIKE_PORT", str(DEFAULT_PORT))
    try:
        port = int(raw)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_PORT 必須係 1 至 65535 之間嘅整數（收到 {raw!r}）。\n"
            f"JEVLIKE_PORT must be an integer between 1 and 65535 (got {raw!r})."
        ) from exc
    if not 1 <= port <= 65535:
        raise ValueError(
            f"JEVLIKE_PORT 必須係 1 至 65535 之間嘅整數（收到 {raw!r}）。\n"
            f"JEVLIKE_PORT must be an integer between 1 and 65535 (got {raw!r})."
        )
    return port


def resolve_max_body() -> int:
    raw = env_str("JEVLIKE_MAX_BODY", str(DEFAULT_MAX_BODY))
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_MAX_BODY 必須係正整數位元組（收到 {raw!r}）。\n"
            f"JEVLIKE_MAX_BODY must be a positive integer number of bytes (got {raw!r})."
        ) from exc
    if value <= 0:
        raise ValueError(
            f"JEVLIKE_MAX_BODY 必須係正整數位元組（收到 {raw!r}）。\n"
            f"JEVLIKE_MAX_BODY must be a positive integer number of bytes (got {raw!r})."
        )
    return value


def resolve_max_concurrent_requests() -> int:
    raw = env_str(
        "JEVLIKE_MAX_CONCURRENT_REQUESTS",
        str(DEFAULT_MAX_CONCURRENT_REQUESTS),
    )
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_MAX_CONCURRENT_REQUESTS 必須係正整數（收到 {raw!r}）。\n"
            f"JEVLIKE_MAX_CONCURRENT_REQUESTS must be a positive integer (got {raw!r})."
        ) from exc
    if value <= 0:
        raise ValueError(
            f"JEVLIKE_MAX_CONCURRENT_REQUESTS 必須係正整數（收到 {raw!r}）。\n"
            f"JEVLIKE_MAX_CONCURRENT_REQUESTS must be a positive integer (got {raw!r})."
        )
    return value


def _initial_max_concurrent_requests() -> int:
    try:
        value = env_int(
            "JEVLIKE_MAX_CONCURRENT_REQUESTS",
            DEFAULT_MAX_CONCURRENT_REQUESTS,
        )
    except ValueError:
        return DEFAULT_MAX_CONCURRENT_REQUESTS
    return value if value > 0 else DEFAULT_MAX_CONCURRENT_REQUESTS


def unloaded_env_file_keys(env_file: Path = ROOT / ".env") -> list[str]:
    """JEVLIKE_* keys set in .env but absent from the environment (this worker never reads .env)."""
    if not env_file.is_file():
        return []
    keys = []
    for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
        name, sep, value = line.strip().removeprefix("export ").partition("=")
        name = name.strip()
        if sep and name.startswith("JEVLIKE_") and value.strip() and name not in os.environ:
            keys.append(name)
    return keys


ENCODER_DOWNLOAD_NOTE = (
    "[WARN] First run downloads the frozen HF encoder "
    f"{DEFAULT_ENCODER} (~400 MB) into the Hugging Face cache. "
    "On a Raspberry Pi this can take several minutes and needs disk + RAM."
)

DEVICE = os.environ.get("JEVLIKE_DEVICE", "cpu")
HOST = env_str("JEVLIKE_HOST", DEFAULT_HOST)
PORT = _initial_env_int("JEVLIKE_PORT", DEFAULT_PORT)
API_KEY = env_str("JEVLIKE_API_KEY", "")
MAX_BODY = _initial_env_int("JEVLIKE_MAX_BODY", DEFAULT_MAX_BODY)
MAX_CONCURRENT_REQUESTS = _initial_max_concurrent_requests()
_MASK_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)


class ActiveRequestTracker:
    def __init__(self) -> None:
        self._condition = threading.Condition()
        self._active = 0

    def begin(self) -> None:
        with self._condition:
            self._active += 1

    def end(self) -> None:
        with self._condition:
            self._active -= 1
            if self._active <= 0:
                self._active = 0
                self._condition.notify_all()

    @property
    def active(self) -> int:
        with self._condition:
            return self._active

    def wait_idle(self, timeout: float) -> bool:
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._condition:
            while self._active > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._condition.wait(remaining)
            return True


_ACTIVE_REQUESTS = ActiveRequestTracker()

_ENCODER = None
_TOKENIZER = None
_ENCODER_ID = None
_DEVICE = None
_MASK_LOCK = threading.Lock()
_MASK_HEAD = None
_MASK_THRESHOLD = 0.5
_MASK_TEMPERATURE = 1.0
_MASK_CFG: dict | None = None
_MASK_PATH: Path | None = None
_MASK_OPTION_CACHE = None
_BACKEND: str | None = None
DEFAULT_MASK_CKPT = ROOT / "models" / "jevlike_hf_pii_mask.pt"


def resolve_mask_temperature(config: dict | None) -> float:
    """Optional positive finite calibration temperature from checkpoint config."""
    if not config or "temperature" not in config or config["temperature"] is None:
        return 1.0
    raw = config["temperature"]
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"invalid mask temperature: {raw!r} (expected positive finite number)")
    try:
        value = float(raw)
    except OverflowError as exc:
        raise ValueError(f"invalid mask temperature: {raw!r} (expected positive finite number)") from exc
    if not math.isfinite(value) or value <= 0.0:
        raise ValueError(f"invalid mask temperature: {raw!r} (expected positive finite number)")
    return value


def resolve_backend() -> str:
    backend = env_str("JEVLIKE_BACKEND", "auto").lower()
    if backend not in {"auto", "onnx", "torch"}:
        raise ValueError("JEVLIKE_BACKEND must be auto, onnx, or torch")
    return backend


def resolve_threads() -> int:
    threads = env_int("JEVLIKE_THREADS", 0)
    if threads <= 0:
        return min(4, os.cpu_count() or 2)
    return threads


def resolve_onnx_cache_dir() -> Path:
    configured = env_str("JEVLIKE_ONNX_CACHE_DIR", "")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".cache" / "scam-detection-jev" / "onnx"


def _trim_malloc() -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        pass


_MALLOC_TRIM_WINDOW_THRESHOLD = 4


def _trim_malloc_after_batch(window_count: int) -> None:
    if window_count > _MALLOC_TRIM_WINDOW_THRESHOLD:
        _trim_malloc()


def _module_available(name: str) -> bool:
    if name in sys.modules:
        return sys.modules[name] is not None
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _onnx_deps_available() -> bool:
    return all(_module_available(name) for name in ("onnxruntime", "tokenizers", "numpy"))


def _missing_onnx_export_deps() -> list[str]:
    return [name for name in ("torch", "transformers", "onnx") if not _module_available(name)]


def _encoder_cache_dir(cache_dir: Path, encoder_id: str) -> Path:
    from pii_mask_head import encoder_cache_key

    return cache_dir / "encoders" / encoder_cache_key(encoder_id)


def _head_cache_paths(cache_dir: Path, checkpoint: Path) -> tuple[Path, Path]:
    digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()[:16]
    return cache_dir / "heads" / f"{digest}.npz", cache_dir / "heads" / f"{digest}.json"


def _read_json_file(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _onnx_encoder_cache_valid(
    directory: Path,
    encoder_id: str,
    feature_mode: str = "last",
    feature_layers: int = 0,
    source_encoder_id: str | None = None,
) -> bool:
    from pii_mask_head import onnx_encoder_cache_valid

    return onnx_encoder_cache_valid(
        directory,
        encoder_id,
        feature_mode=feature_mode,
        feature_layers=feature_layers,
        source_encoder_id=source_encoder_id,
    )


class _OnnxEncoderAdapter:
    def __init__(
        self,
        session,
        output_names=None,
        feature_mode: str = "last",
        feature_layers: int = 4,
    ):
        self.session = session
        self.output_names = list(output_names) if output_names else ["last_hidden_state"]
        self.feature_mode = str(feature_mode or "last")
        self.feature_layers = int(feature_layers)

    def __call__(self, input_ids, attention_mask):
        import numpy as np

        ids = np.asarray(input_ids, dtype=np.int64)
        mask = np.asarray(attention_mask, dtype=np.int64)
        outputs = self.session.run(
            self.output_names,
            {"input_ids": ids, "attention_mask": mask},
        )
        if self.feature_mode == "concat":
            arrays = [np.asarray(item, dtype=np.float32) for item in outputs]
            if len(arrays) == 1:
                return arrays[0]
            return np.concatenate(arrays, axis=-1)
        return outputs[0]


class IncompatibleMaskRuntimeError(ValueError):
    """Source checkpoint and selected encoder have incompatible dimensions."""


class _OnnxMaskHeadAdapter:
    def __init__(self, arrays, rank: int, eps: float = 1e-5, hidden_size: int | None = None):
        required = (
            "context_norm_weight",
            "context_norm_bias",
            "option_norm_weight",
            "option_norm_bias",
            "query_weight",
            "key_weight",
        )
        missing = [name for name in required if name not in arrays]
        if missing:
            raise ValueError(f"ONNX head cache is missing arrays: {', '.join(missing)}")
        self.rank = int(rank)
        if self.rank <= 0:
            raise ValueError(f"ONNX head rank must be positive, got {self.rank}")
        self.eps = float(eps)
        self.context_norm_weight = arrays["context_norm_weight"].astype("float32", copy=False)
        self.context_norm_bias = arrays["context_norm_bias"].astype("float32", copy=False)
        self.option_norm_weight = arrays["option_norm_weight"].astype("float32", copy=False)
        self.option_norm_bias = arrays["option_norm_bias"].astype("float32", copy=False)
        self.query_weight = arrays["query_weight"].astype("float32", copy=False)
        self.key_weight = arrays["key_weight"].astype("float32", copy=False)

        if self.query_weight.ndim != 2 or self.query_weight.shape[0] != self.rank:
            raise ValueError(
                f"ONNX head query_weight shape {self.query_weight.shape} incompatible with rank {self.rank}"
            )
        head_hidden = int(self.query_weight.shape[1])
        if head_hidden <= 0:
            raise ValueError(f"ONNX head hidden_size must be positive, got {head_hidden}")
        if hidden_size is not None and head_hidden != int(hidden_size):
            raise IncompatibleMaskRuntimeError(
                f"ONNX head hidden_size {head_hidden} does not match encoder hidden_size {int(hidden_size)}"
            )
        if self.key_weight.shape != (self.rank, head_hidden):
            raise ValueError(
                f"ONNX head key_weight shape {self.key_weight.shape} != {(self.rank, head_hidden)}"
            )
        for norm_name in (
            "context_norm_weight",
            "context_norm_bias",
            "option_norm_weight",
            "option_norm_bias",
        ):
            arr = getattr(self, norm_name)
            if arr.shape != (head_hidden,):
                raise ValueError(f"ONNX head {norm_name} shape {arr.shape} != {(head_hidden,)}")
        self.hidden_size = head_hidden

    def _layer_norm(self, value, weight, bias):
        import numpy as np

        x = np.asarray(value, dtype=np.float32)
        mean = x.mean(axis=-1, keepdims=True)
        centered = x - mean
        variance = np.mean(centered * centered, axis=-1, keepdims=True)
        centered /= np.sqrt(variance + self.eps)
        centered *= weight
        centered += bias
        return centered

    def mask_option_logits_np(self, context_hidden, option_hidden, mask_index: int = 0):
        import numpy as np

        context = self._layer_norm(context_hidden, self.context_norm_weight, self.context_norm_bias)
        options = self._layer_norm(option_hidden, self.option_norm_weight, self.option_norm_bias)
        key = np.matmul(context, self.key_weight.T)
        if np.asarray(options).ndim == 2:
            query = np.matmul(options, self.query_weight.T)
            return np.matmul(key, query[mask_index]) / math.sqrt(self.rank)
        query = np.matmul(options, self.query_weight.T)
        scores = np.einsum("bnr,blr->bnl", query, key) / math.sqrt(self.rank)
        return scores[:, mask_index, :]

    @staticmethod
    def sigmoid(values):
        import numpy as np

        x = np.asarray(values, dtype=np.float32)
        out = np.empty_like(x, dtype=np.float32)
        positive = x >= 0
        out[positive] = 1.0 / (1.0 + np.exp(-x[positive]))
        exp_x = np.exp(x[~positive])
        out[~positive] = exp_x / (1.0 + exp_x)
        return out


class _FastTokenizerAdapter:
    def __init__(self, tokenizer_json: Path, pad_token_id: int, padding_side: str):
        from tokenizers import Tokenizer

        self.tokenizer = Tokenizer.from_file(str(tokenizer_json))
        self.pad_token_id = int(pad_token_id or 0)
        self.padding_side = padding_side or "right"
        self._lock = threading.Lock()

    def encode_windows(self, text: str, limit: int, stride: int):
        with self._lock:
            self.tokenizer.enable_truncation(max_length=limit, stride=stride)
            self.tokenizer.no_padding()
            encoded = self.tokenizer.encode(text, add_special_tokens=True)
        return [encoded, *encoded.overflowing]

    def encode_options(self, options: list[str], max_length: int = 16):
        import numpy as np

        with self._lock:
            self.tokenizer.enable_truncation(max_length=max_length, stride=0)
            self.tokenizer.no_padding()
            encoded = [self.tokenizer.encode(text, add_special_tokens=True) for text in options]
        width = max((len(item.ids) for item in encoded), default=0)
        ids = np.full((len(encoded), width), self.pad_token_id, dtype=np.int64)
        mask = np.zeros((len(encoded), width), dtype=np.int64)
        for row, item in enumerate(encoded):
            length = len(item.ids)
            row_ids = np.asarray(item.ids, dtype=np.int64)
            row_mask = np.asarray(item.attention_mask, dtype=np.int64)
            if self.padding_side == "left":
                ids[row, width - length :] = row_ids
                mask[row, width - length :] = row_mask
            else:
                ids[row, :length] = row_ids
                mask[row, :length] = row_mask
        return ids, mask

    def has_tokens(self, text: str) -> bool:
        with self._lock:
            self.tokenizer.no_truncation()
            self.tokenizer.no_padding()
            encoded = self.tokenizer.encode(text, add_special_tokens=False)
        return len(encoded.ids) > 0


def resolve_mask_checkpoint() -> Path:
    spec = os.environ.get("JEVLIKE_MASK_CKPT", "").strip()
    if spec:
        path = Path(spec).expanduser()
        if not path.is_file():
            raise FileNotFoundError(
                f"搵唔到遮罩模型檔案：{path}。請先執行 scripts/download_pii_mask_ckpt.sh，或檢查 JEVLIKE_MASK_CKPT 設定。\n"
                f"JEVLIKE_MASK_CKPT not found: {path}. "
                "Run scripts/download_pii_mask_ckpt.sh (see models/README.md)."
            )
        return path
    if DEFAULT_MASK_CKPT.is_file():
        return DEFAULT_MASK_CKPT
    raise FileNotFoundError(
        f"搵唔到預設遮罩模型檔案：{DEFAULT_MASK_CKPT}。請先執行 scripts/download_pii_mask_ckpt.sh，或設定 JEVLIKE_MASK_CKPT。\n"
        f"PII mask checkpoint not found: {DEFAULT_MASK_CKPT}. "
        "Run scripts/download_pii_mask_ckpt.sh or set JEVLIKE_MASK_CKPT (see models/README.md)."
    )


def _run_onnx_export(checkpoint: Path, cache_dir: Path) -> dict:
    cmd = [
        sys.executable,
        str(ROOT / "scripts" / "export_pii_mask_onnx.py"),
        "--checkpoint",
        str(checkpoint),
        "--cache-dir",
        str(cache_dir),
        "--json",
    ]
    if os.environ.get("JEVLIKE_ENCODER"):
        cmd.extend(["--encoder", os.environ["JEVLIKE_ENCODER"]])
    elif os.environ.get("JEVLIKE_HF_MODEL"):
        cmd.extend(["--encoder", os.environ["JEVLIKE_HF_MODEL"]])
    completed = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "export failed").strip()[-1200:]
        raise RuntimeError(f"pii mask ONNX export failed: {detail}")
    try:
        return json.loads(completed.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as exc:
        raise RuntimeError("pii mask ONNX export returned invalid JSON") from exc


def _is_typed_bio_config(config) -> bool:
    return str((config or {}).get("head_type") or "") == "typed_bio_linear_viterbi"


def _is_bio_crf_config(config) -> bool:
    from pii_mask_head import is_bio_crf_head_type

    return is_bio_crf_head_type((config or {}).get("head_type"))


def _is_bio_config(config) -> bool:
    return _is_typed_bio_config(config) or _is_bio_crf_config(config)


def _has_lora_onnx_metadata(config: dict, head_meta: dict | None = None) -> bool:
    if (config or {}).get("base_encoder"):
        return True
    cache_id = str((head_meta or {}).get("encoder_cache_id") or "")
    return "#lora:" in cache_id


def _resolve_onnx_encoder_source(config: dict, head_meta: dict | None = None) -> str:
    env_encoder = os.environ.get("JEVLIKE_ENCODER") or os.environ.get("JEVLIKE_HF_MODEL")
    if env_encoder:
        return env_encoder
    merged = dict(config or {})
    if _has_lora_onnx_metadata(merged, head_meta):
        base_encoder = merged.get("base_encoder")
        if base_encoder:
            return str(base_encoder)
    return str(merged.get("hf_model") or DEFAULT_ENCODER)


def _bio_encoder_feature_settings(
    config: dict,
    enc_dir: Path | None = None,
    head_meta: dict | None = None,
) -> tuple[str, int]:
    meta = dict(head_meta or {})
    merged = dict(config or {})
    if not merged.get("head_type") and meta.get("head_type"):
        merged["head_type"] = meta.get("head_type")
    if not _is_bio_config(merged):
        return "last", 0
    from pii_mask_head import resolve_bio_feature_mode

    for key in (
        "feature_mode",
        "feature_layers",
        "input_dim",
        "hidden_dim",
        "encoder_hidden_dim",
    ):
        if merged.get(key) is None and meta.get(key) is not None:
            merged[key] = meta.get(key)
    if (
        merged.get("hidden_dim") is None
        and merged.get("encoder_hidden_dim") is None
        and meta.get("hidden_size") is not None
    ):
        merged["hidden_dim"] = meta.get("hidden_size")
    hidden_size = None
    if enc_dir is not None:
        tokenizer_meta = _read_json_file(enc_dir / "tokenizer_meta.json")
        candidate = tokenizer_meta.get("hidden_size")
        if isinstance(candidate, int) and not isinstance(candidate, bool):
            hidden_size = candidate
    input_dim = merged.get("input_dim")
    mode, layers, _resolved_hidden = resolve_bio_feature_mode(
        merged,
        input_dim=input_dim if isinstance(input_dim, int) and not isinstance(input_dim, bool) else None,
        hidden_dim=hidden_size,
    )
    return mode, layers


def _resolve_bio_onnx_output_names(session, feature_mode: str, feature_layers: int) -> list[str]:
    expected = [f"hidden_state_{index}" for index in range(int(feature_layers))]
    if feature_mode == "last":
        getter = getattr(session, "get_outputs", None)
        if callable(getter):
            names = [getattr(output, "name", "") for output in getter()]
            if "last_hidden_state" in names:
                return ["last_hidden_state"]
            if names:
                return [names[0]]
        return ["last_hidden_state"]
    getter = getattr(session, "get_outputs", None)
    if not callable(getter):
        return expected
    names = [getattr(output, "name", "") for output in getter()]
    if all(name in names for name in expected):
        return expected
    hidden_names = [
        name
        for name in names
        if "hidden_state" in name.lower() and name != "last_hidden_state"
    ]
    if len(hidden_names) >= int(feature_layers):
        return hidden_names[-int(feature_layers) :]
    if "hidden_states" in names:
        return ["hidden_states"]
    if names:
        return names[-int(feature_layers) :]
    return expected


def _load_onnx_runtime(path: Path, threads: int) -> dict:
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    import numpy as np
    import onnxruntime as ort

    cache_dir = resolve_onnx_cache_dir()
    head_npz, head_json = _head_cache_paths(cache_dir, path)
    head_meta = _read_json_file(head_json)
    config = dict(head_meta.get("config") or {}) if head_meta else {}
    encoder = _resolve_onnx_encoder_source(config, head_meta)
    cache_encoder_id = str(head_meta.get("encoder_cache_id") or encoder)
    enc_dir = _encoder_cache_dir(cache_dir, cache_encoder_id)
    feature_mode, feature_layers = _bio_encoder_feature_settings(
        config, enc_dir, head_meta=head_meta
    )
    cache_ready = (
        head_npz.is_file()
        and head_json.is_file()
        and head_meta.get("format_version") == 1
        and _onnx_encoder_cache_valid(
            enc_dir,
            cache_encoder_id,
            feature_mode=feature_mode,
            feature_layers=feature_layers,
            source_encoder_id=encoder,
        )
    )
    if not cache_ready:
        missing = _missing_onnx_export_deps()
        if missing:
            raise RuntimeError(
                f"ONNX cache is not ready at {cache_dir} and export dependencies are missing "
                f"({', '.join(missing)}). Mount pre-exported ONNX artifacts in "
                "JEVLIKE_ONNX_CACHE_DIR, or install requirements-onnx.txt to export on first run."
            )
        summary = _run_onnx_export(path, cache_dir)
        encoder = summary.get("encoder_id") or encoder
        cache_encoder_id = str(summary.get("encoder_cache_id") or cache_encoder_id)
        enc_dir = Path(summary.get("encoder_dir") or _encoder_cache_dir(cache_dir, cache_encoder_id))
        head_npz = Path(summary.get("head_npz") or head_npz)
        head_json = Path(summary.get("head_json") or head_json)

    head_meta = _read_json_file(head_json)
    if head_meta.get("format_version") != 1:
        raise RuntimeError(f"invalid ONNX head metadata: {head_json}")
    cache_encoder_id = str(head_meta.get("encoder_cache_id") or cache_encoder_id)
    tokenizer_meta = _read_json_file(enc_dir / "tokenizer_meta.json")
    if tokenizer_meta.get("format_version") != 1:
        raise RuntimeError(f"invalid ONNX tokenizer metadata: {enc_dir / 'tokenizer_meta.json'}")
    artifacts = [enc_dir / "encoder.onnx", enc_dir / "tokenizer.json", head_npz]
    if tokenizer_meta.get("external_data") is not False:
        artifacts.append(enc_dir / "encoder.onnx.data")
    for artifact in artifacts:
        if not artifact.is_file():
            raise RuntimeError(f"missing ONNX cache artifact: {artifact}")

    config = dict(head_meta.get("config") or {})
    if not config.get("head_type") and head_meta.get("head_type"):
        config["head_type"] = head_meta.get("head_type")
    is_bio_crf = _is_bio_crf_config(config)
    if is_bio_crf:
        for key in (
            "head_arch",
            "head_type",
            "feature_mode",
            "feature_layers",
            "input_dim",
            "hidden_dim",
            "encoder_hidden_dim",
            "labels",
            "normalization",
            "window_fusion",
            "temperature",
            "mask_threshold",
            "threshold_semantics",
            "illegal_score",
            "o_index",
            "per_window_decode",
            "eps",
            "feature_layer_norm_eps",
            "head_layer_norm_eps",
        ):
            if config.get(key) is None and head_meta.get(key) is not None:
                config[key] = head_meta.get(key)
        if (
            config.get("hidden_dim") is None
            and config.get("encoder_hidden_dim") is None
            and head_meta.get("hidden_size") is not None
        ):
            config["hidden_dim"] = head_meta.get("hidden_size")
    for key in ("normalization", "window_fusion"):
        if config.get(key) is None and head_meta.get(key) is not None:
            config[key] = head_meta.get(key)
    is_bio = _is_bio_config(config)
    if config.get("hf_model") and config["hf_model"] != encoder:
        print(
            f"[WARN] overriding checkpoint encoder {config['hf_model']} -> {encoder}",
            file=sys.stderr,
            flush=True,
        )
    rank = (
        int(config.get("rank") or 0)
        if is_bio
        else int(head_meta.get("rank") or config.get("rank") or 32)
    )
    meta_hidden = tokenizer_meta.get("hidden_size")
    if meta_hidden is not None and (not isinstance(meta_hidden, int) or isinstance(meta_hidden, bool) or meta_hidden <= 0):
        raise ValueError(f"invalid ONNX encoder hidden_size metadata: {meta_hidden!r}")
    if (
        isinstance(meta_hidden, int)
        and head_meta.get("hidden_size") is not None
        and int(head_meta["hidden_size"]) != meta_hidden
    ):
        raise IncompatibleMaskRuntimeError(
            f"ONNX head hidden_size {head_meta['hidden_size']} does not match encoder hidden_size {meta_hidden}"
        )
    try:
        with np.load(head_npz, allow_pickle=False) as loaded:
            arrays = {name: loaded[name].astype("float32", copy=False) for name in loaded.files}
    except Exception as exc:
        raise RuntimeError(f"corrupt ONNX head cache {head_npz}: {exc}") from exc
    head = None
    temperature = None
    if is_bio_crf:
        from pii_mask_head import TypedBioCrfHead

        head = TypedBioCrfHead.from_state_dict(
            arrays,
            config,
            hidden_dim=meta_hidden if isinstance(meta_hidden, int) else None,
        )
        if not _onnx_encoder_cache_valid(
            enc_dir,
            cache_encoder_id,
            feature_mode=head.feature_mode,
            feature_layers=head.feature_layers,
            source_encoder_id=encoder,
        ):
            raise IncompatibleMaskRuntimeError(
                f"ONNX encoder cache does not match BIO-CRF head ({head.feature_mode}, layers={head.feature_layers})"
            )
        temperature = head.temperature
    elif is_bio:
        from pii_mask_head import TypedBioLinearHead

        head = TypedBioLinearHead.from_state_dict(
            arrays,
            config,
            hidden_dim=meta_hidden if isinstance(meta_hidden, int) else None,
        )
        if not _onnx_encoder_cache_valid(
            enc_dir,
            cache_encoder_id,
            feature_mode=head.feature_mode,
            feature_layers=head.feature_layers,
            source_encoder_id=encoder,
        ):
            raise IncompatibleMaskRuntimeError(
                f"ONNX encoder cache does not match BIO head ({head.feature_mode}, layers={head.feature_layers})"
            )
        temperature = head.temperature
    else:
        temperature = resolve_mask_temperature(config)
        head = _OnnxMaskHeadAdapter(
            arrays,
            rank,
            float(head_meta.get("eps", 1e-5)),
            hidden_size=meta_hidden if isinstance(meta_hidden, int) else None,
        )
    tokenizer = _FastTokenizerAdapter(
        enc_dir / "tokenizer.json",
        int(tokenizer_meta.get("pad_token_id") or 0),
        str(tokenizer_meta.get("padding_side") or "right"),
    )

    sess_opts = ort.SessionOptions()
    # Reuse activation buffers across layers and requests. Keep weights file-backed.
    sess_opts.enable_cpu_mem_arena = True
    sess_opts.enable_mem_pattern = True
    sess_opts.intra_op_num_threads = threads
    sess_opts.inter_op_num_threads = 1
    sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess_opts.add_session_config_entry("session.disable_prepacking", "1")
    session = ort.InferenceSession(
        str(enc_dir / "encoder.onnx"),
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )
    session_outputs = session.get_outputs() if hasattr(session, "get_outputs") else []
    session_hidden = None
    if session_outputs:
        out_shape = getattr(session_outputs[0], "shape", None)
        if (
            isinstance(out_shape, (list, tuple))
            and len(out_shape) >= 1
            and isinstance(out_shape[-1], int)
            and not isinstance(out_shape[-1], bool)
        ):
            session_hidden = int(out_shape[-1])
    if isinstance(meta_hidden, int) and session_hidden is not None and session_hidden != meta_hidden:
        raise IncompatibleMaskRuntimeError(
            f"ONNX encoder output width {session_hidden} disagrees with metadata hidden_size {meta_hidden}"
        )
    encoder_hidden = session_hidden if session_hidden is not None else meta_hidden
    if not isinstance(encoder_hidden, int) or encoder_hidden <= 0:
        raise ValueError("ONNX encoder hidden_size is missing or invalid")
    if is_bio:
        if head.hidden_dim != encoder_hidden:
            raise IncompatibleMaskRuntimeError(
                f"ONNX BIO head hidden_dim {head.hidden_dim} does not match encoder hidden_size {encoder_hidden}"
            )
        if head.feature_mode == "concat":
            output_names = _resolve_bio_onnx_output_names(
                session, head.feature_mode, head.feature_layers
            )
            encoder_adapter = _OnnxEncoderAdapter(
                session,
                output_names=output_names,
                feature_mode=head.feature_mode,
                feature_layers=head.feature_layers,
            )
        else:
            encoder_adapter = _OnnxEncoderAdapter(session)
    else:
        if head.hidden_size != encoder_hidden:
            raise IncompatibleMaskRuntimeError(
                f"ONNX head hidden_size {head.hidden_size} does not match encoder hidden_size {encoder_hidden}"
            )
        encoder_adapter = _OnnxEncoderAdapter(session)
    return {
        "encoder": encoder_adapter,
        "tokenizer": tokenizer,
        "head": head,
        "encoder_id": tokenizer_meta.get("source_encoder_id") or tokenizer_meta.get("encoder_id") or encoder,
        "device": "cpu",
        "threshold": float(config.get("mask_threshold", 0.5)),
        "temperature": temperature,
        "config": config,
        "rank": rank,
    }


def _load_torch_runtime(path: Path, device_name: str, threads: int) -> dict:
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    os.environ.setdefault("MKL_NUM_THREADS", str(threads))
    import torch
    from jevlike.model import AttentionHead

    from pii_mask_head import (
        BIO_CRF_HEAD_TYPE,
        apply_lora_state_to_encoder,
        bio_crf_state_from_checkpoint,
        head_state_from_checkpoint,
        is_bio_crf_head_type,
        typed_bio_state_from_checkpoint,
    )

    torch.set_num_threads(threads)
    try:
        torch.set_num_interop_threads(1)
    except RuntimeError:
        pass

    payload = torch.load(path, map_location="cpu", weights_only=True)
    if (
        not isinstance(payload, dict)
        or "config" not in payload
        or "state_dict" not in payload
    ):
        raise ValueError(f"{path} is not a valid pii_mask checkpoint")
    config = dict(payload.get("config") or {})
    if config.get("task") != "pii_mask":
        raise ValueError(f"{path} is not a pii_mask checkpoint")
    head_type = str(
        payload.get("head_type")
        or config.get("head_type")
        or payload.get("format")
        or ""
    )
    lora_state = payload.get("lora_state") if isinstance(payload.get("lora_state"), dict) else None
    is_bio_crf = is_bio_crf_head_type(head_type) or str(payload.get("format") or "") == BIO_CRF_HEAD_TYPE
    if is_bio_crf and not config.get("head_type"):
        config["head_type"] = head_type or BIO_CRF_HEAD_TYPE
    if head_type == "typed_bio_linear_viterbi" and not config.get("head_type"):
        config["head_type"] = head_type
    is_typed_bio = _is_typed_bio_config(config)
    head_state = None
    bio_head_state = None
    bio_crf_state = None
    if is_bio_crf:
        bio_crf_state = bio_crf_state_from_checkpoint(payload)
        temperature = config.get("temperature")
        rank = int(config.get("rank") or 0)
    elif is_typed_bio:
        bio_head_state = typed_bio_state_from_checkpoint(payload["state_dict"])
        temperature = 1.0
        rank = int(config.get("rank") or 0)
    else:
        temperature = resolve_mask_temperature(config)
        head_state = head_state_from_checkpoint(payload["state_dict"])
        rank = int(config.get("rank") or 32)

    env_encoder = os.environ.get("JEVLIKE_ENCODER") or os.environ.get("JEVLIKE_HF_MODEL")
    encoder = (
        env_encoder
        or (config.get("base_encoder") if lora_state and is_bio_crf else None)
        or config.get("hf_model")
        or DEFAULT_ENCODER
    )
    if config.get("hf_model") and config["hf_model"] != encoder:
        print(
            f"[WARN] overriding checkpoint encoder {config['hf_model']} -> {encoder}",
            file=sys.stderr,
            flush=True,
        )

    if device_name == "cuda" and not torch.cuda.is_available():
        print("[WARN] CUDA requested but unavailable; using cpu", file=sys.stderr)
        device_name = "cpu"
    device = torch.device(device_name)

    from transformers import AutoModel, AutoTokenizer

    print(ENCODER_DOWNLOAD_NOTE, file=sys.stderr, flush=True)
    tokenizer = AutoTokenizer.from_pretrained(encoder, use_fast=True)
    try:
        encoder_model = AutoModel.from_pretrained(
            encoder,
            add_pooling_layer=False,
            low_cpu_mem_usage=True,
        )
    except TypeError:
        try:
            encoder_model = AutoModel.from_pretrained(encoder, low_cpu_mem_usage=True)
        except TypeError:
            encoder_model = AutoModel.from_pretrained(encoder)
    if lora_state:
        apply_lora_state_to_encoder(encoder_model, lora_state, config)
    if hasattr(encoder_model, "requires_grad_"):
        encoder_model.requires_grad_(False)
    encoder_model.to(device).eval()

    hidden = int(encoder_model.config.hidden_size)
    if is_bio_crf:
        from pii_mask_head import TypedBioCrfHead

        bio_head = TypedBioCrfHead.from_state_dict(
            bio_crf_state, config, hidden_dim=hidden
        )
        if bio_head.hidden_dim != hidden:
            raise IncompatibleMaskRuntimeError(
                f"BIO-CRF head hidden_dim {bio_head.hidden_dim} does not match encoder hidden_size {hidden}"
            )
        temperature = bio_head.temperature
        head = bio_head
    elif is_typed_bio:
        from pii_mask_head import TypedBioLinearHead

        bio_head = TypedBioLinearHead.from_state_dict(
            bio_head_state, config, hidden_dim=hidden
        )
        if bio_head.hidden_dim != hidden:
            raise IncompatibleMaskRuntimeError(
                f"BIO head hidden_dim {bio_head.hidden_dim} does not match encoder hidden_size {hidden}"
            )
        temperature = bio_head.temperature
        head = bio_head
    else:
        head = AttentionHead(hidden, rank)
        head.load_state_dict(head_state, strict=True)
        if hasattr(head, "requires_grad_"):
            head.requires_grad_(False)
        head.to(device).eval()

    del payload, head_state
    gc.collect()
    _trim_malloc()
    return {
        "encoder": encoder_model,
        "tokenizer": tokenizer,
        "head": head,
        "encoder_id": encoder,
        "device": device,
        "threshold": float(config.get("mask_threshold", 0.5)),
        "temperature": temperature,
        "config": config,
        "rank": rank,
    }


def load_runtime() -> None:
    global _ENCODER, _TOKENIZER, _ENCODER_ID, _DEVICE
    global _MASK_HEAD, _MASK_THRESHOLD, _MASK_TEMPERATURE, _MASK_CFG, _MASK_PATH, _MASK_OPTION_CACHE, _BACKEND

    path = resolve_mask_checkpoint()
    backend = resolve_backend()
    device_name = env_str("JEVLIKE_DEVICE", DEVICE or "cpu")
    threads = resolve_threads()

    use_onnx = backend == "onnx" or (
        backend == "auto" and device_name == "cpu" and _onnx_deps_available()
    )
    runtime = None
    selected = "torch"
    onnx_error = None
    if use_onnx:
        if device_name != "cpu":
            raise ValueError("JEVLIKE_BACKEND=onnx requires JEVLIKE_DEVICE=cpu")
        try:
            runtime = _load_onnx_runtime(path, threads)
            selected = "onnx"
        except IncompatibleMaskRuntimeError:
            raise
        except Exception as exc:
            if backend == "onnx":
                raise
            onnx_error = exc
            print(f"[WARN] ONNX backend unavailable; falling back to PyTorch: {exc}", file=sys.stderr, flush=True)
    if runtime is None:
        if not _module_available("torch"):
            if onnx_error is not None:
                raise onnx_error
            raise RuntimeError(
                "PyTorch is not installed. Install CPU PyTorch separately "
                "(`pip install torch --index-url https://download.pytorch.org/whl/cpu`) for the "
                "PyTorch backend, or serve pre-exported ONNX artifacts with "
                "requirements-onnx-runtime.txt and JEVLIKE_BACKEND=onnx."
            )
        runtime = _load_torch_runtime(path, device_name, threads)

    _ENCODER = runtime["encoder"]
    _TOKENIZER = runtime["tokenizer"]
    _ENCODER_ID = runtime["encoder_id"]
    _DEVICE = runtime["device"]
    _MASK_HEAD = runtime["head"]
    _MASK_THRESHOLD = runtime["threshold"]
    _MASK_TEMPERATURE = runtime["temperature"]
    _MASK_CFG = runtime["config"]
    _MASK_PATH = path
    _MASK_OPTION_CACHE = None
    _BACKEND = selected
    gc.collect()
    _trim_malloc()
    print(
        f"[OK] pii mask worker loaded checkpoint={path} encoder={_ENCODER_ID} "
        f"device={_DEVICE} backend={_BACKEND} context_tokens={runtime['config'].get('context_tokens')} "
        f"threshold={_MASK_THRESHOLD} temperature={_MASK_TEMPERATURE} rank={runtime['rank']}",
        flush=True,
    )

_MASK_MESSAGE_CAP = 10
_MASK_WINDOW_BATCH = 16
_MAX_MASK_WINDOWS = 128
_MASK_CONTEXT_TOKENS_MIN = 8
_MASK_CONTEXT_TOKENS_MAX = 512
_PII_MASK_RUNTIME_ERROR = "PII mask runtime is not fully initialized"


def _mask_runtime_ready() -> bool:
    return (
        _MASK_HEAD is not None
        and _ENCODER is not None
        and _TOKENIZER is not None
        and _DEVICE is not None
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
    if isinstance(tokenizer, _FastTokenizerAdapter):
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


_BIO_NORMALIZATION_MODES = frozenset({"none", "nfkc_zw_ws", "nfkc_zw_ws_emoji"})
_BIO_WINDOW_FUSION_MODES = frozenset({"union", "center_logit"})


def _parse_mask_context_tokens(raw: str) -> int:
    value_text = str(raw).strip()
    try:
        value = int(value_text)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_CONTEXT_TOKENS 必須係 {_MASK_CONTEXT_TOKENS_MIN} 至 {_MASK_CONTEXT_TOKENS_MAX} 之間嘅整數（收到 {raw!r}）。\n"
            f"JEVLIKE_CONTEXT_TOKENS must be an integer between {_MASK_CONTEXT_TOKENS_MIN} and "
            f"{_MASK_CONTEXT_TOKENS_MAX} (got {raw!r})."
        ) from exc
    if not _MASK_CONTEXT_TOKENS_MIN <= value <= _MASK_CONTEXT_TOKENS_MAX:
        raise ValueError(
            f"JEVLIKE_CONTEXT_TOKENS 必須係 {_MASK_CONTEXT_TOKENS_MIN} 至 {_MASK_CONTEXT_TOKENS_MAX} 之間嘅整數（收到 {raw!r}）。\n"
            f"JEVLIKE_CONTEXT_TOKENS must be an integer between {_MASK_CONTEXT_TOKENS_MIN} and "
            f"{_MASK_CONTEXT_TOKENS_MAX} (got {raw!r})."
        )
    return value


def resolve_mask_context_tokens() -> int:
    raw = os.environ.get("JEVLIKE_CONTEXT_TOKENS")
    if raw is not None and str(raw).strip():
        return _parse_mask_context_tokens(raw)
    if _MASK_CFG and _MASK_CFG.get("context_tokens"):
        return max(_MASK_CONTEXT_TOKENS_MIN, int(_MASK_CFG["context_tokens"]))
    return 96


def resolve_bio_normalization(head=None) -> str:
    raw = os.environ.get("JEVLIKE_MASK_NORMALIZATION")
    if raw is not None and str(raw).strip():
        mode = str(raw).strip()
    else:
        mode = getattr(head, "normalization", "none") or "none"
    if mode not in _BIO_NORMALIZATION_MODES:
        raise ValueError(f"unknown normalization mode: {mode}")
    return mode


def resolve_bio_window_fusion(head=None) -> str:
    raw = os.environ.get("JEVLIKE_WINDOW_FUSION")
    if raw is not None and str(raw).strip():
        mode = str(raw).strip()
    else:
        mode = getattr(head, "window_fusion", "union") or "union"
    if mode not in _BIO_WINDOW_FUSION_MODES:
        raise ValueError(f"unknown window fusion mode: {mode}")
    return mode


def validate_mask_env_config() -> None:
    context_tokens = env_str("JEVLIKE_CONTEXT_TOKENS", "")
    if context_tokens:
        _parse_mask_context_tokens(context_tokens)
    normalization = env_str("JEVLIKE_MASK_NORMALIZATION", "")
    if normalization and normalization not in _BIO_NORMALIZATION_MODES:
        allowed = ", ".join(sorted(_BIO_NORMALIZATION_MODES))
        raise ValueError(
            f"JEVLIKE_MASK_NORMALIZATION 必須係 {allowed} 之一（收到 {normalization!r}）。\n"
            f"JEVLIKE_MASK_NORMALIZATION must be one of {allowed} (got {normalization!r})."
        )
    window_fusion = env_str("JEVLIKE_WINDOW_FUSION", "")
    if window_fusion and window_fusion not in _BIO_WINDOW_FUSION_MODES:
        allowed = ", ".join(sorted(_BIO_WINDOW_FUSION_MODES))
        raise ValueError(
            f"JEVLIKE_WINDOW_FUSION 必須係 {allowed} 之一（收到 {window_fusion!r}）。\n"
            f"JEVLIKE_WINDOW_FUSION must be one of {allowed} (got {window_fusion!r})."
        )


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

    from pii_mask_head import decode_bio_row_per_window

    normalization = resolve_bio_normalization(head)
    window_fusion = resolve_bio_window_fusion(head)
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
            _MASK_THRESHOLD,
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
) -> tuple[list[list[dict]], int]:
    """NumPy/ONNX typed-BIO inference path; intentionally does not import torch."""
    _require_mask_runtime()
    if not texts:
        return [], 0
    import numpy as np

    tokenizer = _TOKENIZER
    head = _MASK_HEAD
    limit = resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    padding_side = getattr(tokenizer, "padding_side", "right")
    normalization = resolve_bio_normalization(head)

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
        if n_windows > _MAX_MASK_WINDOWS:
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
    with _MASK_LOCK:
        for chunk_indices in _plan_mask_window_chunks(windows):
            chunk = [windows[win_idx] for win_idx in chunk_indices]
            width = max(item["width"] for item in chunk)
            batch_ids = np.full((len(chunk), width), pad_id, dtype=np.int64)
            batch_mask = np.zeros((len(chunk), width), dtype=np.int64)
            for row, item in enumerate(chunk):
                if padding_side == "left":
                    batch_ids[row, width - item["width"] :] = item["input_ids"]
                    batch_mask[row, width - item["width"] :] = item["attention_mask"]
                else:
                    batch_ids[row, : item["width"]] = item["input_ids"]
                    batch_mask[row, : item["width"]] = item["attention_mask"]
            raw_hidden = _ENCODER(batch_ids, batch_mask)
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


def _model_mask_spans_batch_bio_onnx(texts: list[str]) -> list[list[dict]]:
    results, window_count = _run_model_mask_spans_batch_bio_onnx(texts)
    _trim_malloc_after_batch(window_count)
    return results


def _run_model_mask_spans_batch_bio_torch(
    texts: list[str],
) -> tuple[list[list[dict]], int]:
    _require_mask_runtime()
    if not texts:
        return [], 0
    import numpy as np
    import torch

    tokenizer = _TOKENIZER
    head = _MASK_HEAD
    limit = resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    padding_side = getattr(tokenizer, "padding_side", "right")
    normalization = resolve_bio_normalization(head)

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
        if n_windows > _MAX_MASK_WINDOWS:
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
    with _MASK_LOCK:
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
                for row, item in enumerate(chunk):
                    if padding_side == "left":
                        batch_ids[row, width - item["width"] :] = item["input_ids"]
                        batch_mask[row, width - item["width"] :] = item["attention_mask"]
                    else:
                        batch_ids[row, : item["width"]] = item["input_ids"]
                        batch_mask[row, : item["width"]] = item["attention_mask"]
                if head.feature_mode == "concat":
                    output = _ENCODER(
                        input_ids=batch_ids.to(_DEVICE),
                        attention_mask=batch_mask.to(_DEVICE),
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
                    output = _ENCODER(
                        input_ids=batch_ids.to(_DEVICE),
                        attention_mask=batch_mask.to(_DEVICE),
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


def _model_mask_spans_batch_bio_torch(texts: list[str]) -> list[list[dict]]:
    results, window_count = _run_model_mask_spans_batch_bio_torch(texts)
    _trim_malloc_after_batch(window_count)
    return results


def _run_model_mask_spans_batch_onnx(
    texts: list[str],
) -> tuple[list[list[dict]], int]:
    """NumPy/ONNX inference path; intentionally does not import torch."""
    global _MASK_OPTION_CACHE
    _require_mask_runtime()
    if not texts:
        return [], 0
    import numpy as np

    from pii_mask_head import (
        MASK_OPTION,
        KEEP_OPTION,
        flags_from_window_offsets,
        spans_from_flags,
    )

    tokenizer = _TOKENIZER
    limit = resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    mask_option = (_MASK_CFG or {}).get("mask_option") or MASK_OPTION
    keep_option = (_MASK_CFG or {}).get("keep_option") or KEEP_OPTION
    padding_side = getattr(tokenizer, "padding_side", "right")

    prepared = []
    windows = []
    for text in texts:
        safe_text = _sanitize_surrogates("" if text is None else str(text))
        encoded_windows = tokenizer.encode_windows(safe_text, limit, stride)
        n_windows = len(encoded_windows)
        if n_windows > _MAX_MASK_WINDOWS:
            raise ValueError("message too long")
        window_offsets = [encoded.offsets for encoded in encoded_windows]
        flat_offsets = (span for window in window_offsets for span in window)
        if mask_coverage_truncated(safe_text, flat_offsets, tokenizer):
            raise MaskTruncated("mask truncated")

        first_window = len(windows)
        trimmed_window_offsets = []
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
            windows.append({"input_ids": row_ids, "attention_mask": row_mask, "width": width})
            trimmed_window_offsets.append(offsets)
        prepared.append(
            {
                "safe_text": safe_text,
                "window_offsets": trimmed_window_offsets,
                "first_window": first_window,
                "window_count": n_windows,
            }
        )

    option_key = (_ENCODER, tokenizer, _DEVICE, mask_option, keep_option)
    flat_probs: list[list[float]] = [[] for _ in windows]
    with _MASK_LOCK:
        if _MASK_OPTION_CACHE is None or _MASK_OPTION_CACHE[0] != option_key:
            option_ids, option_mask = tokenizer.encode_options([mask_option, keep_option], max_length=16)
            option_hidden = _ENCODER(option_ids, option_mask)
            weights = option_mask.astype(np.float32)[..., None]
            pooled = (option_hidden * weights).sum(axis=1) / np.maximum(weights.sum(axis=1), 1.0)
            _MASK_OPTION_CACHE = (option_key, pooled.astype(np.float32, copy=False))
        pooled = _MASK_OPTION_CACHE[1]
        pad_id = tokenizer.pad_token_id if getattr(tokenizer, "pad_token_id", None) is not None else 0
        for chunk_indices in _plan_mask_window_chunks(windows):
            chunk = [windows[win_idx] for win_idx in chunk_indices]
            width = max(item["width"] for item in chunk)
            batch_ids = np.full((len(chunk), width), pad_id, dtype=np.int64)
            batch_mask = np.zeros((len(chunk), width), dtype=np.int64)
            for row, item in enumerate(chunk):
                if padding_side == "left":
                    batch_ids[row, width - item["width"] :] = item["input_ids"]
                    batch_mask[row, width - item["width"] :] = item["attention_mask"]
                else:
                    batch_ids[row, : item["width"]] = item["input_ids"]
                    batch_mask[row, : item["width"]] = item["attention_mask"]
            context_hidden = _ENCODER(batch_ids, batch_mask)
            logits = _MASK_HEAD.mask_option_logits_np(context_hidden, pooled)
            del context_hidden
            if _MASK_TEMPERATURE != 1.0:
                logits = logits / _MASK_TEMPERATURE
            probabilities = _MASK_HEAD.sigmoid(logits)
            for row, win_idx in enumerate(chunk_indices):
                item = windows[win_idx]
                if padding_side == "left":
                    row_probs = probabilities[row, width - item["width"] :]
                else:
                    row_probs = probabilities[row, : item["width"]]
                flat_probs[win_idx] = row_probs.tolist()

    results = []
    for item in prepared:
        first = item["first_window"]
        stop = first + item["window_count"]
        window_probs = flat_probs[first:stop]
        flags = flags_from_window_offsets(
            item["safe_text"],
            item["window_offsets"],
            window_probs,
            _MASK_THRESHOLD,
        )
        results.append(_finalize_mask_spans(item["safe_text"], spans_from_flags(item["safe_text"], flags)))
    return results, len(windows)


def _model_mask_spans_batch_onnx(texts: list[str]) -> list[list[dict]]:
    results, window_count = _run_model_mask_spans_batch_onnx(texts)
    _trim_malloc_after_batch(window_count)
    return results


def model_mask_spans_batch(texts: list[str]) -> list[list[dict]]:
    """Character spans for a batch of messages from the fine-tuned mask head."""
    global _MASK_OPTION_CACHE
    _require_mask_runtime()
    if not texts:
        return []
    from pii_mask_head import TypedBioCrfHead, TypedBioLinearHead

    if isinstance(_MASK_HEAD, (TypedBioLinearHead, TypedBioCrfHead)):
        if isinstance(_ENCODER, _OnnxEncoderAdapter) and isinstance(_TOKENIZER, _FastTokenizerAdapter):
            return _model_mask_spans_batch_bio_onnx(texts)
        return _model_mask_spans_batch_bio_torch(texts)
    if (
        isinstance(_ENCODER, _OnnxEncoderAdapter)
        and isinstance(_MASK_HEAD, _OnnxMaskHeadAdapter)
        and isinstance(_TOKENIZER, _FastTokenizerAdapter)
    ):
        return _model_mask_spans_batch_onnx(texts)
    results, window_count = _run_model_mask_spans_batch_attention(texts)
    _trim_malloc_after_batch(window_count)
    return results


def _run_model_mask_spans_batch_attention(
    texts: list[str],
) -> tuple[list[list[dict]], int]:
    global _MASK_OPTION_CACHE
    _require_mask_runtime()
    import torch

    from pii_mask_head import (
        MASK_OPTION,
        KEEP_OPTION,
        flags_from_window_offsets,
        mask_option_logits,
        pool_token_hidden,
        spans_from_flags,
    )

    tokenizer = _TOKENIZER
    limit = resolve_mask_context_tokens()
    stride = max(1, limit // 2)
    mask_option = (_MASK_CFG or {}).get("mask_option") or MASK_OPTION
    keep_option = (_MASK_CFG or {}).get("keep_option") or KEEP_OPTION
    padding_side = getattr(tokenizer, "padding_side", "right")

    prepared = []
    windows = []
    for text in texts:
        safe_text = _sanitize_surrogates("" if text is None else str(text))
        # Long messages are split into overlapping windows of the trained context length,
        # so every character is scored instead of the tail being dropped.
        encoded = tokenizer(
            safe_text,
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
        if n_windows > _MAX_MASK_WINDOWS:
            raise ValueError("message too long")
        window_offsets = encoded["offset_mapping"].detach().cpu().tolist()
        flat_offsets = (span for window in window_offsets for span in window)
        if mask_coverage_truncated(safe_text, flat_offsets, tokenizer):
            raise MaskTruncated("mask truncated")

        input_ids = encoded["input_ids"].detach().cpu()
        attention_mask = encoded["attention_mask"].detach().cpu()
        first_window = len(windows)
        trimmed_window_offsets = []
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
            windows.append({"input_ids": row_ids, "attention_mask": row_mask, "width": width})
            trimmed_window_offsets.append(row_offsets)
        prepared.append(
            {
                "safe_text": safe_text,
                "window_offsets": trimmed_window_offsets,
                "first_window": first_window,
                "window_count": n_windows,
            }
        )

    option_key = (_ENCODER, tokenizer, _DEVICE, mask_option, keep_option)
    flat_probs: list[list[float]] = [[] for _ in windows]
    with _MASK_LOCK:
        with torch.inference_mode():
            if _MASK_OPTION_CACHE is None or _MASK_OPTION_CACHE[0] != option_key:
                options = tokenizer(
                    [mask_option, keep_option],
                    truncation=True,
                    max_length=16,
                    add_special_tokens=True,
                    return_tensors="pt",
                    padding=True,
                )
                options = {key: value.to(_DEVICE) for key, value in options.items()}
                option_hidden = _ENCODER(
                    input_ids=options["input_ids"],
                    attention_mask=options["attention_mask"],
                ).last_hidden_state
                pooled = pool_token_hidden(option_hidden, options["attention_mask"].bool())
                _MASK_OPTION_CACHE = (option_key, pooled)
            pooled = _MASK_OPTION_CACHE[1]
            pad_id = tokenizer.pad_token_id if getattr(tokenizer, "pad_token_id", None) is not None else 0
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
                for row, item in enumerate(chunk):
                    if padding_side == "left":
                        batch_ids[row, width - item["width"] :] = item["input_ids"]
                        batch_mask[row, width - item["width"] :] = item["attention_mask"]
                    else:
                        batch_ids[row, : item["width"]] = item["input_ids"]
                        batch_mask[row, : item["width"]] = item["attention_mask"]
                context_hidden = _ENCODER(
                    input_ids=batch_ids.to(_DEVICE),
                    attention_mask=batch_mask.to(_DEVICE),
                ).last_hidden_state
                logits = mask_option_logits(_MASK_HEAD, context_hidden, pooled)
                if _MASK_TEMPERATURE != 1.0:
                    logits = logits / _MASK_TEMPERATURE
                probabilities = torch.sigmoid(logits).detach().cpu()
                for row, win_idx in enumerate(chunk_indices):
                    item = windows[win_idx]
                    if padding_side == "left":
                        row_probs = probabilities[row, width - item["width"] :]
                    else:
                        row_probs = probabilities[row, : item["width"]]
                    flat_probs[win_idx] = row_probs.tolist()

    results = []
    for item in prepared:
        first = item["first_window"]
        stop = first + item["window_count"]
        window_probs = flat_probs[first:stop]
        flags = flags_from_window_offsets(
            item["safe_text"],
            item["window_offsets"],
            window_probs,
            _MASK_THRESHOLD,
        )
        results.append(_finalize_mask_spans(item["safe_text"], spans_from_flags(item["safe_text"], flags)))
    return results, len(windows)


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


def authorized(handler: BaseHTTPRequestHandler) -> bool:
    key = API_KEY.strip()
    if not key:
        return True
    header = handler.headers.get("Authorization") or ""
    if not isinstance(header, str):
        return False
    return hmac.compare_digest(
        header.encode("utf-8"),
        f"Bearer {key}".encode(),
    )


def _host_header_hostname(value: str) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return ""
        return raw[1:end]
    host, sep, port = raw.rpartition(":")
    if sep and port.isdigit():
        return host
    return raw


def _host_header_port(value: str) -> int | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return None
        rest = raw[end + 1 :]
        if rest.startswith(":") and rest[1:].isdigit():
            return int(rest[1:])
        return None
    _, sep, port = raw.rpartition(":")
    if sep and port.isdigit():
        return int(port)
    return None


def _host_header_allowed(handler: BaseHTTPRequestHandler) -> bool:
    if not is_loopback_host(HOST):
        return True
    value = handler.headers.get("Host") or ""
    hostname = _host_header_hostname(value).lower()
    return is_loopback_host(hostname) or hostname in HOST_HEADER_ALIASES


def _origin_header_allowed(handler: BaseHTTPRequestHandler) -> bool:
    origin = handler.headers.get("Origin")
    if origin is None or not str(origin).strip():
        return True
    raw = str(origin).strip()
    if raw.lower() == "null":
        return False
    try:
        parsed = urlsplit(raw)
        origin_port = parsed.port
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        return False
    if not is_loopback_host(parsed.hostname):
        return False
    host_header = str(handler.headers.get("Host") or "").strip().lower()
    if parsed.netloc.lower() == host_header:
        return True
    host_name = _host_header_hostname(host_header).lower()
    host_port = _host_header_port(host_header)
    if origin_port is None:
        origin_port = 443 if scheme == "https" else 80
    return parsed.hostname.lower() == host_name and (
        host_port is None or origin_port == host_port
    )


def _is_json_content_type(handler: BaseHTTPRequestHandler) -> bool:
    content_type = handler.headers.get("Content-Type") or ""
    if not isinstance(content_type, str):
        return False
    return content_type.split(";", 1)[0].strip().lower() == "application/json"


ThreadingHTTPServer.daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("[INFO] " + (fmt % args) + "\n")

    def _send(
        self,
        status: int,
        payload: dict | list,
        *,
        close: bool = False,
        headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        if close:
            self.close_connection = True
            self.send_header("connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _reject_forbidden_request(self) -> bool:
        if not _host_header_allowed(self):
            self._send(403, {"error": "forbidden host"}, close=True)
            return True
        if not _origin_header_allowed(self):
            self._send(403, {"error": "forbidden origin"}, close=True)
            return True
        return False

    def _health_payload(self) -> dict:
        ready = _mask_runtime_ready()
        payload = {
            "ok": ready,
            "model": "jevlike",
            "pii_mask": ready,
            "pii_mask_threshold": _MASK_THRESHOLD if ready else None,
            "mask_temperature": _MASK_TEMPERATURE if ready else None,
        }
        if API_KEY.strip() and authorized(self):
            payload.update(
                {
                    "encoder": _ENCODER_ID,
                    "device": None if _DEVICE is None else str(_DEVICE),
                    "context_tokens": None if _MASK_CFG is None else _MASK_CFG.get("context_tokens"),
                    "pii_mask_checkpoint": None if _MASK_PATH is None else str(_MASK_PATH),
                    "backend": _BACKEND,
                }
            )
        return payload

    def _content_length_values(self) -> list[str]:
        return [str(value) for value in (self.headers.get_all("content-length") or [])]

    def _parse_content_length(self) -> int | None:
        values = self._content_length_values()
        if not values:
            return 0
        if len(values) != 1:
            return None
        raw = values[0].strip()
        if "," in raw:
            return None
        try:
            length = int(raw)
        except ValueError:
            return None
        if length < 0:
            return None
        return length

    def _has_unconsumed_body_headers(self) -> bool:
        transfer_encoding = self.headers.get("transfer-encoding")
        return bool(transfer_encoding and transfer_encoding.strip()) or bool(
            self._content_length_values()
        )

    def do_GET(self) -> None:
        _ACTIVE_REQUESTS.begin()
        try:
            self._handle_get()
        finally:
            _ACTIVE_REQUESTS.end()

    def _handle_get(self) -> None:
        if self._reject_forbidden_request():
            return
        path = self.path.split("?", 1)[0]
        if path not in ("/health", "/healthz"):
            self._send(404, {"error": "not found"}, close=True)
            return
        if self._content_length_values() and self._parse_content_length() is None:
            self._send(400, {"error": "bad_content_length"}, close=True)
            return
        self._send(
            200,
            self._health_payload(),
            close=self._has_unconsumed_body_headers(),
        )

    def do_POST(self) -> None:
        _ACTIVE_REQUESTS.begin()
        try:
            self._handle_post()
        finally:
            _ACTIVE_REQUESTS.end()

    def _handle_post(self) -> None:
        if self._reject_forbidden_request():
            return
        if not authorized(self):
            self._send(401, {"error": "unauthorized"}, close=True)
            return
        path = self.path.split("?", 1)[0]
        if path != "/v1/mask":
            self._send(404, {"error": "not found"}, close=True)
            return
        transfer_encoding = self.headers.get("transfer-encoding")
        if transfer_encoding is not None:
            if "chunked" in transfer_encoding.lower():
                self._send(411, {"error": "length_required"}, close=True)
            else:
                self._send(400, {"error": "unsupported_transfer_encoding"}, close=True)
            return
        length = self._parse_content_length()
        if length is None:
            self._send(400, {"error": "bad_content_length"}, close=True)
            return
        if length > MAX_BODY:
            self._send(413, {"error": "payload_too_large"}, close=True)
            return
        if not _is_json_content_type(self):
            self._send(
                415,
                {"error": "unsupported media type"},
                close=self._has_unconsumed_body_headers(),
            )
            return
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            self._send(422, {"error": "invalid json"})
            return
        if not isinstance(payload, dict):
            self._send(422, {"error": "body must be an object"})
            return
        messages = payload.get("messages")
        if messages is None and isinstance(payload.get("text"), str):
            messages = [payload["text"]]
        if not isinstance(messages, list):
            self._send(422, {"error": "messages must be a list"})
            return
        if not _MASK_SEMAPHORE.acquire(blocking=False):
            self._send(
                503,
                {"error": "mask worker busy"},
                headers={"Retry-After": "2"},
                close=self._has_unconsumed_body_headers(),
            )
            return
        try:
            try:
                self._send(200, mask_payload(messages))
            except ValueError as exc:
                self._send(422, {"error": str(exc)})
            except RuntimeError as exc:
                self._send(503, {"error": str(exc)})
            except Exception:  # noqa: BLE001 - any other failure must still answer 500, never crash the worker
                traceback.print_exc()
                self._send(500, {"error": "mask failed"})
        finally:
            _MASK_SEMAPHORE.release()


def _normalize_bind_host(host: str) -> str:
    h = str(host or "").strip()
    if h.startswith("[") and h.endswith("]"):
        return h[1:-1]
    return h


def is_loopback_host(host: str) -> bool:
    h = _normalize_bind_host(host).lower()
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def validate_bind_auth(host: str, api_key: str | None = None) -> None:
    key = API_KEY if api_key is None else api_key
    if is_loopback_host(host):
        return
    if str(key or "").strip():
        return
    raise ValueError(
        f"jevlike refuses non-loopback bind {host!r} without JEVLIKE_API_KEY. "
        "Set JEVLIKE_API_KEY or bind a loopback host (127.0.0.1, localhost, or ::1)."
    )


def _install_shutdown_handlers(server):
    stopping = threading.Event()

    def request_shutdown(_signum, _frame) -> None:
        if stopping.is_set():
            return
        stopping.set()
        threading.Thread(
            target=server.shutdown,
            name="jevlike-shutdown",
            daemon=True,
        ).start()

    previous = {}
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            previous[sig] = signal.signal(sig, request_shutdown)
        except (ValueError, OSError):
            pass

    def restore() -> None:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass

    return restore


def main() -> None:
    global PORT, MAX_BODY, MAX_CONCURRENT_REQUESTS, _MASK_SEMAPHORE
    try:
        validate_bind_auth(HOST)
        port = resolve_port()
        max_body = resolve_max_body()
        max_concurrent = resolve_max_concurrent_requests()
        validate_mask_env_config()
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1) from exc
    unloaded = unloaded_env_file_keys()
    if unloaded:
        print(
            f"[WARN] .env is not read by this worker; export {', '.join(unloaded)} in this shell",
            file=sys.stderr,
            flush=True,
        )
    try:
        load_runtime()
    except FileNotFoundError as exc:
        print(
            "[ERROR] 搵唔到本機遮罩模型，所以助手唔會啟動，亦唔會將訊息原文送出去。\n"
            f"        請執行 scripts/download_pii_mask_ckpt.sh（或檢查 JEVLIKE_MASK_CKPT）：{exc}\n"
            "        Local PII mask model is missing; refusing to start so raw text is never sent upstream. "
            "Run scripts/download_pii_mask_ckpt.sh or verify JEVLIKE_MASK_CKPT (see models/README.md).",
            file=sys.stderr,
            flush=True,
        )
        raise
    except (
        ValueError,
        RuntimeError,
        ImportError,
        pickle.UnpicklingError,
        EOFError,
        zipfile.BadZipFile,
    ) as exc:
        print(
            "[ERROR] 本機遮罩模型或 Python 環境唔相容（或模型檔已損壞），所以助手唔會啟動，亦唔會將訊息原文送出去。\n"
            f"        請重新下載模型（macOS/Linux/Git Bash: JEVLIKE_CKPT_FORCE=1 scripts/download_pii_mask_ckpt.sh；"
            f"Windows PowerShell: $env:JEVLIKE_CKPT_FORCE=\"1\"; bash scripts/download_pii_mask_ckpt.sh）並檢查依賴版本：{exc}\n"
            "        Local PII mask model is corrupt/incompatible or Python runtime is incompatible; refusing to start. "
            "Re-download the checkpoint with JEVLIKE_CKPT_FORCE=1 scripts/download_pii_mask_ckpt.sh "
            "(Windows PowerShell: $env:JEVLIKE_CKPT_FORCE=\"1\"; bash scripts/download_pii_mask_ckpt.sh) and check "
            "torch/transformers or onnxruntime versions (see models/README.md).",
            file=sys.stderr,
            flush=True,
        )
        raise
    PORT = port
    MAX_BODY = max_body
    MAX_CONCURRENT_REQUESTS = max_concurrent
    _MASK_SEMAPHORE = threading.BoundedSemaphore(max_concurrent)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    restore_signals = _install_shutdown_handlers(server)
    print(
        f"[INFO] pii mask worker listening on http://{HOST}:{PORT}/v1/mask",
        flush=True,
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()
        if not _ACTIVE_REQUESTS.wait_idle(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS):
            print(
                "[WARN] shutdown drain timeout: in-flight requests did not finish within "
                f"{DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS:g}s",
                file=sys.stderr,
                flush=True,
            )
        restore_signals()


if __name__ == "__main__":
    main()
