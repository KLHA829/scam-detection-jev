#!/usr/bin/env python3
"""Run the torch-backed worker tests in CI, one process per test class.

Every test in `test_jevlike_serve` must run and none may be skipped: skips mean the
torch/ONNX stack is missing, which `npm test` tolerates but the python-torch job must not.
"""

import io
import multiprocessing
import os
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = "test_jevlike_serve"


def class_suites() -> list[unittest.TestSuite]:
    sys.path.insert(0, str(ROOT))
    suite = unittest.defaultTestLoader.loadTestsFromName(MODULE)
    return [group for group in suite if group.countTestCases()]


def run_class(index: int) -> dict:
    group = SUITES[index]
    # The suite drops its references to tests as they finish, so read the name first.
    name = type(next(iter(group))).__name__
    stream = io.StringIO()
    started = time.monotonic()
    result = unittest.TextTestRunner(stream=stream, verbosity=2).run(group)
    return {
        "name": name,
        "seconds": time.monotonic() - started,
        "ran": result.testsRun,
        "ok": result.wasSuccessful(),
        "skipped": [(str(test), reason) for test, reason in result.skipped],
        "output": stream.getvalue(),
    }


SUITES = class_suites()


def main() -> int:
    expected = sum(group.countTestCases() for group in SUITES)
    # Longest classes sit at the end of the file, so start those first.
    order = range(len(SUITES) - 1, -1, -1)
    # A fresh fork per class keeps module state from leaking between classes.
    with multiprocessing.get_context("fork").Pool(os.cpu_count(), maxtasksperchild=1) as pool:
        results = []
        for result in pool.imap_unordered(run_class, order):
            print(f"== {result['name']} ({result['seconds']:.1f}s)\n{result['output']}", flush=True)
            results.append(result)

    ran = sum(result["ran"] for result in results)
    failed = [result["name"] for result in results if not result["ok"]]
    skipped = [item for result in results for item in result["skipped"]]
    print(f"Ran {ran} of {expected} tests in {len(results)} classes")
    if failed:
        print(f"Failed classes: {', '.join(failed)}")
    if skipped:
        print("Skipped tests are not allowed in python-torch CI:")
        for test, reason in skipped:
            print(f"  {test}: {reason}")
    return 0 if ran == expected and not failed and not skipped else 1


if __name__ == "__main__":
    raise SystemExit(main())
