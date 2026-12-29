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
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = "test_jevlike_serve"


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


def run_class_process(name: str) -> tuple[str, float, subprocess.CompletedProcess]:
    started = time.monotonic()
    command = [sys.executable, str(Path(__file__).resolve()), name]
    result = subprocess.run(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False)
    return name, time.monotonic() - started, result


def main() -> int:
    classes = load_classes()
    failed = []
    with ThreadPoolExecutor(os.cpu_count()) as pool:
        # The longest classes sit at the end of the file, so start those first.
        futures = [pool.submit(run_class_process, name) for name in reversed(classes)]
        for future in as_completed(futures):
            name, seconds, result = future.result()
            print(f"== {name}: exit {result.returncode} in {seconds:.1f}s\n{result.stdout}", flush=True)
            if result.returncode != 0:
                failed.append(name)

    total = sum(group.countTestCases() for group in classes.values())
    if failed:
        print(f"Failed test classes: {', '.join(sorted(failed))}")
        return 1
    print(f"All {total} tests in {len(classes)} classes passed with no skips")
    return 0


if __name__ == "__main__":
    raise SystemExit(run_class(sys.argv[1]) if len(sys.argv) > 1 else main())
