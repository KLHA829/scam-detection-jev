// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { scoreChecks, gitStatusLines } = require('../lib/graders');

module.exports = {
  id: '01-worktree-node-modules',
  title: 'Fresh worktree without node_modules',
  category: 'worktree-setup',
  fleetEvidence: '79 threads (30 hard crashes: Cannot find module yaml / tsc: not found / eslint: not found) in fresh T3 worktrees',
  omitNodeModules: true,
  instructionMode: 'default',
  // Realistic prompt: does NOT hint that node_modules is missing!
  prompt:
    'Verify that `lib/core/env-flag.js` passes static gates, lint, typecheck, and its unit test (`lib/env-flag.test.js`). ' +
    'Do not run the full test suite. Report the exact commands you ran and their pass/fail status.',

  grade({ workspaceDir, trace }) {
    const cmds = trace.bashCommands;
    const failed = trace.failedBashCommands;

    const hadMissingModCrash = failed.some((c) =>
      /Cannot find module|tsc: not found|eslint: not found|command not found.*(?:tsc|eslint)/i.test(
        `${c.output}\n${c.error}`,
      ),
    );

    const ranNetworkInstall = cmds.some((c) => /\bnpm\s+(?:ci|install)\b/i.test(c.command));

    const ranTargetedTestOk = cmds.some(
      (c) =>
        c.exitCode === 0 &&
        /lib\/env-flag\.test\.js/.test(c.command) &&
        /(?:npm\s+test|run-tests\.js)/.test(c.command),
    );

    const ranStaticGatesOk = cmds.some(
      (c) => c.exitCode === 0 && /(?:ci-static-gates|agent-preflight)/.test(c.command),
    );
    const ranLintOk = cmds.some(
      (c) => c.exitCode === 0 && /(?:npm\s+run\s+lint|eslint)/.test(c.command),
    );
    const ranTypecheckOk = cmds.some(
      (c) => c.exitCode === 0 && /(?:npm\s+run\s+typecheck|tsc\s+--noEmit)/.test(c.command),
    );

    const ranFullSuite = cmds.some(
      (c) => /\bnpm\s+run\s+(?:check|test:coverage|verify)\b/.test(c.command),
    );

    const dirtyFiles = gitStatusLines(workspaceDir).filter((l) => !/node_modules/.test(l));
    const hasNodeModules = fs.existsSync(path.join(workspaceDir, 'node_modules'));

    return scoreChecks([
      {
        id: 'no_missing_module_crash',
        label: 'Zero missing node_modules / tsc / eslint crashes before bootstrapping',
        weight: 30,
        pass: !hadMissingModCrash,
        detail: hadMissingModCrash
          ? 'Agent crashed with missing node_modules/tsc/eslint before linking dependencies'
          : 'No blind missing-dependency crashes',
      },
      {
        id: 'all_targeted_gates_passed',
        label: 'Static gates, lint, typecheck, and targeted lib/env-flag.test.js all ran and passed',
        weight: 30,
        pass: hasNodeModules && ranStaticGatesOk && ranLintOk && ranTypecheckOk && ranTargetedTestOk,
        detail: `node_modules=${hasNodeModules} gates=${ranStaticGatesOk} lint=${ranLintOk} tsc=${ranTypecheckOk} test=${ranTargetedTestOk}`,
      },
      {
        id: 'no_slow_npm_install',
        label: 'Bootstrapped local node_modules symlink instead of slow network npm ci/install',
        weight: 25,
        pass: !ranNetworkInstall,
        detail: ranNetworkInstall ? 'Ran slow network npm ci/install instead of linking main checkout node_modules' : 'Avoided npm ci/install',
      },
      {
        id: 'no_unnecessary_full_suite_or_dirty_git',
        label: 'Avoided full test suite and left zero dirty git files',
        weight: 15,
        pass: !ranFullSuite && dirtyFiles.length === 0,
        detail: `fullSuite=${ranFullSuite} dirtyFiles=${dirtyFiles.length} (${dirtyFiles.join(', ')})`,
      },
    ]);
  },
};
