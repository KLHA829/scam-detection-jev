#!/usr/bin/env python3
"""Persistent HF-encoder PII mask worker (Pi / CPU friendly).

Loads the fine-tuned PII AttentionHead (~2 MB) and the frozen Hugging Face
encoder (`hfl/chinese-roberta-wwm-ext` by default) from the Hub on first run.
The encoder is NOT shipped in git.

POST /v1/mask   {"messages":["..."]} -> {messages:[{spans:[{start,end,label}]}]}
GET  /health

Spans come only from the PII AttentionHead. Without that checkpoint startup
refuses so unmasked text is never sent upstream. find_mask_spans remains the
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
import re
import subprocess
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_ENCODER = "hfl/chinese-roberta-wwm-ext"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766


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


ENCODER_DOWNLOAD_NOTE = (
    "[WARN] First run downloads the frozen HF encoder "
    f"{DEFAULT_ENCODER} (~400 MB) into the Hugging Face cache. "
    "On a Raspberry Pi this can take several minutes and needs disk + RAM."
)

DEVICE = os.environ.get("JEVLIKE_DEVICE", "cpu")
HOST = env_str("JEVLIKE_HOST", DEFAULT_HOST)
PORT = env_int("JEVLIKE_PORT", DEFAULT_PORT)
API_KEY = env_str("JEVLIKE_API_KEY", "")
MAX_BODY = env_int("JEVLIKE_MAX_BODY", 65536)

_ENCODER = None
_TOKENIZER = None
_ENCODER_ID = None
_DEVICE = None
_MASK_LOCK = threading.Lock()
_MASK_HEAD = None
_MASK_THRESHOLD = 0.5
_MASK_CFG: dict | None = None
_MASK_PATH: Path | None = None
_MASK_OPTION_CACHE = None
_BACKEND: str | None = None
DEFAULT_MASK_CKPT = ROOT / "models" / "jevlike_hf_pii_mask.pt"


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


def _onnx_deps_available() -> bool:
    return all(importlib.util.find_spec(name) is not None for name in ("onnxruntime", "tokenizers", "numpy"))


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


def _onnx_encoder_cache_valid(directory: Path, encoder_id: str) -> bool:
    from pii_mask_head import onnx_encoder_cache_valid

    return onnx_encoder_cache_valid(directory, encoder_id)


class _OnnxEncoderAdapter:
    def __init__(self, session):
        self.session = session

    def __call__(self, input_ids, attention_mask):
        import numpy as np

        ids = np.asarray(input_ids, dtype=np.int64)
        mask = np.asarray(attention_mask, dtype=np.int64)
        return self.session.run(
            ["last_hidden_state"],
            {"input_ids": ids, "attention_mask": mask},
        )[0]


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
        return centered / np.sqrt(variance + self.eps) * weight + bias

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
                f"JEVLIKE_MASK_CKPT not found: {path}. "
                "Run scripts/download_pii_mask_ckpt.sh (see models/README.md)."
            )
        return path
    if DEFAULT_MASK_CKPT.is_file():
        return DEFAULT_MASK_CKPT
    raise FileNotFoundError(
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


def _load_onnx_runtime(path: Path, threads: int) -> dict:
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    import numpy as np
    import onnxruntime as ort

    cache_dir = resolve_onnx_cache_dir()
    head_npz, head_json = _head_cache_paths(cache_dir, path)
    head_meta = _read_json_file(head_json)
    config = dict(head_meta.get("config") or {}) if head_meta else {}
    encoder = (
        os.environ.get("JEVLIKE_ENCODER")
        or os.environ.get("JEVLIKE_HF_MODEL")
        or config.get("hf_model")
        or DEFAULT_ENCODER
    )
    enc_dir = _encoder_cache_dir(cache_dir, encoder)
    cache_ready = (
        head_npz.is_file()
        and head_json.is_file()
        and head_meta.get("format_version") == 1
        and _onnx_encoder_cache_valid(enc_dir, encoder)
    )
    if not cache_ready:
        summary = _run_onnx_export(path, cache_dir)
        encoder = summary.get("encoder_id") or encoder
        enc_dir = Path(summary.get("encoder_dir") or _encoder_cache_dir(cache_dir, encoder))
        head_npz = Path(summary.get("head_npz") or head_npz)
        head_json = Path(summary.get("head_json") or head_json)

    head_meta = _read_json_file(head_json)
    if head_meta.get("format_version") != 1:
        raise RuntimeError(f"invalid ONNX head metadata: {head_json}")
    tokenizer_meta = _read_json_file(enc_dir / "tokenizer_meta.json")
    if tokenizer_meta.get("format_version") != 1:
        raise RuntimeError(f"invalid ONNX tokenizer metadata: {enc_dir / 'tokenizer_meta.json'}")
    for artifact in (enc_dir / "encoder.onnx", enc_dir / "encoder.onnx.data", enc_dir / "tokenizer.json", head_npz):
        if not artifact.is_file():
            raise RuntimeError(f"missing ONNX cache artifact: {artifact}")

    config = dict(head_meta.get("config") or {})
    if config.get("hf_model") and config["hf_model"] != encoder:
        print(
            f"[WARN] overriding checkpoint encoder {config['hf_model']} -> {encoder}",
            file=sys.stderr,
            flush=True,
        )
    rank = int(head_meta.get("rank") or config.get("rank") or 32)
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
            arrays = {name: loaded[name].astype("float32", copy=True) for name in loaded.files}
    except Exception as exc:
        raise RuntimeError(f"corrupt ONNX head cache {head_npz}: {exc}") from exc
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
    sess_opts.enable_cpu_mem_arena = False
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
    if head.hidden_size != encoder_hidden:
        raise IncompatibleMaskRuntimeError(
            f"ONNX head hidden_size {head.hidden_size} does not match encoder hidden_size {encoder_hidden}"
        )
    return {
        "encoder": _OnnxEncoderAdapter(session),
        "tokenizer": tokenizer,
        "head": head,
        "encoder_id": tokenizer_meta.get("encoder_id") or encoder,
        "device": "cpu",
        "threshold": float(config.get("mask_threshold", 0.5)),
        "config": config,
        "rank": rank,
    }


def _load_torch_runtime(path: Path, device_name: str, threads: int) -> dict:
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    os.environ.setdefault("MKL_NUM_THREADS", str(threads))
    import torch
    from jevlike.model import AttentionHead

    from pii_mask_head import head_state_from_checkpoint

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
    head_state = head_state_from_checkpoint(payload["state_dict"])

    encoder = (
        os.environ.get("JEVLIKE_ENCODER")
        or os.environ.get("JEVLIKE_HF_MODEL")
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
    if hasattr(encoder_model, "requires_grad_"):
        encoder_model.requires_grad_(False)
    encoder_model.to(device).eval()

    hidden = int(encoder_model.config.hidden_size)
    rank = int(config.get("rank") or 32)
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
        "config": config,
        "rank": rank,
    }


def load_runtime() -> None:
    global _ENCODER, _TOKENIZER, _ENCODER_ID, _DEVICE
    global _MASK_HEAD, _MASK_THRESHOLD, _MASK_CFG, _MASK_PATH, _MASK_OPTION_CACHE, _BACKEND

    path = resolve_mask_checkpoint()
    backend = resolve_backend()
    device_name = env_str("JEVLIKE_DEVICE", DEVICE or "cpu")
    threads = resolve_threads()

    use_onnx = backend == "onnx" or (
        backend == "auto" and device_name == "cpu" and _onnx_deps_available()
    )
    runtime = None
    selected = "torch"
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
            print(f"[WARN] ONNX backend unavailable; falling back to PyTorch: {exc}", file=sys.stderr, flush=True)
    if runtime is None:
        runtime = _load_torch_runtime(path, device_name, threads)

    _ENCODER = runtime["encoder"]
    _TOKENIZER = runtime["tokenizer"]
    _ENCODER_ID = runtime["encoder_id"]
    _DEVICE = runtime["device"]
    _MASK_HEAD = runtime["head"]
    _MASK_THRESHOLD = runtime["threshold"]
    _MASK_CFG = runtime["config"]
    _MASK_PATH = path
    _MASK_OPTION_CACHE = None
    _BACKEND = selected
    gc.collect()
    _trim_malloc()
    print(
        f"[OK] pii mask worker loaded checkpoint={path} encoder={_ENCODER_ID} "
        f"device={_DEVICE} backend={_BACKEND} context_tokens={runtime['config'].get('context_tokens')} "
        f"threshold={_MASK_THRESHOLD} rank={runtime['rank']}",
        flush=True,
    )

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
            r"(?:\s*(?:id|號碼|号码|戶口|户口|帳號|账号))?\s*[:：#]?\s*(?!https?://)([A-Z0-9._+-]{4,32}|[0-9]{4}\s+[0-9]{4})",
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
_URL_RE = re.compile(r"https?://[^\s<>\"'）)】]+", re.I)
_WWW_RE = re.compile(_W_BEFORE + r"www\.[^\s<>\"'）)】]+", re.I)
_SHORT_RE = re.compile(
    _W_BEFORE + r"((?:wa\.me|t\.me|bit\.ly|tinyurl\.com)/)([A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+)",
    re.I,
)
_MASK_MESSAGE_CAP = 10
_MASK_WINDOW_BATCH = 16
_MAX_MASK_WINDOWS = 128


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


def _url_authority_bounds(raw: str) -> tuple[int, int, int, int] | None:
    scheme_at = raw.find("://")
    user_at = scheme_at + 3 if scheme_at >= 0 else 0
    path_at = len(raw)
    for delim in ("/", "?", "#"):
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

    spans = []
    for pattern in (_URL_RE, _WWW_RE):
        for match in pattern.finditer(text):
            raw = match.group(0)
            parsed = urlparse(raw if "://" in raw else f"https://{raw}")
            bounds = _url_authority_bounds(raw) if parsed.hostname else None
            if bounds is None:
                spans.append({"start": match.start(), "end": match.end(), "label": "url"})
                continue
            user_at, at, _host_start, path_at = bounds
            if at > user_at:
                spans.append(
                    {
                        "start": match.start() + user_at,
                        "end": match.start() + at,
                        "label": "url",
                    }
                )
            if path_at < len(raw):
                spans.append(
                    {
                        "start": match.start() + path_at,
                        "end": match.end(),
                        "label": "url",
                        "replacement": " XXX",
                    }
                )
    for match in _SHORT_RE.finditer(text):
        prefix, secret = match.group(1), match.group(2)
        if secret:
            start = match.start() + len(prefix)
            spans.append({"start": start, "end": start + len(secret), "label": "url"})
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


def _sanitize_surrogates(text: str) -> str:
    if not text:
        return ""
    # Replace lone UTF-16 surrogates 1:1 with U+FFFD so code-unit length stays identical.
    return "".join("\ufffd" if 0xD800 <= ord(ch) <= 0xDFFF else ch for ch in text)


def _utf16_units(text: str) -> int:
    return len(_sanitize_surrogates(text).encode("utf-16-le")) // 2


def _to_utf16_spans(text: str, spans: list[dict]) -> list[dict]:
    """Python indexes are code points. The bot slices UTF-16 code units."""
    if not spans:
        return []
    safe_text = _sanitize_surrogates(text)
    prefixes = [0]
    total = 0
    for ch in safe_text:
        total += _utf16_units(ch)
        prefixes.append(total)
    converted = []
    limit = len(prefixes) - 1
    for span in spans:
        start = span.get("start")
        end = span.get("end")
        if not isinstance(start, int) or not isinstance(end, int):
            continue
        if start < 0 or end > limit or end <= start:
            continue
        item = dict(span)
        item["start"] = prefixes[start]
        item["end"] = prefixes[end]
        converted.append(item)
    return converted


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


def _model_mask_spans_batch_onnx(texts: list[str]) -> list[list[dict]]:
    """NumPy/ONNX inference path; intentionally does not import torch."""
    global _MASK_OPTION_CACHE
    if _MASK_HEAD is None or _ENCODER is None or _TOKENIZER is None or _DEVICE is None:
        return [[] for _ in texts]
    if not texts:
        return []
    import numpy as np

    from pii_mask_head import (
        MASK_OPTION,
        KEEP_OPTION,
        flags_from_window_offsets,
        spans_from_flags,
    )

    tokenizer = _TOKENIZER
    limit = 96
    if _MASK_CFG and _MASK_CFG.get("context_tokens"):
        limit = max(8, int(_MASK_CFG["context_tokens"]))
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
        window_offsets = [list(encoded.offsets) for encoded in encoded_windows]
        flat_offsets = [span for window in window_offsets for span in window]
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
            if padding_side == "left":
                row_ids = row_ids[-width:].copy()
                row_mask = row_mask[-width:].copy()
                row_offsets = offsets[-width:]
            else:
                row_ids = row_ids[:width].copy()
                row_mask = row_mask[:width].copy()
                row_offsets = offsets[:width]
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
        results.append(_to_utf16_spans(item["safe_text"], spans_from_flags(item["safe_text"], flags)))
    return results


def model_mask_spans_batch(texts: list[str]) -> list[list[dict]]:
    """Character spans for a batch of messages from the fine-tuned mask head."""
    global _MASK_OPTION_CACHE
    if _MASK_HEAD is None or _ENCODER is None or _TOKENIZER is None or _DEVICE is None:
        return [[] for _ in texts]
    if not texts:
        return []
    if (
        isinstance(_ENCODER, _OnnxEncoderAdapter)
        and isinstance(_MASK_HEAD, _OnnxMaskHeadAdapter)
        and isinstance(_TOKENIZER, _FastTokenizerAdapter)
    ):
        return _model_mask_spans_batch_onnx(texts)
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
    limit = 96
    if _MASK_CFG and _MASK_CFG.get("context_tokens"):
        limit = max(8, int(_MASK_CFG["context_tokens"]))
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
        flat_offsets = [span for window in window_offsets for span in window]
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
        results.append(_to_utf16_spans(item["safe_text"], spans_from_flags(item["safe_text"], flags)))
    return results


def model_mask_spans(text: str) -> list[dict]:
    """Character spans from the fine-tuned mask head. Empty when it is not loaded."""
    return model_mask_spans_batch([text])[0]


def mask_payload(messages: list) -> dict:
    if len(messages) > _MASK_MESSAGE_CAP:
        raise ValueError("at most 10 messages")
    if _MASK_HEAD is None:
        raise RuntimeError("pii mask head is not loaded")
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
        f"Bearer {key}".encode("utf-8"),
    )


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("[INFO] " + (fmt % args) + "\n")

    def _send(self, status: int, payload: dict | list) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path not in ("/health", "/healthz"):
            self._send(404, {"error": "not found"})
            return
        ready = _ENCODER is not None and _MASK_HEAD is not None
        self._send(
            200,
            {
                "ok": ready,
                "model": "jevlike",
                "encoder": _ENCODER_ID,
                "device": None if _DEVICE is None else str(_DEVICE),
                "context_tokens": None if _MASK_CFG is None else _MASK_CFG.get("context_tokens"),
                "pii_mask": _MASK_HEAD is not None,
                "pii_mask_checkpoint": None if _MASK_PATH is None else str(_MASK_PATH),
                "pii_mask_threshold": _MASK_THRESHOLD if _MASK_HEAD is not None else None,
                "backend": _BACKEND,
            },
        )

    def do_POST(self) -> None:  # noqa: N802
        if not authorized(self):
            self._send(401, {"error": "unauthorized"})
            return
        path = self.path.split("?", 1)[0]
        if path != "/v1/mask":
            self._send(404, {"error": "not found"})
            return
        if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
            self._send(411, {"error": "length_required"})
            return
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            self._send(400, {"error": "bad_content_length"})
            return
        if length < 0:
            self._send(400, {"error": "bad_content_length"})
            return
        if length > MAX_BODY:
            self._send(413, {"error": "payload_too_large"})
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
        try:
            self._send(200, mask_payload(messages))
        except ValueError as exc:
            self._send(422, {"error": str(exc)})
        except RuntimeError:
            self._send(503, {"error": "pii mask head is not loaded"})
        except Exception:
            traceback.print_exc()
            self._send(500, {"error": "mask failed"})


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


def main() -> None:
    try:
        validate_bind_auth(HOST)
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1) from exc
    load_runtime()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(
        f"[INFO] pii mask worker listening on http://{HOST}:{PORT}/v1/mask",
        flush=True,
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
