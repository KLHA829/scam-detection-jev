"""Environment, bind/auth, checkpoint, and normalization configuration for the mask worker."""
from __future__ import annotations

import ipaddress
import math
import os
from pathlib import Path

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


def resolve_mask_checkpoint() -> Path:
    serve = _serve_module()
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
    if serve.DEFAULT_MASK_CKPT.is_file():
        return serve.DEFAULT_MASK_CKPT
    raise FileNotFoundError(
        f"搵唔到預設遮罩模型檔案：{serve.DEFAULT_MASK_CKPT}。請先執行 scripts/download_pii_mask_ckpt.sh，或設定 JEVLIKE_MASK_CKPT。\n"
        f"PII mask checkpoint not found: {serve.DEFAULT_MASK_CKPT}. "
        "Run scripts/download_pii_mask_ckpt.sh or set JEVLIKE_MASK_CKPT (see models/README.md)."
    )

_MASK_CONTEXT_TOKENS_MIN = 8
_MASK_CONTEXT_TOKENS_MAX = 512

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
    serve = _serve_module()
    raw = os.environ.get("JEVLIKE_CONTEXT_TOKENS")
    if raw is not None and str(raw).strip():
        return _parse_mask_context_tokens(raw)
    if serve._MASK_CFG and serve._MASK_CFG.get("context_tokens"):
        return max(_MASK_CONTEXT_TOKENS_MIN, int(serve._MASK_CFG["context_tokens"]))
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


_NAME_GUARD_MODES = frozenset({"auto", "true", "false"})
DEFAULT_NAME_GUARD_TIME_BUDGET_S = 12.0
DEFAULT_MASK_SOFT_BUDGET_S = 20.0


def resolve_name_guard_mode() -> str:
    raw = env_str("JEVLIKE_NAME_GUARD_ENABLED", "auto").lower()
    if raw in {"1", "yes", "on", "true"}:
        return "true"
    if raw in {"0", "no", "off", "false"}:
        return "false"
    if raw == "auto":
        return "auto"
    raise ValueError(
        f"JEVLIKE_NAME_GUARD_ENABLED 必須係 auto、true 或 false（收到 {raw!r}）。\n"
        f"JEVLIKE_NAME_GUARD_ENABLED must be auto, true, or false (got {raw!r})."
    )


def resolve_name_guard_onnx_path() -> tuple[Path, bool]:
    """Return (path, is_explicit) for the V12.2 bilingual name guard ONNX asset."""
    from name_guard_onnx import DEFAULT_NAME_GUARD_ONNX, NAME_GUARD_ASSET

    spec = env_str("JEVLIKE_NAME_GUARD_ONNX", "")
    if spec:
        path = Path(spec).expanduser()
        if not path.is_absolute():
            path = ROOT / path
        return path, True
    ckpt_spec = env_str("JEVLIKE_MASK_CKPT", "")
    if ckpt_spec:
        sibling = Path(ckpt_spec).expanduser().parent / NAME_GUARD_ASSET
        if sibling.is_file():
            return sibling, False
    return DEFAULT_NAME_GUARD_ONNX, False


def resolve_name_guard_threshold() -> float:
    from name_guard_onnx import DEFAULT_NAME_GUARD_THRESHOLD

    raw = env_str("JEVLIKE_NAME_GUARD_THRESHOLD", "")
    if not raw:
        return DEFAULT_NAME_GUARD_THRESHOLD
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_NAME_GUARD_THRESHOLD 必須係 0 至 1 之間嘅數值（收到 {raw!r}）。\n"
            f"JEVLIKE_NAME_GUARD_THRESHOLD must be a number strictly between 0 and 1 (got {raw!r})."
        ) from exc
    if not (0.0 < value < 1.0):
        raise ValueError(
            f"JEVLIKE_NAME_GUARD_THRESHOLD 必須係 0 至 1 之間嘅數值（收到 {raw!r}）。\n"
            f"JEVLIKE_NAME_GUARD_THRESHOLD must be a number strictly between 0 and 1 (got {raw!r})."
        )
    return value


def resolve_name_guard_time_budget_s() -> float | None:
    """Seconds reserved for the V12.2 name guard per /v1/mask request (0 disables the cap)."""
    raw = env_str("JEVLIKE_NAME_GUARD_TIME_BUDGET_S", "")
    if not raw:
        return DEFAULT_NAME_GUARD_TIME_BUDGET_S
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(
            f"JEVLIKE_NAME_GUARD_TIME_BUDGET_S 必須係非負數值（0 代表無上限，收到 {raw!r}）。\n"
            f"JEVLIKE_NAME_GUARD_TIME_BUDGET_S must be a non-negative number (0 disables the budget, got {raw!r})."
        ) from exc
    if not math.isfinite(value) or value < 0.0:
        raise ValueError(
            f"JEVLIKE_NAME_GUARD_TIME_BUDGET_S 必須係非負數值（0 代表無上限，收到 {raw!r}）。\n"
            f"JEVLIKE_NAME_GUARD_TIME_BUDGET_S must be a non-negative number (0 disables the budget, got {raw!r})."
        )
    return None if value == 0.0 else value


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
    resolve_name_guard_mode()
    resolve_name_guard_threshold()
    resolve_name_guard_time_budget_s()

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
    key = _serve_module().API_KEY if api_key is None else api_key
    if is_loopback_host(host):
        return
    if str(key or "").strip():
        return
    raise ValueError(
        f"jevlike refuses non-loopback bind {host!r} without JEVLIKE_API_KEY. "
        "Set JEVLIKE_API_KEY or bind a loopback host (127.0.0.1, localhost, or ::1)."
    )

def _serve_module():
    import jevlike_serve

    return jevlike_serve

