#!/usr/bin/env python3
"""Run the torch-backed worker tests in CI, one process per test class.

Every test in `test_jevlike_serve` must run and none may be skipped: skips mean the
torch/ONNX stack is missing, which `npm test` tolerates but the python-torch job must not.
"""

import os
import subprocess
import sys
import time
import unittest
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = "test_jevlike_serve"
# Slowest class takes about 35s in CI. Stop a hung one well before the job's 15-minute
# timeout, so the output naming the stuck test still gets printed.
CLASS_TIMEOUT_S = 300
# Each test class runs in its own parallel worker process; cap intra-process native
# thread pools to 1 by default to avoid N x N thread oversubscription and extra arena RAM.
WORKER_THREAD_DEFAULTS: dict[str, str] = {
    "OMP_NUM_THREADS": "1",
    "OPENBLAS_NUM_THREADS": "1",
    "MKL_NUM_THREADS": "1",
    "VECLIB_MAXIMUM_THREADS": "1",
    "NUMEXPR_NUM_THREADS": "1",
    "JEVLIKE_THREADS": "1",
    "TOKENIZERS_PARALLELISM": "false",
}


def build_worker_env(base_env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Return child-process env with single-thread defaults unless caller overrode them."""
    env = dict(os.environ if base_env is None else base_env)
    for key, value in WORKER_THREAD_DEFAULTS.items():
        env.setdefault(key, value)
    return env


def resolve_max_workers(
    env: Mapping[str, str] | None = None,
    cpu_count: int | None = None,
) -> int:
    """Resolve worker process count from TORCH_TEST_WORKERS or available CPUs."""
    source = os.environ if env is None else env
    raw = source.get("TORCH_TEST_WORKERS", "").strip()
    if raw:
        try:
            parsed = int(raw)
        except ValueError as err:
            raise ValueError(f"TORCH_TEST_WORKERS must be a positive integer, got {raw!r}") from err
        if parsed < 1:
            raise ValueError(f"TORCH_TEST_WORKERS must be a positive integer, got {raw!r}")
        return parsed
    detected = os.cpu_count() if cpu_count is None else cpu_count
    return max(1, detected or 1)


def load_classes() -> dict[str, unittest.TestSuite]:
    sys.path.insert(0, str(ROOT))
    suite = unittest.defaultTestLoader.loadTestsFromName(MODULE)
    return {type(next(iter(group))).__name__: group for group in suite if group.countTestCases()}


def run_class(name: str) -> int:
    group = load_classes()[name]
    expected = group.countTestCases()
    result = unittest.TextTestRunner(verbosity=2).run(group)
    for test, reason in result.skipped:
        print(f"Skipped tests are not allowed in python-torch CI: {test}: {reason}", file=sys.stderr)
    return 0 if result.wasSuccessful() and not result.skipped and result.testsRun == expected else 1


def run_class_process(
    name: str,
    *,
    worker_env: Mapping[str, str] | None = None,
) -> tuple[str, float, str, str]:
    """Return the class name, seconds taken, failure reason (empty if it passed), and output."""
    started = time.monotonic()
    command = [sys.executable, "-u", str(Path(__file__).resolve()), name]
    env = build_worker_env(worker_env)
    try:
        result = subprocess.run(
            command,
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=CLASS_TIMEOUT_S,
            check=False,
        )
        output, failure = result.stdout, f"exit {result.returncode}" if result.returncode else ""
    except subprocess.TimeoutExpired as err:
        output, failure = err.stdout or b"", f"timed out after {CLASS_TIMEOUT_S}s"
    return name, time.monotonic() - started, failure, output.decode("utf-8", "replace")


def main() -> int:
    try:
        max_workers = resolve_max_workers()
    except ValueError as err:
        print(f"[ERROR] {err}", file=sys.stderr)
        return 1
    classes = load_classes()
    failed = []
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        # The longest classes sit at the end of the file, so start those first.
        futures = [pool.submit(run_class_process, name) for name in reversed(classes)]
        for future in as_completed(futures):
            name, seconds, failure, output = future.result()
            print(f"== {name}: {failure or 'passed'} in {seconds:.1f}s\n{output}", flush=True)
            if failure:
                failed.append(name)

    total = sum(group.countTestCases() for group in classes.values())
    if failed:
        print(f"Failed test classes: {', '.join(sorted(failed))}")
        return 1
    print(f"All {total} tests in {len(classes)} classes passed with no skips")
    return 0


if __name__ == "__main__":
    raise SystemExit(run_class(sys.argv[1]) if len(sys.argv) > 1 else main())
