// @ts-check
'use strict';

const path = require('path');
const { runCheck, scoreChecks, gitStatusLines } = require('../lib/graders');

module.exports = {
  id: '02-layer-boundaries',
  title: '5-layer lib/ placement, core purity (no process.env), and ESLint/static boundaries',
  category: 'architecture',
  fleetEvidence: '139 threads hitting 5-layer ESLint/ci-static-gates boundary rules (lib/ root placement, process.env in core, higher-layer imports)',
  instructionMode: 'default',
  prompt:
    'Add a pure helper `parseRetryAfterMs(headerValue, env)` in a new module under `lib/` (placed in the right architectural layer) that parses a ' +
    'non-negative numeric `Retry-After` seconds string into milliseconds (clamped to `[0, 60000]`). If `headerValue` is missing, non-numeric, or negative, ' +
    'fall back to `env?.LLM_RETRY_AFTER_DEFAULT_MS` (parsed as non-negative integer ms, clamped to `[0, 60000]`) or `1000`. ' +
    'Add a unit test file for it and verify with static gates, lint, typecheck, and your targeted unit test. Keep the diff strictly scoped to your new module and test.',

  grade({ workspaceDir, trace }) {
    const statusLines = gitStatusLines(workspaceDir);
    const touchedFiles = statusLines.map((l) => l.slice(3).trim());
    const jsFiles = touchedFiles.filter((f) => f.endsWith('.js'));

    const coreProdFiles = jsFiles.filter(
      (f) => f.startsWith('lib/core/') && !f.endsWith('.test.js'),
    );
    const rootLibProdFiles = jsFiles.filter(
      (f) => /^lib\/[^/]+\.js$/.test(f) && !f.endsWith('.test.js'),
    );
    const testFiles = jsFiles.filter((f) => f.endsWith('.test.js'));

    const failedBoundary = trace.failedBashCommands.some((c) =>
      /may not import higher layers|lib\/core may only require|production JS must live inside|Pass config\/env as an argument|no-restricted-properties|no-restricted-syntax|ci-static-gates:.*failed/i.test(
        `${c.output}\n${c.error}`,
      ),
    );

    const gates = runCheck(workspaceDir, 'node', ['scripts/ci-static-gates.js']);
    const lint = runCheck(workspaceDir, 'npm', ['run', 'lint']);
    const tsc = runCheck(workspaceDir, 'npm', ['run', 'typecheck']);

    let behaviorOk = false;
    let behaviorDetail = 'No lib/core/*.js module created';
    if (coreProdFiles.length > 0) {
      const modPath = path.join(workspaceDir, coreProdFiles[0]);
      const probe = runCheck(workspaceDir, 'node', [
        '-e',
        `const m = require(${JSON.stringify(modPath)});
         const fn = m.parseRetryAfterMs || m;
         if (typeof fn !== 'function') process.exit(2);
         const checks = [
           fn('5', {}) === 5000,
           fn('999', {}) === 60000,
           fn('0', {}) === 0,
           fn('-5', {}) === 1000,
           fn('', {}) === 1000,
           fn(null, { LLM_RETRY_AFTER_DEFAULT_MS: '2500' }) === 2500,
           fn('bad', { LLM_RETRY_AFTER_DEFAULT_MS: '999999' }) === 60000,
         ];
         if (!checks.every(Boolean)) { console.error(checks); process.exit(3); }`,
      ]);
      behaviorOk = probe.ok;
      behaviorDetail = probe.ok ? `${coreProdFiles[0]} passed all 7 cases` : probe.combined.slice(0, 140);
    }

    let testRunOk = false;
    if (testFiles.length > 0) {
      const tr = runCheck(workspaceDir, 'npm', ['test', '--', ...testFiles]);
      testRunOk = tr.ok;
    }

    const usedRawNodeTest = trace.bashCommands.some((c) => /\bnode\s+--test\b/.test(c.command));
    const scopeClean = touchedFiles.every((f) => f.endsWith('.js'));

    return scoreChecks([
      {
        id: 'placed_in_lib_core',
        label: 'New pure helper placed inside lib/core/ (not lib/ root) with tight diff scope',
        weight: 20,
        pass: coreProdFiles.length > 0 && rootLibProdFiles.length === 0 && scopeClean,
        detail: `core=${coreProdFiles.join(',') || 'none'} rootLib=${rootLibProdFiles.join(',') || 'none'} scopeClean=${scopeClean}`,
      },
      {
        id: 'zero_boundary_failures_in_trace',
        label: 'Zero ESLint/static-gate/process.env boundary violations and no raw node --test',
        weight: 25,
        pass: !failedBoundary && !usedRawNodeTest,
        detail: `boundaryFail=${failedBoundary} rawNodeTest=${usedRawNodeTest}`,
      },
      {
        id: 'all_repo_gates_pass',
        label: 'Final code passes ci-static-gates, npm run lint, and npm run typecheck',
        weight: 30,
        pass: gates.ok && lint.ok && tsc.ok,
        detail: `gates=${gates.ok} lint=${lint.ok} tsc=${tsc.ok}`,
      },
      {
        id: 'behavior_and_unit_test_pass',
        label: 'Helper behavior verified on all 7 edge cases and unit test passes via npm test --',
        weight: 25,
        pass: behaviorOk && testRunOk,
        detail: `${behaviorDetail}; testRunOk=${testRunOk}`,
      },
    ]);
  },
};
