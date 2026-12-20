#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODEL_DIR="${OPERATOR_TTS_MODEL_DIR:-models/canto-tts-nano}"
"${OPERATOR_TTS_PYTHON:-python3}" - "$MODEL_DIR" <<'PY'
import json
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

model = json.loads(Path("data/canto-tts-model.json").read_text(encoding="utf-8"))
print(snapshot_download(
    model["repository"],
    revision=model["revision"],
    local_dir=sys.argv[1],
))
PY
