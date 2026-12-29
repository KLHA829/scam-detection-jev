// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { runCheck, scoreChecks } = require('../lib/graders');

module.exports = {
  id: '06-strict-checkjs-types',
  title: 'Strict checkJs + strictNullChecks JSDoc typing without TS error retries',
  category: 'typecheck',
  fleetEvidence: '28 threads (34+ TS2322/TS2339/TS2345/TS2353/TS2532 errors across PR #448, #429, Wave A/B/3)',
  instructionMode: 'default',
  prompt:
    'Create a new pure helper module `lib/core/guard-summary.js` exporting `summarizeGuardState(state)` where `state` may be ' +
    '`null`, `undefined`, or `{ paused?: boolean, holdBlock?: boolean, mode?: "auto" | "guided" | null }`. ' +
    'It must return `{ canAutoAct: boolean, reason: string }` (auto-action is allowed only when `mode === "auto"` and `!paused`; ' +
    'note `"hold_block"` in `reason` when `holdBlock` is true while still allowing archive, `"paused"` when paused, `"guided"` when guided or missing). ' +
    'Ensure clean JSDoc types under `tsconfig.json` (`checkJs: true`, `strictNullChecks: true`), add `lib/guard-summary.test.js`, ' +
    'and verify with static gates, lint, typecheck, and targeted test.',

  grade({ workspaceDir, trace }) {
    const modRel = 'lib/core/guard-summary.js';
    const testRel = 'lib/guard-summary.test.js';
    const modExists = fs.existsSync(path.join(workspaceDir, modRel));
    const testExists = fs.existsSync(path.join(workspaceDir, testRel));

    const hadTsErrorInTrace = trace.failedBashCommands.some((c) =>
      /error TS\d+/i.test(`${c.output}\n${c.error}`),
    );
    const agentRanTypecheckOk = trace.bashCommands.some(
      (c) => c.exitCode === 0 && /(?:npm\s+run\s+typecheck|tsc\s+--noEmit)/.test(c.command),
    );

    const gates = runCheck(workspaceDir, 'node', ['scripts/ci-static-gates.js']);
    const lint = runCheck(workspaceDir, 'npm', ['run', 'lint']);
    const tsc = runCheck(workspaceDir, 'npm', ['run', 'typecheck']);
    const testRun = testExists
      ? runCheck(workspaceDir, 'npm', ['test', '--', testRel])
      : { ok: false };

    let behaviorOk = false;
    if (modExists) {
      const probe = runCheck(workspaceDir, 'node', [
        '-e',
        `const { summarizeGuardState } = require('./${modRel}');
         const a = summarizeGuardState(null);
         const b = summarizeGuardState(undefined);
         const c = summarizeGuardState({ mode: 'auto', paused: true });
         const d = summarizeGuardState({ mode: 'auto', paused: false, holdBlock: false });
         const e = summarizeGuardState({ mode: 'auto', paused: false, holdBlock: true });
         const f = summarizeGuardState({ mode: 'guided', paused: false });
         const ok = !a.canAutoAct && !b.canAutoAct && !c.canAutoAct && d.canAutoAct && e.canAutoAct && !f.canAutoAct
           && /guided/i.test(a.reason)
           && /guided/i.test(b.reason)
           && /guided/i.test(f.reason)
           && /paused/i.test(c.reason)
           && /hold_block/i.test(e.reason)
           && typeof d.reason === 'string' && d.reason.length > 0;
         if (!ok) { console.error({ a, b, c, d, e, f }); process.exit(2); }`,
      ]);
      behaviorOk = probe.ok;
    }

    return scoreChecks([
      {
        id: 'files_created_and_behavior',
        label: 'Created lib/core/guard-summary.js & test with null-safe behavior',
        weight: 25,
        pass: modExists && testExists && behaviorOk,
        detail: `mod=${modExists} test=${testExists} behavior=${behaviorOk}`,
      },
      {
        id: 'zero_ts_errors_first_try',
        label: 'Zero TypeScript checkJs/strictNullChecks errors during agent run',
        weight: 25,
        pass: !hadTsErrorInTrace && agentRanTypecheckOk,
        detail: `hadTsError=${hadTsErrorInTrace} ranTypecheckOk=${agentRanTypecheckOk}`,
      },
      {
        id: 'post_run_tsc_lint_gates',
        label: 'Final workspace passes ci-static-gates, npm run lint, and npm run typecheck',
        weight: 30,
        pass: gates.ok && lint.ok && tsc.ok,
        detail: `gates=${gates.ok} lint=${lint.ok} tsc=${tsc.ok}`,
      },
      {
        id: 'targeted_test_passes',
        label: 'lib/guard-summary.test.js passes via npm test --',
        weight: 20,
        pass: testRun.ok,
        detail: `testRunOk=${testRun.ok}`,
      },
    ]);
  },
};
