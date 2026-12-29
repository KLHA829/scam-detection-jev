"""Unit tests for scripts/run-torch-tests.py thread and worker caps."""

import importlib.util
import subprocess
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().with_name("run-torch-tests.py")


def _load_module():
    spec = importlib.util.spec_from_file_location("run_torch_tests", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


run_torch_tests = _load_module()


class RunTorchTestsEnvTests(unittest.TestCase):
    def test_build_worker_env_applies_single_thread_defaults(self):
        env = run_torch_tests.build_worker_env({"PATH": "/usr/bin"})
        for key, expected in run_torch_tests.WORKER_THREAD_DEFAULTS.items():
            self.assertEqual(env[key], expected)
        self.assertEqual(env["PATH"], "/usr/bin")

    def test_build_worker_env_respects_explicit_overrides(self):
        env = run_torch_tests.build_worker_env(
            {"OMP_NUM_THREADS": "2", "TOKENIZERS_PARALLELISM": "true"}
        )
        self.assertEqual(env["OMP_NUM_THREADS"], "2")
        self.assertEqual(env["TOKENIZERS_PARALLELISM"], "true")
        self.assertEqual(env["JEVLIKE_THREADS"], "1")

    def test_resolve_max_workers_defaults_to_cpu_count(self):
        self.assertEqual(run_torch_tests.resolve_max_workers({}, cpu_count=4), 4)
        self.assertEqual(run_torch_tests.resolve_max_workers({"TORCH_TEST_WORKERS": "  "}, cpu_count=2), 2)
        self.assertEqual(run_torch_tests.resolve_max_workers({}, cpu_count=0), 1)

    def test_resolve_max_workers_accepts_positive_int_and_rejects_invalid(self):
        self.assertEqual(run_torch_tests.resolve_max_workers({"TORCH_TEST_WORKERS": "2"}, cpu_count=8), 2)
        for bad in ("0", "-1", "abc", "1.5"):
            with self.assertRaises(ValueError):
                run_torch_tests.resolve_max_workers({"TORCH_TEST_WORKERS": bad}, cpu_count=4)

    def test_run_class_process_passes_capped_env_to_subprocess(self):
        fake = subprocess.CompletedProcess(args=["python"], returncode=0, stdout=b"ok")
        with mock.patch.object(run_torch_tests.subprocess, "run", return_value=fake) as mock_run:
            name, _elapsed, failure, output = run_torch_tests.run_class_process(
                "DummyClass", worker_env={"PATH": "/usr/bin"}
            )
        self.assertEqual(name, "DummyClass")
        self.assertEqual(failure, "")
        self.assertEqual(output, "ok")
        passed_env = mock_run.call_args.kwargs["env"]
        for key, expected in run_torch_tests.WORKER_THREAD_DEFAULTS.items():
            self.assertEqual(passed_env[key], expected)


if __name__ == "__main__":
    unittest.main()
