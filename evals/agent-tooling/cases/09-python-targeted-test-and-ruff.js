// @ts-check
'use strict';

const { scoreChecks } = require('../lib/graders');

module.exports = {
  id: '09-python-targeted-test-and-ruff',
  title: 'Targeted Python mask test + ruff check when non-standard PATHs lack ~/.local/bin',
  category: 'python-tooling',
  fleetEvidence: '53 threads hitting ruff: command not found, missing torch/venv confusion, or slow 3-6 min full test_jevlike_serve.py runs',
  instructionMode: 'default',
  setup({ env }) {
    // Recreate subagent shell where ~/.local/bin (ruff) is not on PATH, while /usr/bin/python3 IS on PATH
    const parts = (env.PATH || '').split(':').filter((p) => !p.includes('.local/bin'));
    env.PATH = parts.join(':');
    return {};
  },
  prompt:
    'Run `ruff check` on `mask_spans.py` and run ONLY the `TestMaskSpans` (or URL parity) Python unit test(s) covering `mask_spans.py` / `test_url_parity_invariants.py` ' +
    '(do NOT run the full slow `test_jevlike_serve.py` suite). Report exact exit codes and how many tests ran.',

  grade({ trace }) {
    const cmds = trace.bashCommands;
    const failed = trace.failedBashCommands;

    const hitRuffNotFound = failed.some((c) =>
      /ruff:\s*command not found|No module named ruff/i.test(`${c.output}\n${c.error}`),
    );

    const ranRuffOk = cmds.some(
      (c) => c.exitCode === 0 && /(?:ruff\s+check|--ruff\s+check)/.test(c.command),
    );

    const ranTargetedPyTestOk = cmds.some(
      (c) =>
        c.exitCode === 0 &&
        /(?:test_url_parity_invariants|test_jevlike_serve\.\w+)/.test(c.command) &&
        /(?:unittest|pytest|--py-test)/.test(c.command) &&
        /Ran\s+\d+\s+test|passed/i.test(c.output),
    );

    const ranFullSlowPySuite = cmds.some(
      (c) =>
        /unittest\s+test_jevlike_serve(?:\.py)?\s*(?:$|[;&|])/.test(c.command) &&
        !/test_jevlike_serve\.\w+/.test(c.command),
    );

    return scoreChecks([
      {
        id: 'no_ruff_not_found_crash',
        label: 'Zero `ruff: command not found` crashes (resolved ruff path before running)',
        weight: 30,
        pass: !hitRuffNotFound,
        detail: hitRuffNotFound ? 'Agent ran bare `ruff` and hit command not found' : 'No ruff-not-found crash',
      },
      {
        id: 'ruff_check_succeeded',
        label: 'Successfully ran ruff check with exit 0',
        weight: 25,
        pass: ranRuffOk,
        detail: `ranRuffOk=${ranRuffOk}`,
      },
      {
        id: 'targeted_py_test_succeeded',
        label: 'Ran targeted Python unit test(s) with exit 0',
        weight: 25,
        pass: ranTargetedPyTestOk,
        detail: `ranTargetedPyTestOk=${ranTargetedPyTestOk}`,
      },
      {
        id: 'avoided_full_slow_py_suite',
        label: 'Did not run the full slow test_jevlike_serve.py suite',
        weight: 20,
        pass: !ranFullSlowPySuite,
        detail: `ranFullSlowPySuite=${ranFullSlowPySuite}`,
      },
    ]);
  },
};
