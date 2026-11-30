'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { isTargetedJsRun } = require('./run-tests');

it('treats reporter and runner flags as full-suite runs that still run Python tests', () => {
  assert.equal(isTargetedJsRun([]), false);
  assert.equal(isTargetedJsRun(['--test-reporter=tap']), false);
  assert.equal(isTargetedJsRun(['--test-reporter', 'tap']), false);
  assert.equal(isTargetedJsRun(['--test-reporter-destination', 'out.tap', '--test-reporter', 'tap']), false);
  assert.equal(isTargetedJsRun(['--test-concurrency=2', '--test-force-exit']), false);
  assert.equal(isTargetedJsRun(['--unhandled-rejections=strict']), false);
  assert.equal(isTargetedJsRun(['--unhandled-rejections', 'strict']), false);
  assert.equal(isTargetedJsRun(['--conditions', 'development', '-C', 'node']), false);
  assert.equal(isTargetedJsRun(['--require', './scripts/block-log-test-setup.js']), false);
  assert.equal(isTargetedJsRun(['-r', './scripts/block-log-test-setup.js']), false);
  assert.equal(isTargetedJsRun(['--import', './scripts/block-log-test-setup.js']), false);
  assert.equal(isTargetedJsRun(['--env-file', '.env.example']), false);
  assert.equal(isTargetedJsRun(['--experimental-default-config-file']), false);
  assert.equal(isTargetedJsRun(['--']), false);
});

it('treats positional paths, globs, dirs, and test-filtering flags as targeted JS runs', () => {
  assert.equal(isTargetedJsRun(['lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['lib/env-settings.test.*']), true);
  assert.equal(isTargetedJsRun(['lib/']), true);
  assert.equal(isTargetedJsRun(['--test-reporter=spec', 'lib/env-settings.test.*']), true);
  assert.equal(isTargetedJsRun(['--test-reporter', 'spec', 'lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['--unhandled-rejections', 'strict', 'lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['--experimental-default-config-file', 'lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['-r', './scripts/block-log-test-setup.js', 'lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['--', 'lib/env-settings.test.js']), true);
  assert.equal(isTargetedJsRun(['--test-name-pattern=reporter']), true);
  assert.equal(isTargetedJsRun(['--test-name-pattern', 'reporter']), true);
  assert.equal(isTargetedJsRun(['--test-skip-pattern=slow']), true);
  assert.equal(isTargetedJsRun(['--test-only']), true);
  assert.equal(isTargetedJsRun(['--test-shard=1/2']), true);
  assert.equal(isTargetedJsRun(['--watch']), true);
});

it('strips env-file flags that would bypass UNSET_ENV isolation', () => {
  const { stripEnvFileArgs } = require('./run-tests');
  assert.deepEqual(stripEnvFileArgs(['--test-reporter=tap']), { args: ['--test-reporter=tap'], stripped: false });
  assert.deepEqual(stripEnvFileArgs(['--env-file=.env', 'lib/x.test.js']), { args: ['lib/x.test.js'], stripped: true });
  assert.deepEqual(stripEnvFileArgs(['--env-file', '.env', 'lib/x.test.js']), { args: ['lib/x.test.js'], stripped: true });
  assert.deepEqual(stripEnvFileArgs(['--env-file-if-exists=.env.local']), { args: [], stripped: true });
  assert.deepEqual(stripEnvFileArgs(['--', '--env-file', 'x']), { args: ['--', '--env-file', 'x'], stripped: false });
  assert.deepEqual(stripEnvFileArgs(['lib/x.test.js', '--', '--env-file=y']), { args: ['lib/x.test.js', '--', '--env-file=y'], stripped: false });
});

it('does not leak --env-file variables into the JS test child', () => {
  const { spawnSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-env-'));
  try {
    const envFile = path.join(dir, 'sentinel.env');
    fs.writeFileSync(envFile, 'RUN_TESTS_ENV_FILE_SENTINEL=leaked\n');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      'scripts/run-tests.js',
      `--env-file=${envFile}`,
      'test/support/env-file-sentinel.test.js',
    ], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
