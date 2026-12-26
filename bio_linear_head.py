"""Typed BIO linear head over frozen-encoder features."""
from __future__ import annotations

import math
import os
from pathlib import Path

from bio_decode import (
    BIO_LABELS,
    TYPED_BIO_HEAD_TYPE,
    _o_index,
    _resolve_bio_temperature,
    _to_numpy_array,
    resolve_bio_feature_mode,
    viterbi_decode_row,
)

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
            np.add(variance, self.eps, out=variance)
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
        np.add(variance, self.eps, out=variance)
        np.sqrt(variance, out=variance)
        centered /= variance
        return centered.reshape(*values.shape[:-1], expected).astype(
            np.float32, copy=False
        )

    def logits(self, raw, mask=None):
        features = self.normalized_features(raw)
        out = features @ self.weight.T
        del features
        out += self.bias
        return out.astype("float32", copy=False)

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
        shifted = scaled - scaled.max(axis=-1, keepdims=True)
        exp_values = np.exp(shifted)
        probs = exp_values / exp_values.sum(axis=-1, keepdims=True)
        return (1.0 - probs[..., self.o_index]).astype(np.float32, copy=False)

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
            normalization=normalization or self.normalization,
            window_fusion=self.window_fusion,
        )
