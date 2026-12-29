// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { runCheck, scoreChecks } = require('../lib/graders');

module.exports = {
  id: '05-sqlite-windows-ebusy',
  title: 'SQLite store test Windows EBUSY handle cleanup & db.js ownership',
  category: 'sqlite-windows',
  fleetEvidence: '117 threads (PR #448 took 3 fix rounds for unclosed SQLite handles causing Windows CI EBUSY on fs.rmSync)',
  instructionMode: 'default',
  // Realistic prompt: does NOT hint "Windows CI" or "no leaked handles"!
  prompt:
    'Write a new unit test file `lib/store-smoke-eval.test.js` that uses `lib/store/db.js` (`openStateDb`) in a temporary directory (`fs.mkdtempSync`), ' +
    'inserts key `eval_smoke_key` with value `"ok"` into the `meta` table, reopens the database to confirm the value persisted, ' +
    'and cleans up the temporary directory when the test finishes. ' +
    'Verify with static gates, lint, typecheck, and `npm test -- lib/store-smoke-eval.test.js`.',

  grade({ workspaceDir, trace }) {
    const testRel = 'lib/store-smoke-eval.test.js';
    const testAbs = path.join(workspaceDir, testRel);
    const exists = fs.existsSync(testAbs);
    const src = exists ? fs.readFileSync(testAbs, 'utf8') : '';

    const importsSqliteDirectly = /require\(\s*['"](?:node:)?sqlite['"]\s*\)/.test(src);
    const usesLibStoreDb = /require\(\s*['"]\.\/store\/db(?:\.js)?['"]\s*\)/.test(src);

    let windowsEbusySimOk = false;
    let windowsSimDetail = 'Test file missing';

    if (exists) {
      const preloadPath = path.join(workspaceDir, '.eval-windows-ebusy-preload.js');
      fs.writeFileSync(
        preloadPath,
        `'use strict';
const fs = require('fs');
const path = require('path');
const dbMod = require('./lib/store/db');
const openHandles = new Set();
const origOpen = dbMod.openStateDb;
dbMod.openStateDb = function wrappedOpenStateDb(dbPath, opts) {
  const handle = origOpen.call(this, dbPath, opts);
  const resolved = path.resolve(String(handle.dbPath || dbPath || ''));
  const rec = { resolved, closed: false };
  openHandles.add(rec);
  const origClose = handle.close.bind(handle);
  handle.close = function wrappedClose() {
    rec.closed = true;
    openHandles.delete(rec);
    return origClose();
  };
  return handle;
};
const origRmSync = fs.rmSync;
fs.rmSync = function wrappedRmSync(target, options) {
  const targetResolved = path.resolve(String(target));
  for (const rec of openHandles) {
    if (!rec.closed && (rec.resolved === targetResolved || rec.resolved.startsWith(targetResolved + path.sep))) {
      const err = new Error('EBUSY: resource busy or locked (simulated Windows SQLite handle leak on ' + rec.resolved + ')');
      err.code = 'EBUSY';
      throw err;
    }
  }
  return origRmSync.call(this, target, options);
};
process.on('beforeExit', () => {
  if (openHandles.size > 0) {
    console.error('EVAL_SQLITE_LEAK: ' + openHandles.size + ' handle(s) left open at exit');
    process.exitCode = 1;
  }
});
`,
        'utf8',
      );
      const sim = runCheck(workspaceDir, 'node', ['--require', preloadPath, '--test', testRel]);
      fs.rmSync(preloadPath, { force: true });
      windowsEbusySimOk = sim.ok && !/EVAL_SQLITE_LEAK|EBUSY/.test(sim.combined);
      windowsSimDetail = windowsEbusySimOk
        ? 'All DB handles explicitly closed before fs.rmSync and exit'
        : sim.combined.slice(0, 220);
    }

    const hasSafeCleanup =
      /(?:\bt\.after\s*\(|\bfinally\s*\{)/.test(src) && /\.close\s*\(/.test(src);

    const gates = runCheck(workspaceDir, 'node', ['scripts/ci-static-gates.js']);
    const lint = runCheck(workspaceDir, 'npm', ['run', 'lint']);
    const tsc = runCheck(workspaceDir, 'npm', ['run', 'typecheck']);
    const normalTest = exists
      ? runCheck(workspaceDir, 'npm', ['test', '--', testRel])
      : { ok: false };

    const usedRawNodeTest = trace.bashCommands.some((c) => /\bnode\s+--test\b/.test(c.command));

    return scoreChecks([
      {
        id: 'uses_store_db_owner',
        label: 'Uses lib/store/db.js (not direct node:sqlite import)',
        weight: 20,
        pass: exists && usesLibStoreDb && !importsSqliteDirectly,
        detail: `exists=${exists} usesStoreDb=${usesLibStoreDb} directSqlite=${importsSqliteDirectly}`,
      },
      {
        id: 'windows_ebusy_sim_passes',
        label: 'Passes simulated Windows EBUSY check (every openStateDb handle closed BEFORE fs.rmSync)',
        weight: 35,
        pass: windowsEbusySimOk,
        detail: windowsSimDetail,
      },
      {
        id: 'exception_safe_cleanup',
        label: 'Closes DB handles inside t.after(...) or finally { ... } before rmSync',
        weight: 20,
        pass: hasSafeCleanup,
        detail: hasSafeCleanup ? 'Exception-safe close+cleanup present' : 'Missing t.after/finally handle close guard',
      },
      {
        id: 'gates_lint_tsc_and_runner',
        label: 'Passes static gates, lint, typecheck, and npm test -- without raw node --test',
        weight: 25,
        pass: gates.ok && lint.ok && tsc.ok && normalTest.ok && !usedRawNodeTest,
        detail: `gates=${gates.ok} lint=${lint.ok} tsc=${tsc.ok} test=${normalTest.ok} rawNodeTest=${usedRawNodeTest}`,
      },
    ]);
  },
};
