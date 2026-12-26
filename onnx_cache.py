"""ONNX encoder cache identity and validation helpers."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

ONNX_CACHE_FORMAT_VERSION = 1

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
