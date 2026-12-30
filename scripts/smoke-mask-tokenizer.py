#!/usr/bin/env python3
"""Check that the installed `tokenizers` still splits long messages into windows.

CI pipes this into the mask worker image, whose pinned `tokenizers` differs from the
version the Python tests install. tokenizers 0.23.1 returned only the first window, so
the worker refused every message longer than one window; 1.0 removed windows and offsets.
"""

import sys
import tempfile
from pathlib import Path

sys.path.insert(0, ".")

import tokenizers
from tokenizers.models import WordLevel
from tokenizers.pre_tokenizers import Whitespace

import jevlike_serve as serve

LIMIT = 8
STRIDE = 4
WORDS = [f"word{i}" for i in range(40)]


def main() -> None:
    source = tokenizers.Tokenizer(WordLevel({"[UNK]": 0, **{w: i + 1 for i, w in enumerate(WORDS)}}, unk_token="[UNK]"))
    source.pre_tokenizer = Whitespace()
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "tokenizer.json"
        source.save(str(path))
        adapter = serve._FastTokenizerAdapter(path, 0, "right")

    text = " ".join(WORDS)
    windows = adapter.encode_windows(text, LIMIT, STRIDE)
    spans = [span for window in windows for span in window.offsets]
    if len(windows) < 2 or serve.mask_coverage_truncated(text, spans, adapter):
        raise SystemExit(
            f"tokenizers {tokenizers.__version__} covered only {len(windows)} window(s) of a long message"
        )
    print(f"tokenizers {tokenizers.__version__}: {len(windows)} windows cover the whole message")


if __name__ == "__main__":
    main()
