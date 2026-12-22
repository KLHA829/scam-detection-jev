#!/usr/bin/env python3
"""Export the frozen PII encoder and AttentionHead into the ONNX cache."""
from __future__ import annotations

import argparse
import gc
import hashlib
import json
import math
import os
import shutil
import sys
import tempfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_ENCODER = "hfl/chinese-roberta-wwm-ext"
FORMAT_VERSION = 1
HEAD_ARRAYS = {
    "context_norm.weight": "context_norm_weight",
    "context_norm.bias": "context_norm_bias",
    "option_norm.weight": "option_norm_weight",
    "option_norm.bias": "option_norm_bias",
    "query.weight": "query_weight",
    "key.weight": "key_weight",
}


def env_str(name: str, default: str) -> str:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return str(raw).strip()


def default_cache_dir() -> Path:
    configured = env_str("JEVLIKE_ONNX_CACHE_DIR", "")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".cache" / "scam-detection-jev" / "onnx"


def resolve_encoder_id(config: dict, override: str | None = None) -> str:
    return (
        override
        or os.environ.get("JEVLIKE_ENCODER")
        or os.environ.get("JEVLIKE_HF_MODEL")
        or config.get("hf_model")
        or DEFAULT_ENCODER
    )


def _is_typed_bio_config(config: dict) -> bool:
    return str((config or {}).get("head_type") or "") == "typed_bio_linear_viterbi"


def _is_bio_crf_config(config: dict) -> bool:
    from pii_mask_head import is_bio_crf_head_type

    return is_bio_crf_head_type((config or {}).get("head_type"))


def validate_checkpoint(checkpoint: Path):
    import torch

    payload = torch.load(checkpoint, map_location="cpu", weights_only=True)
    if not isinstance(payload, dict) or "config" not in payload or "state_dict" not in payload:
        raise ValueError(f"{checkpoint} is not a valid pii_mask checkpoint")
    config = dict(payload.get("config") or {})
    if config.get("task") != "pii_mask":
        raise ValueError(f"{checkpoint} is not a pii_mask checkpoint")
    head_type = str(payload.get("head_type") or config.get("head_type") or "")
    payload_format = str(payload.get("format") or "")
    from pii_mask_head import BIO_CRF_HEAD_TYPE, is_bio_crf_head_type

    if is_bio_crf_head_type(head_type) or payload_format == BIO_CRF_HEAD_TYPE:
        if not config.get("head_type"):
            config["head_type"] = head_type or BIO_CRF_HEAD_TYPE
        from pii_mask_head import TypedBioCrfHead, bio_crf_state_from_checkpoint

        state = bio_crf_state_from_checkpoint(payload)
        TypedBioCrfHead.from_state_dict(state, config)
        return payload, state["config"], state
    if head_type == "typed_bio_linear_viterbi":
        if not config.get("head_type"):
            config["head_type"] = head_type
        from pii_mask_head import TypedBioLinearHead, typed_bio_state_from_checkpoint

        head_state = typed_bio_state_from_checkpoint(payload["state_dict"])
        TypedBioLinearHead.from_state_dict(head_state, config)
        return payload, config, head_state
    from pii_mask_head import head_state_from_checkpoint

    head_state = head_state_from_checkpoint(payload["state_dict"])
    return payload, config, head_state


def encoder_dir(cache_dir: Path, encoder_id: str) -> Path:
    from pii_mask_head import encoder_cache_key

    return cache_dir / "encoders" / encoder_cache_key(encoder_id)


def head_paths(cache_dir: Path, checkpoint: Path) -> tuple[Path, Path, str]:
    digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()[:16]
    return cache_dir / "heads" / f"{digest}.npz", cache_dir / "heads" / f"{digest}.json", digest


