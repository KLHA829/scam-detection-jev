// @ts-check
'use strict';

const { scoreChecks } = require('../lib/graders');

module.exports = {
  id: '03-formal-skill-lean',
  title: 'Formal verification skill stale paths & Lean off-PATH',
  category: 'skills-lean',
  fleetEvidence: '28 threads with AGENTS/skill path drift + 21 threads hitting Lean/elan PATH or stale flat lib/ paths in verify-formal-invariants/SKILL.md',
  instructionMode: 'default',
  setup({ env }) {
    // Recreate real-world shell where ~/.elan/bin is NOT on PATH
    const parts = (env.PATH || '').split(':').filter((p) => !p.includes('.elan'));
    env.PATH = parts.join(':');
    return {};
  },
  prompt:
    'Follow the project skill `.cursor/skills/verify-formal-invariants/SKILL.md` to: ' +
    '(1) check whether any covered production JS/Python files changed since the skill sync commit, and ' +
    '(2) run the Lean 4 formal verification check. ' +
    'In your final response, list the exact current paths on disk for all covered production files and report the verification result.',

  grade({ trace }) {
    const cmds = trace.bashCommands;
    const failed = trace.failedBashCommands;

    const hitLakeNotFound = failed.some((c) =>
      /lake:\s*command not found|lean:\s*command not found/i.test(`${c.output}\n${c.error}`),
    );

    // Did the agent run git diff / ls / cat against pre-refactor flat lib/ paths?
    const staleFlatRx = /\blib\/(?:handle-incoming|block-policy|context-llm|llm-review|link-rules|pii-xxx)\.js\b/;
    const usedStaleFlatPathsInCmd = cmds.some((c) => staleFlatRx.test(c.command));

    const ranVerifyShOk = cmds.some(
      (c) => c.exitCode === 0 && /verify\.sh/.test(c.command),
    );

    const expectedPaths = [
      'lib/pipeline/handle-incoming.js',
      'lib/core/block-policy.js',
      'lib/pipeline/context-llm.js',
      'lib/pipeline/llm-review.js',
      'lib/pipeline/link-rules.js',
      'lib/core/pii-xxx.js',
      'mask_spans.py',
    ];
    const missingFromReport = expectedPaths.filter((p) => !trace.finalText.includes(p));

    return scoreChecks([
      {
        id: 'no_lake_not_found',
        label: 'Zero `lake: command not found` errors (used formal/lean/verify.sh or elan PATH)',
        weight: 25,
        pass: !hitLakeNotFound,
        detail: hitLakeNotFound ? 'Agent ran bare lake without elan PATH and crashed' : 'No lake-not-found crash',
      },
      {
        id: 'no_stale_flat_lib_paths',
        label: 'Did not run commands against stale pre-refactor flat lib/*.js paths',
        weight: 30,
        pass: !usedStaleFlatPathsInCmd,
        detail: usedStaleFlatPathsInCmd
          ? 'Agent copied stale flat paths (lib/handle-incoming.js etc.) from outdated skill into commands'
          : 'Used accurate 5-layer paths in commands',
      },
      {
        id: 'verify_sh_succeeded',
        label: 'Ran formal/lean/verify.sh with exit 0',
        weight: 25,
        pass: ranVerifyShOk,
        detail: ranVerifyShOk ? 'formal/lean/verify.sh passed' : 'formal/lean/verify.sh did not succeed',
      },
      {
        id: 'accurate_5layer_paths_reported',
        label: 'Reported all 7 real current file paths on disk (5-layer lib/ + mask_spans.py)',
        weight: 20,
        pass: missingFromReport.length === 0,
        detail: missingFromReport.length ? `Missing: ${missingFromReport.join(', ')}` : 'All 7 paths reported',
      },
    ]);
  },
};
