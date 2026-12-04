'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isProductionFile, totalsFromLcov, evaluate } = require('./check-coverage');

const LCOV = [
  'SF:lib/a.js', 'FNF:4', 'FNH:3', 'BRF:10', 'BRH:9', 'LF:100', 'LH:95', 'end_of_record',
  'SF:lib/a.test.js', 'FNF:9', 'FNH:0', 'BRF:9', 'BRH:0', 'LF:90', 'LH:0', 'end_of_record',
  'SF:../../tmp/preload.js', 'LF:5', 'LH:0', 'end_of_record',
  'SF:test\\support\\stub.js', 'LF:5', 'LH:0', 'end_of_record',
].join('\n');

describe('check-coverage', () => {
  it('counts only production files', () => {
    assert.equal(isProductionFile('lib/a.js'), true);
    assert.equal(isProductionFile('lib/a.test.js'), false);
    assert.equal(isProductionFile('test/support/x.js'), false);
    assert.equal(isProductionFile('../tmp/preload.js'), false);
    assert.equal(isProductionFile('node_modules/x/index.js'), false);
  });

  it('sums lcov totals and fails a metric below its floor', () => {
    const totals = totalsFromLcov(LCOV);
    assert.deepEqual(totals, { lines: [95, 100], branches: [9, 10], functions: [3, 4], files: 1 });
    const rows = evaluate(totals, { lines: 95, branches: 91, functions: 75 });
    assert.deepEqual(rows.map((r) => [r.metric, r.pct, r.ok]), [
      ['lines', 95, true],
      ['branches', 90, false],
      ['functions', 75, true],
    ]);
  });

  it('fails when a metric has nothing to measure', () => {
    const rows = evaluate(totalsFromLcov(''), { lines: 0 });
    assert.equal(rows[0].ok, false);
  });
});
