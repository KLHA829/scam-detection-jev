#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODEL_DIR="${OPERATOR_TTS_MODEL_DIR:-models/canto-tts-nano}"
"${OPERATOR_TTS_PYTHON:-python3}" - "$MODEL_DIR" <<'PY'
import sys
from huggingface_hub import snapshot_download

print(snapshot_download(
    "typangaa/canto-tts-nano",
    revision="fe17418a293d9be85685ddf750b0cfef9c88abb4",
    local_dir=sys.argv[1],
))
PY
