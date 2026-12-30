'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-env-'));
  try {
    const envFile = path.join(dir, 'sentinel.env');
    fs.writeFileSync(envFile, 'RUN_TESTS_ENV_FILE_SENTINEL=leaked\n');
    const sentinelTest = path.join(dir, 'sentinel.test.js');
    fs.writeFileSync(
      sentinelTest,
      "const { it } = require('node:test');\nconst assert = require('node:assert/strict');\nit('stays unset', () => { assert.equal(process.env.RUN_TESTS_ENV_FILE_SENTINEL, undefined); });\n",
    );
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      'scripts/run-tests.js',
      `--env-file=${envFile}`,
      sentinelTest,
    ], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('collects positional selectors while skipping only value-taking flag values', () => {
  const { positionalArgs } = require('./run-tests');
  assert.deepEqual(positionalArgs(['lib/a.test.js', '--test-reporter', 'tap']), ['lib/a.test.js']);
  assert.deepEqual(positionalArgs(['--unhandled-rejections', 'strict', 'lib/b.test.js']), ['lib/b.test.js']);
  assert.deepEqual(positionalArgs(['--test-name-pattern', 'reporter']), []);
  assert.deepEqual(positionalArgs(['--test-rerun-failures', 'rerun.json']), []);
  assert.deepEqual(positionalArgs(['--test-rerun-failures', 'rerun.json', 'lib/f.test.js']), ['lib/f.test.js']);
  assert.deepEqual(positionalArgs(['--test-only', 'lib/c.test.js']), ['lib/c.test.js']);
  assert.deepEqual(positionalArgs(['--watch', 'lib/c.test.js']), ['lib/c.test.js']);
  assert.deepEqual(positionalArgs(['--test-shard', '1/2', 'lib/e.test.js']), ['lib/e.test.js']);
  assert.deepEqual(
    positionalArgs(['--test-only', 'scripts/run-tests.test.js', 'scripts/missing*.test.js']),
    ['scripts/run-tests.test.js', 'scripts/missing*.test.js'],
  );
  assert.deepEqual(positionalArgs(['--', 'lib/d.test.js']), ['lib/d.test.js']);
});

it('verifies positional selectors match files on disk', () => {
  const { targetExists } = require('./run-tests');
  assert.equal(targetExists('lib/env-settings.test.js'), true);
  assert.equal(targetExists('scripts/{run-tests,missing}.test.*'), true);
  assert.equal(targetExists('lib/does-not-exist-*.test.js'), false);
  assert.equal(targetExists('no-such-file.test.js'), false);
});

it('preserves Node exit semantics for matching and unmatched selectors', async () => {
  const runLauncher = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/run-tests.js', ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

  /** @type {Array<[string[], number]>} */
  const cases = [
    [['./scripts/build-wa-bridge.test.js'], 0],
    [['--test-only', 'scripts/build-wa-bridge.test.js', 'scripts/missing*.test.js'], 0],
    [[path.resolve('scripts/does-not-exist-*.test.js')], 1],
  ];

  const results = await Promise.all(cases.map(([args]) => runLauncher(args)));
  for (let i = 0; i < cases.length; i += 1) {
    const [args, expected] = cases[i];
    assert.equal(
      results[i].status,
      expected,
      `args=${JSON.stringify(args)}\n${results[i].stdout}${results[i].stderr}`,
    );
  }
});

it('forwards TEST_CONCURRENCY unless overridden on CLI and rejects invalid values', () => {
  const { resolveTestConcurrencyArgs } = require('./run-tests');
  assert.deepEqual(resolveTestConcurrencyArgs([], {}), []);
  assert.deepEqual(resolveTestConcurrencyArgs([], { TEST_CONCURRENCY: '   ' }), []);
  assert.deepEqual(resolveTestConcurrencyArgs([], { TEST_CONCURRENCY: '2' }), ['--test-concurrency=2']);
  assert.deepEqual(
    resolveTestConcurrencyArgs(['--', 'lib/a.test.js'], { TEST_CONCURRENCY: '1' }),
    ['--test-concurrency=1'],
  );
  assert.deepEqual(
    resolveTestConcurrencyArgs(['--test-concurrency=4'], { TEST_CONCURRENCY: '1' }),
    [],
  );
  assert.deepEqual(
    resolveTestConcurrencyArgs(['--test-concurrency', '4', 'lib/a.test.js'], { TEST_CONCURRENCY: '1' }),
    [],
  );
  assert.throws(() => resolveTestConcurrencyArgs([], { TEST_CONCURRENCY: '0' }), /positive integer/);
  assert.throws(() => resolveTestConcurrencyArgs([], { TEST_CONCURRENCY: '-2' }), /positive integer/);
  assert.throws(() => resolveTestConcurrencyArgs([], { TEST_CONCURRENCY: 'abc' }), /positive integer/);

  const okRun = spawnSync(process.execPath, ['scripts/run-tests.js', 'scripts/build-wa-bridge.test.js'], {
    encoding: 'utf8',
    env: { ...process.env, TEST_CONCURRENCY: '1' },
  });
  assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);

  const badRun = spawnSync(process.execPath, ['scripts/run-tests.js', 'scripts/build-wa-bridge.test.js'], {
    encoding: 'utf8',
    env: { ...process.env, TEST_CONCURRENCY: '0' },
  });
  assert.equal(badRun.status, 1, badRun.stderr + badRun.stdout);
  assert.match(badRun.stderr, /TEST_CONCURRENCY must be a positive integer/);
});