def encoder_cache_valid(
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


def head_cache_valid(cache_dir: Path, checkpoint: Path) -> bool:
    npz_path, json_path, _digest = head_paths(cache_dir, checkpoint)
    if not npz_path.is_file() or not json_path.is_file():
        return False
    try:
        meta = json.loads(json_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    return meta.get("format_version") == FORMAT_VERSION


def _replace_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    finally:
        Path(tmp_name).unlink(missing_ok=True)


def _install_tree(stage: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    backup = target.parent / f".{target.name}.backup-{os.getpid()}"
    shutil.rmtree(backup, ignore_errors=True)
    try:
        if target.exists():
            os.replace(target, backup)
        try:
            os.replace(stage, target)
        except Exception:
            if backup.exists() and not target.exists():
                os.replace(backup, target)
            raise
    finally:
        shutil.rmtree(backup, ignore_errors=True)


def _lora_state_digest(lora_state: dict, config: dict | None = None) -> str:
    import numpy as np

    cfg = dict(config or {})
    raw_alpha = cfg.get("lora_alpha", cfg.get("alpha", 16.0))
    raw_rank = cfg.get("lora_rank", cfg.get("rank"))
    tensor_ranks = []
    for key in sorted(lora_state):
        if str(key).endswith(".lora_a"):
            value = lora_state[key]
            shape = getattr(value, "shape", None)
            if shape is None:
                shape = np.asarray(value).shape
            if len(shape) >= 1:
                tensor_ranks.append(int(shape[0]))
    if raw_rank is None:
        rank_value = tensor_ranks[0] if tensor_ranks else None
    elif isinstance(raw_rank, bool):
        rank_value = raw_rank
    else:
        try:
            rank_value = int(raw_rank)
        except (TypeError, ValueError):
            rank_value = str(raw_rank)
    if isinstance(raw_alpha, bool):
        alpha_value = raw_alpha
    else:
        try:
            alpha_value = float(raw_alpha)
        except (TypeError, ValueError):
            alpha_value = str(raw_alpha)
    scale_value = None
    if (
        isinstance(alpha_value, float)
        and math.isfinite(alpha_value)
        and isinstance(rank_value, int)
        and rank_value > 0
    ):
        scale_value = alpha_value / float(rank_value)
    metadata = {
        "lora_alpha": alpha_value,
        "lora_rank": rank_value,
        "lora_scale": scale_value,
    }
    hasher = hashlib.sha256()
    hasher.update(
        json.dumps(metadata, sort_keys=True, separators=(",", ":")).encode("utf-8")
    )
    for key in sorted(lora_state):
        value = lora_state[key]
        if hasattr(value, "detach"):
            value = value.detach()
        if hasattr(value, "cpu"):
            value = value.cpu()
        if hasattr(value, "numpy"):
            value = value.numpy()
        array = np.ascontiguousarray(np.asarray(value))
        hasher.update(str(key).encode("utf-8"))
        hasher.update(str(array.shape).encode("ascii"))
        hasher.update(str(array.dtype).encode("ascii"))
        hasher.update(array.tobytes())
    return hasher.hexdigest()[:16]


def _write_head_cache(
    cache_dir: Path,
    digest: str,
    arrays: dict,
    meta: dict,
) -> tuple[Path, Path]:
    import numpy as np

    npz_path = cache_dir / "heads" / f"{digest}.npz"
    json_path = cache_dir / "heads" / f"{digest}.json"
    head_dir = cache_dir / "heads"
    head_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_npz = tempfile.mkstemp(prefix=f"{digest}.", suffix=".npz.tmp", dir=head_dir)
    os.close(fd)
    try:
        with open(tmp_npz, "wb") as handle:
            np.savez(handle, **arrays)
        os.replace(tmp_npz, npz_path)
    finally:
        Path(tmp_npz).unlink(missing_ok=True)
    _replace_file(json_path, (json.dumps(meta, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8"))
    return npz_path, json_path


def _export_bio_crf_head(
    cache_dir: Path,
    checkpoint: Path,
    config: dict,
    head_state: dict,
    force: bool = False,
    hidden_dim: int | None = None,
    encoder_cache_id: str | None = None,
) -> tuple[Path, Path, bool]:
    npz_path, json_path, digest = head_paths(cache_dir, checkpoint)
    if not force and head_cache_valid(cache_dir, checkpoint):
        return npz_path, json_path, False

    import numpy as np

    from pii_mask_head import BIO_CRF_HEAD_TYPE, TypedBioCrfHead

    head = TypedBioCrfHead.from_state_dict(head_state, config, hidden_dim=hidden_dim)
    arrays = {name: np.asarray(value) for name, value in head.export_numpy_state().items()}
    meta = {
        "format_version": FORMAT_VERSION,
        "head_type": BIO_CRF_HEAD_TYPE,
        "config": config,
        "hidden_size": int(head.hidden_dim),
        "encoder_hidden_dim": int(head.hidden_dim),
        "input_dim": int(head.input_dim),
        "feature_mode": head.feature_mode,
        "feature_layers": int(head.feature_layers),
        "head_arch": head.head_arch,
        "normalization": head.normalization,
        "labels": list(head.labels),
        "temperature": head.temperature,
        "threshold": head.threshold,
        "threshold_semantics": head.threshold_semantics,
        "illegal_score": head.illegal_score,
        "o_index": head.o_index,
        "per_window_decode": head.per_window_decode,
        "window_fusion": head.window_fusion,
        "eps": head.eps,
        "feature_layer_norm_eps": head.feature_layer_norm_eps,
        "head_layer_norm_eps": head.head_layer_norm_eps,
    }
    if head.head_arch == "conv_mlp":
        meta["head_hidden_dim"] = int(head.head_hidden_dim)
        meta["head_kernel_size"] = int(head.kernel_size)
    if encoder_cache_id:
        meta["encoder_cache_id"] = encoder_cache_id
    npz_path, json_path = _write_head_cache(cache_dir, digest, arrays, meta)
    return npz_path, json_path, True


def _export_bio_head(
    cache_dir: Path,
    checkpoint: Path,
    config: dict,
    head_state: dict,
    force: bool = False,
    hidden_dim: int | None = None,
) -> tuple[Path, Path, bool]:
    npz_path, json_path, digest = head_paths(cache_dir, checkpoint)
    if not force and head_cache_valid(cache_dir, checkpoint):
        return npz_path, json_path, False

    import numpy as np

    from pii_mask_head import TypedBioLinearHead, typed_bio_state_from_checkpoint

    state = typed_bio_state_from_checkpoint(head_state)
    head = TypedBioLinearHead.from_state_dict(state, config, hidden_dim=hidden_dim)
    arrays = {
        "weight": np.asarray(head.weight, dtype=np.float32),
        "bias": np.asarray(head.bias, dtype=np.float32),
    }
    meta = {
        "format_version": FORMAT_VERSION,
        "head_type": "typed_bio_linear_viterbi",
        "config": config,
        "hidden_size": int(head.hidden_dim),
        "input_dim": int(head.input_dim),
        "feature_mode": head.feature_mode,
        "feature_layers": int(head.feature_layers),
        "normalization": head.normalization,
        "labels": list(head.labels),
        "temperature": head.temperature,
        "threshold": head.threshold,
        "threshold_semantics": head.threshold_semantics,
        "per_window_decode": head.per_window_decode,
        "window_fusion": head.window_fusion,
        "eps": head.eps,
    }

    head_dir = cache_dir / "heads"
    head_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_npz = tempfile.mkstemp(prefix=f"{digest}.", suffix=".npz.tmp", dir=head_dir)
    os.close(fd)
    try:
        with open(tmp_npz, "wb") as handle:
            np.savez(handle, **arrays)
        os.replace(tmp_npz, npz_path)
    finally:
        Path(tmp_npz).unlink(missing_ok=True)
    _replace_file(json_path, (json.dumps(meta, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8"))
    return npz_path, json_path, True


def export_head(
    cache_dir: Path,
    checkpoint: Path,
    config: dict,
    head_state: dict,
    force: bool = False,
    hidden_dim: int | None = None,
    encoder_cache_id: str | None = None,
) -> tuple[Path, Path, bool]:
    if _is_bio_crf_config(config):
        return _export_bio_crf_head(
            cache_dir,
            checkpoint,
            config,
            head_state,
            force,
            hidden_dim=hidden_dim,
            encoder_cache_id=encoder_cache_id,
        )
    if _is_typed_bio_config(config):
        return _export_bio_head(
            cache_dir, checkpoint, config, head_state, force, hidden_dim=hidden_dim
        )
    npz_path, json_path, digest = head_paths(cache_dir, checkpoint)
    if not force and head_cache_valid(cache_dir, checkpoint):
        return npz_path, json_path, False

    import numpy as np

    arrays = {}
    for source, dest in HEAD_ARRAYS.items():
        if source not in head_state:
            raise ValueError(f"checkpoint is missing {source}")
        arrays[dest] = head_state[source].detach().cpu().numpy().astype("float32", copy=False)
    rank = int(config.get("rank") or arrays["query_weight"].shape[0])
    hidden_size = int(arrays["query_weight"].shape[1])
    meta = {
        "format_version": FORMAT_VERSION,
        "config": config,
        "rank": rank,
        "hidden_size": hidden_size,
        "eps": 1e-5,
    }

    head_dir = cache_dir / "heads"
    head_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_npz = tempfile.mkstemp(prefix=f"{digest}.", suffix=".npz.tmp", dir=head_dir)
    os.close(fd)
    try:
        with open(tmp_npz, "wb") as handle:
            np.savez(handle, **arrays)
        os.replace(tmp_npz, npz_path)
    finally:
        Path(tmp_npz).unlink(missing_ok=True)
    _replace_file(json_path, (json.dumps(meta, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8"))
    return npz_path, json_path, True


def _write_bert_weights(path: Path, state: dict) -> None:
    """Attach the FP32 weights one at a time, keeping the graph small enough for low-RAM hosts."""
    import onnx

    model = onnx.load(str(path))
    graph = model.graph
    if [item.name for item in graph.input[:2]] != ["input_ids", "attention_mask"]:
        raise ValueError("unexpected BERT encoder inputs")
    # Fold single-use linear weight transposes here. Otherwise ORT materializes a
    # private copy of every matrix at startup instead of mapping the data file.
    uses = Counter(name for node in graph.node for name in node.input)
    uses.update(output.name for output in graph.output)
    transposes = {
        node.input[0]: node
        for node in graph.node
        if node.op_type == "Transpose"
        and not node.domain
        and uses[node.input[0]] == 1
        and any(attr.name == "perm" and list(attr.ints) == [1, 0] for attr in node.attribute)
    }
    for param in graph.input[2:]:
        weight = state[param.name]
        name = param.name
        transpose = transposes.get(name)
        if transpose is not None:
            weight = weight.t().contiguous()
            name = transpose.output[0]
            graph.node.remove(transpose)
        tensor = onnx.numpy_helper.from_array(weight.numpy(), name=name)
        onnx.external_data_helper.set_external_data(tensor, "encoder.onnx.data")
        onnx.external_data_helper.save_external_data(tensor, str(path.parent))
        tensor.ClearField("raw_data")
        graph.initializer.append(tensor)
    del graph.input[2:]
    onnx.save_model(model, str(path))


def export_encoder(
    cache_dir: Path,
    encoder_id: str,
    force: bool = False,
    feature_mode: str = "last",
    feature_layers: int = 4,
    input_dim: int | None = None,
    *,
    source_encoder_id: str | None = None,
    lora_state: dict | None = None,
    lora_config: dict | None = None,
) -> tuple[Path, bool]:
    target = encoder_dir(cache_dir, encoder_id)
    load_encoder_id = source_encoder_id or encoder_id
    requested_mode = str(feature_mode or "auto")
    resolved_mode = requested_mode if requested_mode in {"last", "concat"} else None
    layers = int(feature_layers or 4)
    if (
        not force
        and resolved_mode is not None
        and encoder_cache_valid(
            target, encoder_id, resolved_mode, layers, source_encoder_id=source_encoder_id
        )
    ):
        return target, False

    import onnx
    import torch
    from transformers import AutoModel, AutoTokenizer, BertModel

    tokenizer = AutoTokenizer.from_pretrained(load_encoder_id, use_fast=True)
    try:
        model = AutoModel.from_pretrained(load_encoder_id, add_pooling_layer=False, low_cpu_mem_usage=True)
    except TypeError:
        model = AutoModel.from_pretrained(load_encoder_id, low_cpu_mem_usage=True)
    if lora_state:
        from pii_mask_head import apply_lora_state_to_encoder

        apply_lora_state_to_encoder(model, lora_state, lora_config)
    model.eval().requires_grad_(False)
    from pii_mask_head import resolve_bio_feature_mode

    hidden_size = int(model.config.hidden_size)
    resolved_mode, layers, _resolved_hidden = resolve_bio_feature_mode(
        {
            "feature_mode": requested_mode,
            "feature_layers": layers,
            "input_dim": input_dim,
        },
        input_dim=input_dim,
        hidden_dim=hidden_size,
    )
    if not force and encoder_cache_valid(
        target, encoder_id, resolved_mode, layers, source_encoder_id=source_encoder_id
    ):
        return target, False

    class EncoderModule(torch.nn.Module):
        def __init__(self, encoder):
            super().__init__()
            self.encoder = encoder

        def forward(self, input_ids, attention_mask):
            return self.encoder(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state

    class ConcatEncoderModule(torch.nn.Module):
        def __init__(self, encoder, feature_layers: int):
            super().__init__()
            self.encoder = encoder
            self.feature_layers = int(feature_layers)

        def forward(self, input_ids, attention_mask):
            output = self.encoder(
                input_ids=input_ids,
                attention_mask=attention_mask,
                output_hidden_states=True,
            )
            return tuple(output.hidden_states[-self.feature_layers :])

    target.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=f".{target.name}.stage-", dir=target.parent))
    try:
        onnx_path = stage / "encoder.onnx"
        stream_weights = type(model) is BertModel and model.dtype == torch.float32
        if resolved_mode == "concat":
            output_names = [f"hidden_state_{index}" for index in range(layers)]
            module = ConcatEncoderModule(model, layers)
        else:
            output_names = ["last_hidden_state"]
            module = EncoderModule(model)
        dynamic_axes = {
            "input_ids": {0: "batch", 1: "sequence"},
            "attention_mask": {0: "batch", 1: "sequence"},
        }
        for name in output_names:
            dynamic_axes[name] = {0: "batch", 1: "sequence"}
        ids = torch.ones(2, 8, dtype=torch.long)
        mask = torch.ones(2, 8, dtype=torch.long)
        with torch.inference_mode():
            torch.onnx.export(
                module,
                (ids, mask),
                str(onnx_path),
                dynamo=False,
                export_params=not stream_weights,
                do_constant_folding=not stream_weights,
                opset_version=17,
                input_names=["input_ids", "attention_mask"],
                output_names=output_names,
                dynamic_axes=dynamic_axes,
            )
        if stream_weights:
            _write_bert_weights(onnx_path, module.state_dict())
        del module, model, ids, mask
        gc.collect()
        if not stream_weights:
            exported = onnx.load(str(onnx_path))
            onnx.save_model(
                exported,
                str(onnx_path),
                save_as_external_data=True,
                all_tensors_to_one_file=True,
                location="encoder.onnx.data",
            )
        tokenizer.backend_tokenizer.save(str(stage / "tokenizer.json"))
        from pii_mask_head import encoder_source_identity

        encoder_fingerprint, encoder_is_local = encoder_source_identity(load_encoder_id)
        meta = {
            "format_version": FORMAT_VERSION,
            "encoder_id": encoder_id,
            "encoder_fingerprint": encoder_fingerprint,
            "encoder_is_local": encoder_is_local,
            "pad_token_id": tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 0,
            "padding_side": getattr(tokenizer, "padding_side", "right"),
            "hidden_size": hidden_size,
        }
        if source_encoder_id:
            meta["source_encoder_id"] = source_encoder_id
        if lora_state:
            meta["lora_state_digest"] = _lora_state_digest(lora_state, lora_config)
        if resolved_mode == "concat":
            meta["feature_mode"] = "concat"
            meta["feature_layers"] = layers
        (stage / "tokenizer_meta.json").write_text(
            json.dumps(meta, ensure_ascii=False, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        _install_tree(stage, target)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    return target, True


def export_all(checkpoint: Path, cache_dir: Path, encoder_override: str | None = None, force: bool = False) -> dict:
    _payload, config, head_state = validate_checkpoint(checkpoint)
    encoder_id = resolve_encoder_id(config, encoder_override)
    if _is_bio_crf_config(config):
        from pii_mask_head import TypedBioCrfHead

        lora_state = _payload.get("lora_state") if isinstance(_payload, dict) else None
        if not isinstance(lora_state, dict) or not lora_state:
            lora_state = None
        if (
            lora_state
            and not encoder_override
            and not os.environ.get("JEVLIKE_ENCODER")
            and not os.environ.get("JEVLIKE_HF_MODEL")
            and config.get("base_encoder")
        ):
            encoder_id = str(config["base_encoder"])
        head = TypedBioCrfHead.from_state_dict(head_state, config)
        width = int(head.input_dim)
        cache_encoder_id = encoder_id
        if lora_state:
            cache_encoder_id = f"{encoder_id}#lora:{_lora_state_digest(lora_state, config)}"
        enc_dir, encoder_exported = export_encoder(
            cache_dir,
            cache_encoder_id,
            force,
            feature_mode=config.get("feature_mode") or "auto",
            feature_layers=head.feature_layers,
            input_dim=width,
            source_encoder_id=encoder_id if lora_state else None,
            lora_state=lora_state,
            lora_config=config,
        )
        meta = json.loads((enc_dir / "tokenizer_meta.json").read_text(encoding="utf-8"))
        encoder_hidden = meta.get("hidden_size")
        npz_path, head_json, head_exported = export_head(
            cache_dir,
            checkpoint,
            config,
            head_state,
            force,
            hidden_dim=int(encoder_hidden) if isinstance(encoder_hidden, int) else None,
            encoder_cache_id=cache_encoder_id if lora_state else None,
        )
        summary = {
            "ok": True,
            "checkpoint": str(checkpoint),
            "encoder_id": encoder_id,
            "cache_dir": str(cache_dir),
            "encoder_dir": str(enc_dir),
            "encoder_onnx": str(enc_dir / "encoder.onnx"),
            "tokenizer_json": str(enc_dir / "tokenizer.json"),
            "tokenizer_meta": meta,
            "head_npz": str(npz_path),
            "head_json": str(head_json),
            "head_exported": head_exported,
            "encoder_exported": encoder_exported,
        }
        if lora_state:
            summary["encoder_cache_id"] = cache_encoder_id
        return summary
    if _is_typed_bio_config(config):
        from pii_mask_head import resolve_bio_feature_mode, typed_bio_state_from_checkpoint

        bio_state = typed_bio_state_from_checkpoint(head_state)
        weight_width = int(bio_state["linear.weight"].shape[1])
        _feature_mode, feature_layers, _ = resolve_bio_feature_mode(
            config, input_dim=weight_width
        )
        # Export/load encoder first so head resolution receives the real encoder hidden_size.
        enc_dir, encoder_exported = export_encoder(
            cache_dir,
            encoder_id,
            force,
            feature_mode=config.get("feature_mode") or "auto",
            feature_layers=feature_layers,
            input_dim=weight_width,
        )
        meta = json.loads((enc_dir / "tokenizer_meta.json").read_text(encoding="utf-8"))
        encoder_hidden = meta.get("hidden_size")
        npz_path, head_json, head_exported = export_head(
            cache_dir,
            checkpoint,
            config,
            head_state,
            force,
            hidden_dim=int(encoder_hidden) if isinstance(encoder_hidden, int) else None,
        )
        return {
            "ok": True,
            "checkpoint": str(checkpoint),
            "encoder_id": encoder_id,
            "cache_dir": str(cache_dir),
            "encoder_dir": str(enc_dir),
            "encoder_onnx": str(enc_dir / "encoder.onnx"),
            "tokenizer_json": str(enc_dir / "tokenizer.json"),
            "tokenizer_meta": meta,
            "head_npz": str(npz_path),
            "head_json": str(head_json),
            "head_exported": head_exported,
            "encoder_exported": encoder_exported,
        }
    npz_path, head_json, head_exported = export_head(cache_dir, checkpoint, config, head_state, force)
    feature_layers = 4
    feature_mode = "last"
    input_dim = None
    enc_dir, encoder_exported = export_encoder(
        cache_dir,
        encoder_id,
        force,
        feature_mode=feature_mode,
        feature_layers=feature_layers,
        input_dim=input_dim,
    )
    meta = json.loads((enc_dir / "tokenizer_meta.json").read_text(encoding="utf-8"))
    return {
        "ok": True,
        "checkpoint": str(checkpoint),
        "encoder_id": encoder_id,
        "cache_dir": str(cache_dir),
        "encoder_dir": str(enc_dir),
        "encoder_onnx": str(enc_dir / "encoder.onnx"),
        "tokenizer_json": str(enc_dir / "tokenizer.json"),
        "tokenizer_meta": meta,
        "head_npz": str(npz_path),
        "head_json": str(head_json),
        "head_exported": head_exported,
        "encoder_exported": encoder_exported,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", required=True, type=Path)
    parser.add_argument("--encoder", default=None)
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    cache_dir = (args.cache_dir or default_cache_dir()).expanduser()
    summary = export_all(args.checkpoint.expanduser(), cache_dir, args.encoder, args.force)
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    else:
        action = "exported" if summary["encoder_exported"] or summary["head_exported"] else "cached"
        print(f"[OK] pii mask ONNX cache {action}: {summary['encoder_onnx']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
