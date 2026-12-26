"""Load the frozen text encoder, including the default encoder's legacy weight file."""

from __future__ import annotations

import hashlib
import os
import pickle

LEGACY_WEIGHTS_NAME = "pytorch_model.bin"
# hfl/chinese-roberta-wwm-ext publishes only a pre-1.6 PyTorch pickle, which current
# PyTorch no longer reads with weights_only=True. A full unpickle can run code, so only
# these exact, reviewed bytes may take that path.
TRUSTED_LEGACY_SHA256 = frozenset(
    {"1ded5a5a1c7841dee6e47942f7b5bf2bcf6f73ff19197580f852f7f638f86b35"}
)


def _load_trusted_legacy_encoder(encoder: str):
    import torch
    from transformers import AutoConfig, BertModel
    from transformers.utils import cached_file

    if os.path.isdir(encoder):
        path = os.path.join(encoder, LEGACY_WEIGHTS_NAME)
    else:
        path = cached_file(encoder, LEGACY_WEIGHTS_NAME)
    # Hash and unpickle through one handle so the path cannot be swapped in between.
    with open(path, "rb") as handle:
        hasher = hashlib.sha256()
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            hasher.update(chunk)
        digest = hasher.hexdigest()
        if digest not in TRUSTED_LEGACY_SHA256:
            raise RuntimeError(
                f"encoder {encoder} uses a legacy PyTorch weight file that is not trusted "
                f"(sha256 {digest}). Convert it to safetensors first."
            )
        handle.seek(0)
        state = torch.load(handle, map_location="cpu", weights_only=False)
    return BertModel.from_pretrained(
        None,
        config=AutoConfig.from_pretrained(encoder),
        state_dict=state,
        add_pooling_layer=False,
    )


def load_encoder_model(encoder: str):
    from transformers import AutoModel

    try:
        try:
            return AutoModel.from_pretrained(encoder, add_pooling_layer=False, low_cpu_mem_usage=True)
        except TypeError:
            try:
                return AutoModel.from_pretrained(encoder, low_cpu_mem_usage=True)
            except TypeError:
                return AutoModel.from_pretrained(encoder)
    except pickle.UnpicklingError:
        return _load_trusted_legacy_encoder(encoder)
