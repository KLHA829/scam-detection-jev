#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Cross-platform `npm test` launcher (JS test runner + Python unittest runner).
 * Replaces inline POSIX `LLM_REVIEW_COOLDOWN_MS=0 ...` so Windows PowerShell/cmd
 * and Linux/macOS run the exact same command.
 */

const { spawnSync } = require('child_process');

const UNSET_ENV = [
  'BLOCK_ENABLED',
  'HEURISTIC_ENABLED',
  'OPERATOR_MODE',
  'CONTEXT_LLM_ENABLED',
  'LLM_REVIEW_ENABLED',
  'MALICIOUS_HOSTS_PATH',
  'BOT_CONTACT_NAMES_PATH',
  'USER_RESTORED_CHATS_PATH',
  'WA_TRANSPORT',
  'WA_BRIDGE_URL',
  'WA_BRIDGE_TOKEN',
  'WA_BRIDGE_AUTO_START',
  'WA_BRIDGE_BIN',
  'WA_BRIDGE_TIMEOUT_MS',
  'WA_BRIDGE_DB_PATH',
  'WA_BRIDGE_CURSOR_PATH',
  // Prevent a parent `node --test` context leaking into the child runner.
  'NODE_TEST_CONTEXT',
];

const TARGETING_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-only',
  '--test-shard',
  '--test-rerun-failures',
  '--experimental-test-tag-filter',
  '--watch',
]);

const VALUE_FLAGS = new Set([
  '-C',
  '-e',
  '-r',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--eval',
  '--experimental-config-file',
  '--experimental-loader',
  '--experimental-package-map',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--network-family-autoselection-attempt-timeout',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--require',
  '--run',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
]);

const ENV_FILE_FLAGS = new Set(['--env-file', '--env-file-if-exists']);

/**
 * Node's `--env-file` would reload variables that UNSET_ENV just cleared,
 * bypassing test isolation, so these flags are dropped from the forwarded args.
 * Everything after a `--` terminator is positional and left untouched.
 * @param {string[]} cliArgs
 * @returns {{ args: string[], stripped: boolean }}
 */
function stripEnvFileArgs(cliArgs) {
  const args = [];
  let stripped = false;
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === '--') {
      args.push(arg, ...cliArgs.slice(i + 1));
      break;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (ENV_FILE_FLAGS.has(flag)) {
      stripped = true;
      if (eq === -1) i += 1;
      continue;
    }
    args.push(arg);
  }
  return { args, stripped };
}

/**
 * Return true when CLI arguments narrow which JS tests execute (positional
 * file/glob/dir arguments or test-filtering flags), as opposed to runner/reporter
 * flags like `--test-reporter=tap` that still run the full JS suite.
 * @param {string[]} cliArgs
 * @returns {boolean}
 */
function isTargetedJsRun(cliArgs) {
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === '--') {
      return i + 1 < cliArgs.length;
    }
    if (!arg.startsWith('-')) {
      return true;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (TARGETING_FLAGS.has(flag)) {
      return true;
    }
    if (eq === -1 && VALUE_FLAGS.has(flag) && i + 1 < cliArgs.length) {
      i += 1;
    }
  }
  return false;
}

function main() {
  const env = { ...process.env, LLM_REVIEW_COOLDOWN_MS: '0' };
  for (const key of UNSET_ENV) delete env[key];

  const { args: cliArgs, stripped: envFileStripped } = stripEnvFileArgs(process.argv.slice(2));
  if (envFileStripped) {
    console.error('[INFO] ignoring --env-file/--env-file-if-exists: test env isolation clears those variables');
  }

  const jsRun = spawnSync(
    process.execPath,
    ['--require', './scripts/block-log-test-setup.js', '--test', ...cliArgs],
    { stdio: 'inherit', env }
  );
  if (jsRun.error) {
    console.error(`[ERROR] failed to run JS tests: ${jsRun.error.message}`);
    process.exit(1);
  }
  if (jsRun.status !== 0) {
    process.exit(jsRun.status === null ? 1 : jsRun.status);
  }
  if (isTargetedJsRun(cliArgs)) {
    process.exit(0);
  }

  const pyRun = spawnSync(process.execPath, ['scripts/run-py-tests.js'], {
    stdio: 'inherit',
    env,
  });
  if (pyRun.error) {
    console.error(`[ERROR] failed to run Python tests: ${pyRun.error.message}`);
    process.exit(1);
  }

  process.exit(pyRun.status === null ? 1 : pyRun.status);
}

if (require.main === module) {
  main();
}

module.exports = { isTargetedJsRun, stripEnvFileArgs };
