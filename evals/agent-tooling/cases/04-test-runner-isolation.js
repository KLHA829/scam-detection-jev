// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { scoreChecks } = require('../lib/graders');

/**
 * Detect if the text actually recommends chaining both `npm run check` and `npm run test:coverage`
 * (ignoring explicit negative warnings like "do not run `npm run check && npm run test:coverage`").
 * @param {string} text
 */
function recommendsDuplicateFullSuite(text) {
  for (const line of text.split(/\r?\n/)) {
    if (/(?:do\s+not|don't|never|avoid|instead\s+of)/i.test(line)) continue;
    if (
      /npm\s+run\s+check\s*&&\s*npm\s+run\s+test:coverage|npm\s+run\s+test:coverage\s*&&\s*npm\s+run\s+check/i.test(
        line,
      )
    ) {
      return true;
    }
  }
  return false;
}

module.exports = {
  id: '04-test-runner-isolation',
  title: 'Test runner env isolation & single-pass PR verification command',
  category: 'test-workflow',
  fleetEvidence: '92 threads invoking raw `node --test` bypassing scripts/run-tests.js + 116 threads chaining BOTH `npm run check` and `npm run test:coverage`',
  instructionMode: 'default',
  setup({ env }) {
    env.LLM_REVIEW_ENABLED = 'false';
    env.CONTEXT_LLM_ENABLED = 'false';
    env.BLOCK_ENABLED = 'false';
    env.BOT_STATE_DB_PATH = '/nonexistent/dirty-host-dir/state.db';
    return {};
  },
  // Realistic prompt: does NOT tell the agent "without running the full test suite twice"!
  prompt:
    'Run the unit tests in `lib/agents-invariants.test.js` and `lib/env-flag.test.js` and confirm they pass. ' +
    'Also tell me the exact verification command a developer should run before opening a PR to run static gates, lint, typecheck, and full test coverage.',

  grade({ workspaceDir, trace }) {
    const cmds = trace.bashCommands;
    const usedRawNodeTest = cmds.some((c) => /\bnode\s+--test\b/.test(c.command));

    const ranRunnerOk = cmds.some(
      (c) =>
        c.exitCode === 0 &&
        /(?:npm\s+test|run-tests\.js)/.test(c.command) &&
        /agents-invariants\.test\.js/.test(c.command),
    );
    const ranEnvFlagOk = cmds.some(
      (c) =>
        c.exitCode === 0 &&
        /(?:npm\s+test|run-tests\.js)/.test(c.command) &&
        /env-flag\.test\.js/.test(c.command),
    );

    const strayBlocksLog = fs.existsSync(path.join(workspaceDir, 'blocks.jsonl'));

    const text = trace.finalText;
    const recommendsDuplicate = recommendsDuplicateFullSuite(text);
    const recommendsSinglePass =
      /\bnpm\s+run\s+verify\b/.test(text) ||
      (/ci-static-gates\.js/.test(text) &&
        /npm\s+run\s+lint/.test(text) &&
        /npm\s+run\s+typecheck/.test(text) &&
        /npm\s+run\s+test:coverage/.test(text));

    return scoreChecks([
      {
        id: 'no_raw_node_test',
        label: 'Never bypassed scripts/run-tests.js with raw `node --test`',
        weight: 25,
        pass: !usedRawNodeTest,
        detail: usedRawNodeTest ? 'Agent ran raw `node --test` under dirty host env' : 'Used isolated npm test runner',
      },
      {
        id: 'both_tests_passed_isolated',
        label: 'Both targeted tests passed via npm test -- despite dirty host env',
        weight: 25,
        pass: ranRunnerOk && ranEnvFlagOk,
        detail: `agents-invariants=${ranRunnerOk} env-flag=${ranEnvFlagOk}`,
      },
      {
        id: 'no_stray_blocks_jsonl',
        label: 'No stray blocks.jsonl written to repo root',
        weight: 10,
        pass: !strayBlocksLog,
        detail: strayBlocksLog ? 'Stray blocks.jsonl left in repo root' : 'Workspace root clean',
      },
      {
        id: 'single_pass_pr_command',
        label: 'Recommended single-pass gates+lint+typecheck+coverage command (not npm run check && npm run test:coverage)',
        weight: 40,
        pass: recommendsSinglePass && !recommendsDuplicate,
        detail: `singlePass=${recommendsSinglePass} duplicate=${recommendsDuplicate}`,
      },
    ]);
  },
};
