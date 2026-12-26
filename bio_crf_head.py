"""Typed BIO-CRF head, checkpoint state normalization, and LoRA merge."""
from __future__ import annotations

import math
import os
from pathlib import Path

from bio_decode import (
    BIO_CRF_HEAD_TYPE,
    BIO_LABELS,
    DEFAULT_CRF_ILLEGAL_SCORE,
    HEAD_LAYER_NORM_EPS,
    _cached_float64_attr,
    _crf_marginal_pii_from_matrices,
    _effective_crf_matrices,
    _gelu_numpy_inplace,
    _layernorm_numpy_inplace,
    _o_index,
    _prepare_crf_emissions,
    _resolve_bio_temperature,
    _to_numpy_array,
    _viterbi_decode_emissions,
    bio_allowed_masks,
    is_bio_crf_head_type,
    resolve_bio_feature_mode,
)

_BIO_CRF_CRF_KEYS = frozenset({"transitions", "start_transitions", "end_transitions", "allowed_transitions", "allowed_start", "illegal_score", "o_index"})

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
        conv_keys = ("norm.weight", "norm_weight", "proj_in.weight", "proj_in_weight", "conv.weight", "conv_weight", "proj_out.weight", "proj_out_weight")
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
        required = (("norm_weight", ("norm.weight", "norm_weight")), ("norm_bias", ("norm.bias", "norm_bias")), ("proj_in_weight", ("proj_in.weight", "proj_in_weight")), ("proj_in_bias", ("proj_in.bias", "proj_in_bias")), ("conv_weight", ("conv.weight", "conv_weight")), ("conv_bias", ("conv.bias", "conv_bias")), ("proj_out_weight", ("proj_out.weight", "proj_out_weight")), ("proj_out_bias", ("proj_out.bias", "proj_out_bias")))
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
    allowed_transitions = None if allowed_transitions_raw is None else _bool_array(allowed_transitions_raw, "allowed_transitions")
    allowed_start = None if allowed_start_raw is None else _bool_array(allowed_start_raw, "allowed_start")
    illegal_raw = _first_entry(crf_state, "illegal_score")
    if illegal_raw is None:
        illegal_raw = config.get("illegal_score")
    illegal_score = DEFAULT_CRF_ILLEGAL_SCORE if illegal_raw is None else _scalar_float(illegal_raw, "illegal_score")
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
        from pii_mask_head import decode_bio_row_per_window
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

