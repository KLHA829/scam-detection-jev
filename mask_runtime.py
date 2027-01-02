"""Runtime loading, ONNX/Torch adapters, cache paths, and allocation trimming."""
from __future__ import annotations

import ctypes
import gc
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

from mask_config import DEFAULT_ENCODER, ENCODER_DOWNLOAD_NOTE, ROOT
from onnx_cache import encoder_cache_key, onnx_encoder_cache_valid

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
        _serve_module()._trim_malloc()


def _module_available(name: str) -> bool:
    if name in sys.modules:
        return sys.modules[name] is not None
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _onnx_deps_available() -> bool:
    serve = _serve_module()
    return all(serve._module_available(name) for name in ("onnxruntime", "tokenizers", "numpy"))


def _missing_onnx_export_deps() -> list[str]:
    serve = _serve_module()
    return [name for name in ("torch", "transformers", "onnx") if not serve._module_available(name)]


def _encoder_cache_dir(cache_dir: Path, encoder_id: str) -> Path:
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

    def has_tokens(self, text: str) -> bool:
        with self._lock:
            self.tokenizer.no_truncation()
            self.tokenizer.no_padding()
            encoded = self.tokenizer.encode(text, add_special_tokens=False)
        return len(encoded.ids) > 0

    def encode_ids(self, text: str) -> list[int]:
        with self._lock:
            self.tokenizer.no_truncation()
            self.tokenizer.no_padding()
            encoded = self.tokenizer.encode(text, add_special_tokens=False)
        return list(encoded.ids)

    def token_to_id(self, token: str) -> int | None:
        return self.tokenizer.token_to_id(token)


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
    serve = _serve_module()
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    import numpy as np
    import onnxruntime as ort

    cache_dir = serve.resolve_onnx_cache_dir()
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
        and serve._onnx_encoder_cache_valid(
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
        summary = serve._run_onnx_export(path, cache_dir)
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
    if not _is_bio_config(config):
        raise IncompatibleMaskRuntimeError(
            "Unsupported legacy non-BIO PII mask head; use jevlike-pii-mask-v5-conv-crf or jevlike-pii-mask-v4-bio"
        )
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
    if config.get("hf_model") and config["hf_model"] != encoder:
        print(
            f"[WARN] overriding checkpoint encoder {config['hf_model']} -> {encoder}",
            file=sys.stderr,
            flush=True,
        )
    rank = int(config.get("rank") or 0)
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
    if is_bio_crf:
        from pii_mask_head import TypedBioCrfHead

        head = TypedBioCrfHead.from_state_dict(
            arrays,
            config,
            hidden_dim=meta_hidden if isinstance(meta_hidden, int) else None,
        )
        if not serve._onnx_encoder_cache_valid(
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
    else:
        from pii_mask_head import TypedBioLinearHead

        head = TypedBioLinearHead.from_state_dict(
            arrays,
            config,
            hidden_dim=meta_hidden if isinstance(meta_hidden, int) else None,
        )
        if not serve._onnx_encoder_cache_valid(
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
    tokenizer = serve._FastTokenizerAdapter(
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

    from pii_mask_head import (
        BIO_CRF_HEAD_TYPE,
        apply_lora_state_to_encoder,
        bio_crf_state_from_checkpoint,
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
    if not _is_bio_config(config):
        raise ValueError(
            "Unsupported legacy non-BIO PII mask head; use jevlike-pii-mask-v5-conv-crf or jevlike-pii-mask-v4-bio"
        )
    bio_head_state = None
    bio_crf_state = None
    rank = int(config.get("rank") or 0)
    if is_bio_crf:
        bio_crf_state = bio_crf_state_from_checkpoint(payload)
    else:
        bio_head_state = typed_bio_state_from_checkpoint(payload["state_dict"])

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

    from transformers import AutoTokenizer

    from encoder_loader import load_encoder_model

    print(ENCODER_DOWNLOAD_NOTE, file=sys.stderr, flush=True)
    tokenizer = AutoTokenizer.from_pretrained(encoder, use_fast=True)
    encoder_model = load_encoder_model(encoder)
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
    else:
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

    del payload
    gc.collect()
    _serve_module()._trim_malloc()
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
    serve = _serve_module()
    path = serve.resolve_mask_checkpoint()
    backend = serve.resolve_backend()
    device_name = serve.env_str("JEVLIKE_DEVICE", serve.DEVICE or "cpu")
    threads = serve.resolve_threads()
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
            runtime = serve._load_onnx_runtime(path, threads)
            selected = "onnx"
        except IncompatibleMaskRuntimeError:
            raise
        except Exception as exc:
            if backend == "onnx":
                raise
            onnx_error = exc
            print(f"[WARN] ONNX backend unavailable; falling back to PyTorch: {exc}", file=sys.stderr, flush=True)
    if runtime is None:
        if not serve._module_available("torch"):
            if onnx_error is not None:
                raise onnx_error
            raise RuntimeError(
                "PyTorch is not installed. Install CPU PyTorch separately "
                "(`pip install torch --index-url https://download.pytorch.org/whl/cpu`) for the "
                "PyTorch backend, or serve pre-exported ONNX artifacts with "
                "requirements-onnx-runtime.txt and JEVLIKE_BACKEND=onnx."
            )
        runtime = serve._load_torch_runtime(path, device_name, threads)
    serve._ENCODER = runtime["encoder"]
    serve._TOKENIZER = runtime["tokenizer"]
    serve._ENCODER_ID = runtime["encoder_id"]
    serve._DEVICE = runtime["device"]
    serve._MASK_HEAD = runtime["head"]
    serve._MASK_THRESHOLD = runtime["threshold"]
    serve._MASK_TEMPERATURE = runtime["temperature"]
    serve._MASK_CFG = runtime["config"]
    serve._MASK_PATH = path
    serve._BACKEND = selected
    serve._NAME_GUARD = _load_optional_name_guard(serve, threads)
    gc.collect()
    serve._trim_malloc()
    print(
        f"[OK] pii mask worker loaded checkpoint={path} encoder={serve._ENCODER_ID} "
        f"device={serve._DEVICE} backend={serve._BACKEND} context_tokens={runtime['config'].get('context_tokens')} "
        f"threshold={serve._MASK_THRESHOLD} temperature={serve._MASK_TEMPERATURE} rank={runtime['rank']} "
        f"name_guard={serve._NAME_GUARD is not None}",
        flush=True,
    )


def _load_optional_name_guard(serve, threads: int):
    mode = serve.resolve_name_guard_mode()
    if mode == "false":
        return None

    from name_guard_onnx import DEFAULT_NAME_GUARD_ONNX, _NAME_GUARD_LAYERS, load_name_guard_onnx

    onnx_path, is_explicit = serve.resolve_name_guard_onnx_path()
    threshold = serve.resolve_name_guard_threshold()
    required = mode == "true" or is_explicit

    encoder = getattr(serve, "_ENCODER", None)
    if encoder is not None and hasattr(encoder, "session") and hasattr(encoder, "feature_mode"):
        feat_mode = getattr(encoder, "feature_mode", None)
        feat_layers = int(getattr(encoder, "feature_layers", 0) or 0)
        if feat_mode != "concat" or feat_layers != _NAME_GUARD_LAYERS:
            msg = (
                "V12.2 name guard requires a 4-layer concat ONNX encoder "
                f"(got feature_mode={feat_mode!r}, feature_layers={feat_layers!r})"
            )
            if required:
                raise RuntimeError(msg)
            print(f"[WARN] {msg}; skipping V12.2 name guard ONNX head", file=sys.stderr, flush=True)
            return None

    if not onnx_path.is_file():
        if required:
            raise FileNotFoundError(
                f"搵唔到 V12.2 姓名保護 ONNX 模型：{onnx_path}。請執行 scripts/download_pii_mask_ckpt.sh。\n"
                f"V12.2 name guard ONNX not found: {onnx_path}. Run scripts/download_pii_mask_ckpt.sh."
            )
        print(
            f"[INFO] V12.2 name guard ONNX not found at {onnx_path}; continuing with v5 mask head only "
            "(run scripts/download_pii_mask_ckpt.sh to enable)",
            file=sys.stderr,
            flush=True,
        )
        return None

    if not serve._module_available("onnxruntime"):
        if required:
            raise ImportError(
                "V12.2 name guard requires onnxruntime (`pip install onnxruntime`)."
            )
        print(
            "[WARN] onnxruntime not installed; skipping V12.2 name guard ONNX head",
            file=sys.stderr,
            flush=True,
        )
        return None

    verify_hash = (not is_explicit) or onnx_path.resolve() == DEFAULT_NAME_GUARD_ONNX.resolve()
    return load_name_guard_onnx(
        onnx_path,
        threads=threads,
        threshold=threshold,
        verify_sha256=verify_hash,
    )

def _serve_module():
    import jevlike_serve

    return jevlike_serve

