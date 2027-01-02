#!/usr/bin/env python3
"""Persistent HF-encoder PII mask worker (Pi / CPU friendly).

Loads a typed BIO or BioCRF PII mask head and the frozen Hugging Face
encoder (`hfl/chinese-roberta-wwm-ext` by default) from the Hub on first run.
The encoder is NOT shipped in git.

POST /v1/mask   {"messages":["..."]} -> {messages:[{spans:[{start,end,label}]}]}
GET  /health

Spans from the required BIO/BioCRF PII head are extended for explicit personal
fields after successful inference. find_mask_spans remains the
training label helper; it is not applied to this response. The caller replaces
the spans; this response never echoes the source text.
"""
from __future__ import annotations

import hmac  # noqa: F401 - re-exported for tests
import os
import pickle
import signal  # noqa: F401 - re-exported for tests
import sys
import threading
import zipfile
from http.server import ThreadingHTTPServer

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

from mask_config import (  # noqa: F401 - re-exported facade
    DEFAULT_ENCODER,
    DEFAULT_HOST,
    DEFAULT_MAX_BODY,
    DEFAULT_MAX_CONCURRENT_REQUESTS,
    DEFAULT_PORT,
    DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
    ENCODER_DOWNLOAD_NOTE,
    HOST_HEADER_ALIASES,
    ROOT,
    _BIO_NORMALIZATION_MODES,
    _BIO_WINDOW_FUSION_MODES,
    _MASK_CONTEXT_TOKENS_MAX,
    _MASK_CONTEXT_TOKENS_MIN,
    _initial_env_int,
    _initial_max_concurrent_requests,
    _normalize_bind_host,
    _parse_mask_context_tokens,
    env_int,
    env_str,
    is_loopback_host,
    resolve_backend,
    resolve_bio_normalization,
    resolve_bio_window_fusion,
    resolve_mask_checkpoint,
    resolve_mask_context_tokens,
    resolve_max_body,
    resolve_max_concurrent_requests,
    resolve_name_guard_mode,
    resolve_name_guard_onnx_path,
    resolve_name_guard_threshold,
    resolve_name_guard_time_budget_s,
    resolve_onnx_cache_dir,
    resolve_port,
    resolve_threads,
    unloaded_env_file_keys,
    validate_bind_auth,
    validate_mask_env_config,
)
from mask_runtime import (  # noqa: F401 - re-exported facade
    IncompatibleMaskRuntimeError,
    _FastTokenizerAdapter,
    _MALLOC_TRIM_WINDOW_THRESHOLD,
    _OnnxEncoderAdapter,
    _bio_encoder_feature_settings,
    _encoder_cache_dir,
    _has_lora_onnx_metadata,
    _head_cache_paths,
    _is_bio_config,
    _is_bio_crf_config,
    _is_typed_bio_config,
    _load_onnx_runtime,
    _load_torch_runtime,
    _missing_onnx_export_deps,
    _module_available,
    _onnx_deps_available,
    _onnx_encoder_cache_valid,
    _read_json_file,
    _resolve_bio_onnx_output_names,
    _resolve_onnx_encoder_source,
    _run_onnx_export,
    _trim_malloc,
    _trim_malloc_after_batch,
    load_runtime,
)
from mask_infer import (  # noqa: F401 - re-exported facade
    MaskTruncated,
    _MASK_MESSAGE_CAP,
    _MASK_WINDOW_BATCH,
    _MAX_MASK_WINDOWS,
    _PII_MASK_RUNTIME_ERROR,
    _bio_normalize_text,
    _decode_bio_prepared,
    _gap_has_tokens,
    _mask_runtime_ready,
    _model_mask_spans_batch_bio_onnx,
    _model_mask_spans_batch_bio_torch,
    _plan_mask_window_chunks,
    _require_mask_runtime,
    _run_model_mask_spans_batch_bio_onnx,
    _run_model_mask_spans_batch_bio_torch,
    mask_coverage_truncated,
    mask_payload,
    model_mask_spans,
    model_mask_spans_batch,
)
from mask_http import (  # noqa: F401 - re-exported facade
    ActiveRequestTracker,
    Handler,
    _ACTIVE_REQUESTS,
    _host_header_allowed,
    _host_header_hostname,
    _host_header_port,
    _install_shutdown_handlers,
    _is_json_content_type,
    _origin_header_allowed,
    authorized,
)

DEVICE = os.environ.get("JEVLIKE_DEVICE", "cpu")
HOST = env_str("JEVLIKE_HOST", DEFAULT_HOST)
PORT = _initial_env_int("JEVLIKE_PORT", DEFAULT_PORT)
API_KEY = env_str("JEVLIKE_API_KEY", "")
MAX_BODY = _initial_env_int("JEVLIKE_MAX_BODY", DEFAULT_MAX_BODY)
MAX_CONCURRENT_REQUESTS = _initial_max_concurrent_requests()
_MASK_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)

_ENCODER = None
_TOKENIZER = None
_ENCODER_ID = None
_DEVICE = None
_MASK_LOCK = threading.Lock()
_MASK_HEAD = None
_NAME_GUARD = None
_MASK_THRESHOLD = 0.5
_MASK_TEMPERATURE = 1.0
_MASK_CFG: dict | None = None
_MASK_PATH = None
_BACKEND: str | None = None
DEFAULT_MASK_CKPT = ROOT / "models" / "jevlike_hf_pii_mask.pt"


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
