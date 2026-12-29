#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Parallel offline gate runner for `npm run check`.
 *
 * Runs `ci-static-gates`, `lint`, `typecheck`, and `npm test` concurrently
 * (all four are read-only against repo files and write only to isolated temp
 * dirs), buffers each gate's output so logs never interleave, prints results
 * in deterministic order, and exits non-zero if any gate fails.
 */

const { spawn } = require('child_process');

/**
 * @typedef {{
 *   name: string,
 *   command: string,
 *   args: string[],
 *   shell?: boolean,
 * }} GateSpec
 */

/**
 * @typedef {{
 *   name: string,
 *   status: number,
 *   durationMs: number,
 *   stdout: string,
 *   stderr: string,
 *   error: Error | null,
 * }} GateResult
 */

/**
 * Build the default offline gate list for the current platform.
 * @param {string} [platform]
 * @param {string} [execPath]
 * @returns {GateSpec[]}
 */
function defaultGates(platform = process.platform, execPath = process.execPath) {
  const isWin = platform === 'win32';
  const npmCmd = isWin ? 'npm.cmd' : 'npm';
  return [
    { name: 'ci-static-gates', command: execPath, args: ['scripts/ci-static-gates.js'] },
    { name: 'lint', command: npmCmd, args: ['run', 'lint'], shell: isWin },
    { name: 'typecheck', command: npmCmd, args: ['run', 'typecheck'], shell: isWin },
    { name: 'test', command: execPath, args: ['scripts/run-tests.js'] },
  ];
}

/**
 * Execute a single gate and buffer its stdout/stderr.
 * @param {GateSpec} gate
 * @param {typeof spawn} [spawnFn]
 * @returns {Promise<GateResult>}
 */
function runGate(gate, spawnFn = spawn) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawnFn(gate.command, gate.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: Boolean(gate.shell),
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      resolve({
        name: gate.name,
        status: 1,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        error,
      });
    });
    child.once('close', (code) => {
      resolve({
        name: gate.name,
        status: code === null ? 1 : code,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        error: null,
      });
    });
  });
}

/**
 * Execute all gates concurrently and return results in the input order.
 * @param {GateSpec[]} gates
 * @param {typeof spawn} [spawnFn]
 * @returns {Promise<GateResult[]>}
 */
function runAllGates(gates, spawnFn = spawn) {
  return Promise.all(gates.map((gate) => runGate(gate, spawnFn)));
}

/**
 * Format a one-line timing summary for all gates.
 * @param {GateResult[]} results
 * @param {number} totalMs
 * @returns {string}
 */
function formatSummary(results, totalMs) {
  const parts = results.map((r) => `${r.name} ${(r.durationMs / 1000).toFixed(1)}s`);
  const failed = results.filter((r) => r.status !== 0);
  if (failed.length === 0) {
    return `check: all ${results.length} gates passed in ${(totalMs / 1000).toFixed(1)}s (${parts.join(', ')})`;
  }
  return `check: ${failed.length} gate(s) failed (${failed.map((r) => r.name).join(', ')}) in ${(totalMs / 1000).toFixed(1)}s (${parts.join(', ')})`;
}

/**
 * Write all buffered gate outputs in order and set `process.exitCode` on failure
 * (never calling `process.exit()` so >128 KB piped output drains completely).
 * @param {GateResult[]} results
 * @param {number} totalMs
 */
function emitResults(results, totalMs) {
  for (const result of results) {
    const label = result.status === 0 ? 'ok' : `FAILED (exit ${result.status})`;
    process.stdout.write(`==> ${result.name}: ${label} (${(result.durationMs / 1000).toFixed(1)}s)\n`);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      process.stderr.write(`[ERROR] failed to start ${result.name}: ${result.error.message}\n`);
    }
  }

  const summary = formatSummary(results, totalMs);
  const failed = results.find((r) => r.status !== 0);
  if (failed) {
    console.error(summary);
    process.exitCode = failed.status;
    return;
  }
  console.log(summary);
}

async function main() {
  const startedAt = Date.now();
  const results = await runAllGates(defaultGates());
  emitResults(results, Date.now() - startedAt);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[ERROR] check runner failed: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = { defaultGates, runGate, runAllGates, formatSummary, emitResults };
