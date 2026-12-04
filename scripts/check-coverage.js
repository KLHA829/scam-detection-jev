#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Fails when JS coverage in an lcov report drops below the committed floors.
 * Node 20's test runner has no `--test-coverage-*` thresholds, so this script
 * runs `scripts/run-tests.js` with lcov output and enforces the floors itself.
 * `--report <file>` checks an existing lcov file without running tests.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LCOV_PATH = path.join('coverage', 'lcov.info');

// About 1 point under measured totals (run-to-run noise is ~0.3); raise as coverage rises.
const FLOORS = { lines: 92, branches: 85, functions: 93 };

/**
 * @param {string} file repo-relative POSIX path
 * @returns {boolean}
 */
function isProductionFile(file) {
  if (file.startsWith('../') || path.isAbsolute(file)) return false;
  if (file.startsWith('node_modules/') || file.startsWith('test/')) return false;
  return !file.endsWith('.test.js');
}

/**
 * @param {string} lcov
 * @returns {{ lines: number[], branches: number[], functions: number[], files: number }}
 */
function totalsFromLcov(lcov) {
  const totals = { lines: [0, 0], branches: [0, 0], functions: [0, 0], files: 0 };
  let include = false;
  for (const raw of lcov.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      include = isProductionFile(line.slice(3).replace(/\\/g, '/'));
      if (include) totals.files += 1;
      continue;
    }
    if (!include) continue;
    const [key, value] = line.split(':');
    const n = Number(value);
    if (key === 'LH') totals.lines[0] += n;
    else if (key === 'LF') totals.lines[1] += n;
    else if (key === 'BRH') totals.branches[0] += n;
    else if (key === 'BRF') totals.branches[1] += n;
    else if (key === 'FNH') totals.functions[0] += n;
    else if (key === 'FNF') totals.functions[1] += n;
  }
  return totals;
}

/**
 * @param {ReturnType<typeof totalsFromLcov>} totals
 * @param {Record<string, number>} floors
 * @returns {{ metric: string, pct: number, floor: number, ok: boolean }[]}
 */
function evaluate(totals, floors) {
  return Object.entries(floors).map(([metric, floor]) => {
    const [hit, found] = /** @type {number[]} */ (totals[/** @type {'lines'|'branches'|'functions'} */ (metric)]);
    const pct = found === 0 ? 0 : Math.floor((hit / found) * 10000) / 100;
    return { metric, pct, floor, ok: found > 0 && pct >= floor };
  });
}

function runTestsWithCoverage() {
  fs.mkdirSync(path.dirname(LCOV_PATH), { recursive: true });
  fs.rmSync(LCOV_PATH, { force: true });
  const run = spawnSync(
    process.execPath,
    [
      'scripts/run-tests.js',
      '--experimental-test-coverage',
      '--test-reporter=dot',
      '--test-reporter-destination=stdout',
      '--test-reporter=lcov',
      `--test-reporter-destination=${LCOV_PATH}`,
    ],
    { stdio: 'inherit' }
  );
  if (run.error) {
    console.error(`[ERROR] failed to run tests: ${run.error.message}`);
    process.exit(1);
  }
  if (run.status !== 0) process.exit(run.status === null ? 1 : run.status);
  return LCOV_PATH;
}

function main() {
  const reportIndex = process.argv.indexOf('--report');
  const file = reportIndex === -1 ? runTestsWithCoverage() : process.argv[reportIndex + 1];
  if (!file || !fs.existsSync(file)) {
    console.error(`[ERROR] coverage report not found: ${file}`);
    process.exit(1);
  }
  const totals = totalsFromLcov(fs.readFileSync(file, 'utf8'));
  const rows = evaluate(totals, FLOORS);
  console.log(`coverage: ${totals.files} production files`);
  for (const row of rows) {
    console.log(`  ${row.ok ? 'ok ' : 'LOW'} ${row.metric.padEnd(9)} ${row.pct.toFixed(2)}% (floor ${row.floor}%)`);
  }
  if (rows.some((row) => !row.ok)) {
    console.error('[ERROR] coverage fell below the floor; add tests for the new code');
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { FLOORS, isProductionFile, totalsFromLcov, evaluate };
