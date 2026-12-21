#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODEL_DIR="${OPERATOR_TTS_MODEL_DIR:-models/jyutvoice}"
case "$MODEL_DIR" in
    "~"|"~/"*) MODEL_DIR="${HOME}${MODEL_DIR#\~}" ;;
esac
RUNTIME_REVISION=6cb5266be13531efab6db2800ac18bb00c6e512d
mkdir -p "$MODEL_DIR/runtime"
curl --fail --silent --show-error --location \
    "https://codeload.github.com/hon9kon9ize/JyutVoice/tar.gz/$RUNTIME_REVISION" |
    tar -xz --strip-components=1 -C "$MODEL_DIR/runtime"

"${OPERATOR_TTS_PYTHON:-python3}" - "$MODEL_DIR" <<'PY'
import hashlib
import sys
from pathlib import Path

from huggingface_hub import snapshot_download

graphs = {
    "onnx_models/manifest.json",
    "onnx_models/text_encoder.onnx",
    "onnx_models/flow_duration_sampler.onnx",
    "onnx_models/prosody_sampler.onnx",
    "pretrained_models/campplus.onnx",
    "pretrained_models/flow_decoder_estimator.onnx",
    "pretrained_models/flow_spk_affine.onnx",
    "pretrained_models/hift.onnx",
}
directory = Path(snapshot_download(
    "hon9kon9ize/JyutVoice",
    revision="ac21b3874bd8abac0986080c71ffdb8adbfc56ae",
    local_dir=sys.argv[1],
    allow_patterns=sorted(graphs | {"LICENSE", "LICENSE-APACHE-2.0", "NOTICE", "SHA256SUMS"}),
))
for line in (directory / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
    checksum, filename = line.split()
    if filename in graphs:
        with (directory / filename).open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != checksum:
                raise SystemExit(f"Checksum mismatch: {filename}")
        graphs.remove(filename)
if graphs:
    raise SystemExit(f"Missing checksums: {', '.join(sorted(graphs))}")
print(directory)
PY
